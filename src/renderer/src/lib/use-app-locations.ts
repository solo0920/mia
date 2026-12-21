import { useEffect, useState } from 'react'
import type { AppLocations } from '../../../shared/types'
import { getMia } from './mia'

/** Resolve the default workspace/runtime locations exposed by the main process. */
export function useAppLocations(): AppLocations | null {
  const [locations, setLocations] = useState<AppLocations | null>(null)
  useEffect(() => {
    const mia = getMia()
    if (!mia) return
    let active = true
    void mia.app
      .getLocations()
      .then((res) => {
        if (active && res.ok) setLocations(res.data)
      })
      .catch(() => {
        /* locations are informational */
      })
    return () => {
      active = false
    }
  }, [])
  return locations
}
