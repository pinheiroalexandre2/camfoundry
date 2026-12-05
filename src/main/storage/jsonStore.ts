import { promises as fs } from 'fs'
import { join } from 'path'
import { app } from 'electron'
import type { Camera } from '@shared/types'
import type { CameraStorage } from './storage'

interface StoreShape {
  cameras: Camera[]
}

export class JsonStore implements CameraStorage {
  private file = join(app.getPath('userData'), 'cameras.json')
  private queue: Promise<unknown> = Promise.resolve()

  // Runs read-modify-write ops one at a time so concurrent IPC calls can't
  // overwrite each other or race on the shared .tmp file.
  private exclusive<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op)
    this.queue = run.catch(() => {})
    return run
  }

  private async read(): Promise<StoreShape> {
    try {
      const raw = await fs.readFile(this.file, 'utf-8')
      const data = JSON.parse(raw) as StoreShape
      return { cameras: data.cameras ?? [] }
    } catch (err) {
      // Anything but a missing file must fail loudly, or the next save would
      // overwrite the unreadable file with a near-empty list.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { cameras: [] }
      throw err
    }
  }

  // Write-then-rename so a crash mid-write never leaves a truncated file.
  private async write(data: StoreShape): Promise<void> {
    const tmp = `${this.file}.tmp`
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8')
    await fs.rename(tmp, this.file)
  }

  async list(): Promise<Camera[]> {
    return (await this.read()).cameras
  }

  save(camera: Camera): Promise<Camera[]> {
    return this.exclusive(async () => {
      const data = await this.read()
      const index = data.cameras.findIndex((c) => c.id === camera.id)
      if (index >= 0) data.cameras[index] = camera
      else data.cameras.push(camera)
      await this.write(data)
      return data.cameras
    })
  }

  delete(id: string): Promise<Camera[]> {
    return this.exclusive(async () => {
      const data = await this.read()
      data.cameras = data.cameras.filter((c) => c.id !== id)
      await this.write(data)
      return data.cameras
    })
  }

  // Stored order is the display order; unknown ids are ignored and any camera
  // missing from the list keeps its place at the end.
  reorder(ids: string[]): Promise<Camera[]> {
    return this.exclusive(async () => {
      const data = await this.read()
      const byId = new Map(data.cameras.map((c) => [c.id, c]))
      const ordered = ids.map((id) => byId.get(id)).filter((c): c is Camera => !!c)
      const rest = data.cameras.filter((c) => !ids.includes(c.id))
      data.cameras = [...ordered, ...rest]
      await this.write(data)
      return data.cameras
    })
  }
}
