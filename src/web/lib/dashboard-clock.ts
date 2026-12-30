export interface DashboardClockSnapshot {
  uptime: string
  /** Time of the last poll the daemon answered. */
  lastUpdated: string
  /** False once a poll gets no answer from the daemon. */
  online: boolean
}

/** Per-dashboard clock; only the header subscribes to these volatile values. */
export function createDashboardClock(): {
  getSnapshot: () => DashboardClockSnapshot
  subscribe: (listener: () => void) => () => void
  setUptime: (uptime: string) => void
  setLastUpdated: (lastUpdated: string) => void
  setOffline: () => void
} {
  let snapshot: DashboardClockSnapshot = {
    uptime: "starting",
    lastUpdated: "starting",
    online: true,
  }
  const listeners = new Set<() => void>()
  const update = (next: DashboardClockSnapshot) => {
    if (
      next.uptime === snapshot.uptime &&
      next.lastUpdated === snapshot.lastUpdated &&
      next.online === snapshot.online
    )
      return
    snapshot = next
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setUptime: (uptime) => update({ ...snapshot, uptime }),
    setLastUpdated: (lastUpdated) => update({ ...snapshot, lastUpdated, online: true }),
    setOffline: () => update({ ...snapshot, online: false }),
  }
}

export type DashboardClock = ReturnType<typeof createDashboardClock>
