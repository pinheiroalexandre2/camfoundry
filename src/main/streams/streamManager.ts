import { spawn, ChildProcess } from 'child_process'
import { mkdir, rm } from 'fs/promises'
import { existsSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { Camera, StreamState } from '@shared/types'
import { cameraStreamUrl } from '../onvif/device'
import { resolveFfmpegPath } from './ffmpeg'
import { logger } from '../logger'
import { HlsServer } from './hlsServer'

// ffmpeg prints the input URL in its errors, which includes camera credentials.
export function redactCredentials(text: string): string {
  return text.replace(/\/\/[^/@\s]+@/g, '//***@')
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
  // Starts still resolving the RTSP URL; stop() or a newer start() replaces
  // the token so the stale start bails instead of spawning ffmpeg.
  private pending = new Map<string, object>()

  constructor(private onStatus: (state: StreamState) => void) {}

  async init(): Promise<void> {
    // Single-instance app, so leftovers here are from a previous crash.
    await rm(this.rootDir, { recursive: true, force: true })
    await mkdir(this.rootDir, { recursive: true })
    await this.server.start()
  }

  async start(camera: Camera): Promise<StreamState> {
    const running = this.streams.get(camera.id)
    if (running && running.process.exitCode === null && running.process.signalCode === null) {
      // Re-broadcast: a reopened window starts with an empty status map.
      const state: StreamState = {
        cameraId: camera.id,
        status: running.live ? 'live' : 'connecting',
        url: this.server.urlFor(camera.id)
      }
      this.onStatus(state)
      return state
    }
    await this.stop(camera.id)

    const token = {}
    this.pending.set(camera.id, token)
    const cancelled = (): boolean => this.pending.get(camera.id) !== token
    this.onStatus({ cameraId: camera.id, status: 'connecting' })

    let rtspUrl: string
    try {
      rtspUrl = await cameraStreamUrl(camera)
    } catch (err) {
      if (cancelled()) return { cameraId: camera.id, status: 'idle' }
      this.pending.delete(camera.id)
      return this.fail(camera.id, (err as Error).message)
    }

    const dir = join(this.rootDir, camera.id)
    await mkdir(dir, { recursive: true })
    if (cancelled()) return { cameraId: camera.id, status: 'idle' }
    this.pending.delete(camera.id)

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

    // Kept so the UI shows ffmpeg's real reason (e.g. "401 Unauthorized")
    // instead of a bare exit code.
    let lastError = ''
    process.stderr?.on('data', (chunk) => {
      const text = redactCredentials(chunk.toString().trim())
      logger.error(`[ffmpeg ${camera.name}]`, text)
      lastError = text.split('\n').pop() || lastError
    })

    const active: ActiveStream = { process, dir, live: false }
    this.streams.set(camera.id, active)

    const playlist = join(dir, 'index.m3u8')
    const ready = setInterval(() => {
      // Only "live" once the playlist exists and a media segment is written.
      if (existsSync(playlist) && readdirSync(dir).some((f) => f.endsWith('.ts'))) {
        clearInterval(ready)
        active.live = true
        this.onStatus({ cameraId: camera.id, status: 'live', url: this.server.urlFor(camera.id) })
      }
    }, 500)

    process.on('error', (err) => {
      clearInterval(ready)
      if (this.streams.has(camera.id)) this.fail(camera.id, err.message)
    })

    process.on('exit', (code) => {
      clearInterval(ready)
      // stop() removes the entry before killing, so any exit seen here is
      // unexpected, including code 0 when the camera ends the stream.
      if (this.streams.has(camera.id)) this.fail(camera.id, lastError || `ffmpeg exited (${code})`)
    })

    return { cameraId: camera.id, status: 'connecting', url: this.server.urlFor(camera.id) }
  }

  private fail(cameraId: string, error: string): StreamState {
    const state: StreamState = { cameraId, status: 'error', error }
    this.onStatus(state)
    return state
  }

  playlistPath(id: string): string | undefined {
    const active = this.streams.get(id)
    if (!active) return undefined
    const playlist = join(active.dir, 'index.m3u8')
    return existsSync(playlist) ? playlist : undefined
  }

  async stop(id: string): Promise<void> {
    if (this.pending.delete(id)) this.onStatus({ cameraId: id, status: 'idle' })
    const active = this.streams.get(id)
    if (!active) return
    this.streams.delete(id)
    await this.terminate(active.process)
    await rm(active.dir, { recursive: true, force: true })
    this.onStatus({ cameraId: id, status: 'idle' })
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

  async restart(camera: Camera): Promise<StreamState> {
    await this.stop(camera.id)
    return this.start(camera)
  }

  async dispose(): Promise<void> {
    this.pending.clear()
    for (const id of [...this.streams.keys()]) await this.stop(id)
    this.server.stop()
  }
}
