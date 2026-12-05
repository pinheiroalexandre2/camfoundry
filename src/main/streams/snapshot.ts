import { spawn } from 'child_process'
import { mkdir } from 'fs/promises'
import { join } from 'path'
import type { Camera } from '@shared/types'
import { cameraStreamUrl } from '../onvif/device'
import { resolveFfmpegPath } from './ffmpeg'
import { logger } from '../logger'
import { onStderrLine } from './streamManager'

// `source`, when given, is a local HLS playlist from the running stream, so we
// avoid opening a second connection to the camera. Otherwise we pull from RTSP.
export async function captureSnapshot(
  camera: Camera,
  dir: string,
  source?: string
): Promise<string> {
  const input = source ?? (await cameraStreamUrl(camera))
  await mkdir(dir, { recursive: true })

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const safeName = camera.name.replace(/[\\/:*?"<>|]/g, '_')
  const file = join(dir, `${safeName}-${stamp}.jpg`)

  const quiet = ['-hide_banner', '-loglevel', 'error', '-nostats']
  const args = source
    ? [...quiet, '-i', input, '-frames:v', '1', '-q:v', '2', '-an', '-y', file]
    : [...quiet, '-rtsp_transport', 'tcp', '-i', input, '-frames:v', '1', '-q:v', '2', '-an', '-y', file]

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(resolveFfmpegPath(), args)
    const timer = setTimeout(() => proc.kill('SIGKILL'), 20000)
    let lastError = ''
    onStderrLine(proc.stderr, (line) => {
      logger.error(`[snapshot ${camera.name}]`, line)
      lastError = line
    })
    proc.on('error', reject)
    // 'close' fires after stderr is drained, so lastError is complete.
    proc.on('close', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(new Error(lastError || `ffmpeg exited (${code})`))
    })
  })

  return file
}
