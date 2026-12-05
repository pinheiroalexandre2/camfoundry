import { useCallback, useEffect, useState } from 'react'
import type { Camera } from '@shared/types'

export function useCameras() {
  const [cameras, setCameras] = useState<Camera[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    window.api
      .listCameras()
      .then(setCameras)
      .catch((err) => setLoadError(err instanceof Error ? err.message : String(err)))
  }, [])

  const save = useCallback(async (camera: Camera) => {
    setCameras(await window.api.saveCamera(camera))
  }, [])

  const remove = useCallback(async (id: string) => {
    await window.api.stopStream(id)
    setCameras(await window.api.deleteCamera(id))
  }, [])

  const reorder = useCallback(async (ids: string[]) => {
    setCameras(await window.api.reorderCameras(ids))
  }, [])

  return { cameras, loadError, save, remove, reorder }
}
