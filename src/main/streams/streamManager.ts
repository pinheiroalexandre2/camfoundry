import { spawn, ChildProcess } from 'child_process'
import { mkdir, rm } from 'fs/promises'
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { Readable } from 'stream'
import type { Camera, StreamState } from '@shared/types'
import { cameraStreamUrl } from '../onvif/device'
import { resolveFfmpegPath } from './ffmpeg'
import { logger } from '../logger'
import { HlsServer } from './hlsServer'

// ffmpeg prints the input URL in its errors, which includes camera credentials.
export function redactCredentials(text: string): string {
  return text.replace(/\/\/[^/@\s]+@/g, '//***@')
}

// Chunks can split a line (and a URL) anywhere, so only redact whole lines.
export function onStderrLine(stream: Readable | null, onLine: (line: string) => void): void {
  let buffer = ''
  const emit = (line: string): void => {
    if (line.trim()) onLine(redactCredentials(line.trim()))
  }
  stream?.on('data', (chunk) => {
    const lines = (buffer + chunk.toString()).split(/\r?\n/)
    buffer = lines.pop() ?? ''
    lines.forEach(emit)
  })
  stream?.on('end', () => emit(buffer))
}

interface ActiveStream {
  process: ChildProcess
  dir: string
  live: boolean
}

export class StreamManager {
  private rootDir = join(tmpdir(), 'camfoundry-streams')
  private server = new HlsServer(this.rootDir)
  private streams = new Map<string, ActiveStream>()
  // Each camera's start/stop/restart run one at a time, so a slow teardown
  // can never delete files or overwrite the status of a newer stream.
  private queues = new Map<string, Promise<unknown>>()
  // Bumped synchronously by every call; an in-flight start whose generation
  // is no longer current bails instead of spawning ffmpeg.
  private generations = new Map<string, number>()

  constructor(private onStatus: (state: StreamState) => void) {}

  async init(): Promise<void> {
    // Single-instance app, so leftovers here are from a previous crash.
    await rm(this.rootDir, { recursive: true, force: true })
    await mkdir(this.rootDir, { recursive: true })
    await this.server.start()
  }

  start(camera: Camera): Promise<StreamState> {
    const generation = this.bump(camera.id)
    return this.enqueue(camera.id, () => this.launch(camera, generation))
  }

  stop(id: string): Promise<void> {
    this.bump(id)
    // Report paused right away; the queued teardown may wait on a slow start.
    this.onStatus({ cameraId: id, status: 'idle' })
    return this.enqueue(id, () => this.teardown(id))
  }

  restart(camera: Camera): Promise<StreamState> {
    const generation = this.bump(camera.id)
    return this.enqueue(camera.id, async () => {
      await this.teardown(camera.id)
      return this.launch(camera, generation)
    })
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.generations.keys()].map((id) => this.stop(id)))
    this.server.stop()
  }

  playlistPath(id: string): string | undefined {
    const active = this.streams.get(id)
    if (!active) return undefined
    const playlist = join(active.dir, 'index.m3u8')
    return existsSync(playlist) ? playlist : undefined
  }

  private bump(id: string): number {
    const generation = (this.generations.get(id) ?? 0) + 1
    this.generations.set(id, generation)
    return generation
  }

  private enqueue<T>(id: string, op: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(id) ?? Promise.resolve()).then(op, op)
    this.queues.set(id, run.catch(() => {}))
    return run
  }

  private async launch(camera: Camera, generation: number): Promise<StreamState> {
    const id = camera.id
    const cancelled = (): boolean => this.generations.get(id) !== generation
    const idle: StreamState = { cameraId: id, status: 'idle' }
    if (cancelled()) return idle

    const running = this.streams.get(id)
    if (running && running.process.exitCode === null && running.process.signalCode === null) {
      // Re-broadcast: a reopened window starts with an empty status map.
      const state: StreamState = {
        cameraId: id,
        status: running.live ? 'live' : 'connecting',
        url: this.server.urlFor(id)
      }
      this.onStatus(state)
      return state
    }
    await this.teardown(id)
    if (cancelled()) return idle

    this.onStatus({ cameraId: id, status: 'connecting' })

    let rtspUrl: string
    try {
      rtspUrl = await cameraStreamUrl(camera)
    } catch (err) {
      return cancelled() ? idle : this.fail(id, (err as Error).message)
    }

    const dir = join(this.rootDir, id)
    await mkdir(dir, { recursive: true })
    if (cancelled()) return idle

    // Copy the camera's H.264/AAC streams straight through (low CPU, low
    // latency); only re-encode audio to AAC since HLS/hls.js requires it.
    const process = spawn(resolveFfmpegPath(), [
      '-hide_banner', '-loglevel', 'error', '-nostats',
      '-rtsp_transport', 'tcp',
      // Socket timeout in µs; without it a camera that drops off the network
      // leaves ffmpeg blocked forever and the card stuck on "Live".
      '-timeout', '5000000',
      '-fflags', 'nobuffer',
      '-i', rtspUrl,
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-f', 'hls',
      '-hls_time', '1',
      '-hls_list_size', '3',
      '-hls_flags', 'delete_segments+omit_endlist+independent_segments',
      join(dir, 'index.m3u8')
    ])

    const active: ActiveStream = { process, dir, live: false }
    this.streams.set(id, active)
    const current = (): boolean => this.streams.get(id) === active

    // Kept so the UI shows ffmpeg's real reason (e.g. "401 Unauthorized")
    // instead of a bare exit code.
    let lastError = ''
    onStderrLine(process.stderr, (line) => {
      logger.error(`[ffmpeg ${camera.name}]`, line)
      lastError = line
    })

    const playlist = join(dir, 'index.m3u8')
    const ready = setInterval(() => {
      if (!current()) return clearInterval(ready)
      // Only "live" once the playlist exists and a media segment is written.
      if (existsSync(playlist) && readdirSync(dir).some((f) => f.endsWith('.ts'))) {
        clearInterval(ready)
        active.live = true
        this.onStatus({ cameraId: id, status: 'live', url: this.server.urlFor(id) })
      }
    }, 500)

    process.on('error', (err) => {
      clearInterval(ready)
      if (current()) this.fail(id, err.message)
    })

    // 'close' fires after stderr is drained, so lastError is complete.
    // teardown() removes the entry before killing, so any close seen here is
    // unexpected, including code 0 when the camera ends the stream.
    process.on('close', (code) => {
      clearInterval(ready)
      if (current()) this.fail(id, lastError || `ffmpeg exited (${code})`)
    })

    return { cameraId: id, status: 'connecting', url: this.server.urlFor(id) }
  }

  private async teardown(id: string): Promise<void> {
    const active = this.streams.get(id)
    if (!active) return
    this.streams.delete(id)
    await this.terminate(active.process)
    await rm(active.dir, { recursive: true, force: true })
    this.onStatus({ cameraId: id, status: 'idle' })
  }

  private fail(cameraId: string, error: string): StreamState {
    const state: StreamState = { cameraId, status: 'error', error }
    this.onStatus(state)
    return state
  }

  // SIGTERM first, force-kill if ffmpeg doesn't exit within 2s.
  private terminate(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const force = setTimeout(() => proc.kill('SIGKILL'), 2000)
      proc.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      proc.kill('SIGTERM')
    })
  }
}
