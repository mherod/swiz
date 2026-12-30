import { useReducedMotion } from "motion/react"
import { type ReactElement, useSyncExternalStore } from "react"
import { cn } from "../lib/cn.ts"
import type { DashboardClock } from "../lib/dashboard-clock.ts"
import type { ActiveView } from "../lib/dashboard-state.ts"

interface HeaderProps {
  clock: DashboardClock
  totalDispatches: number
  projects: number
  activeWatches: number
  activeHooks: number
  activeView?: ActiveView
  onSelectView?: (view: ActiveView) => void
  cacheStatus?: Record<string, number> | null
  activeAgentProcessProviders?: Record<string, number[]>
}

const CACHE_LABELS: Array<{ label: string; key: string }> = [
  { label: "Snapshots", key: "snapshotCacheSize" },
  { label: "GitHub", key: "ghCacheSize" },
  { label: "Eligibility", key: "eligibilityCacheSize" },
  { label: "Transcripts", key: "transcriptIndexSize" },
  { label: "Cooldown", key: "cooldownRegistrySize" },
  { label: "Git state", key: "gitStateCacheSize" },
  { label: "Settings", key: "projectSettingsCacheSize" },
  { label: "Manifest", key: "manifestCacheSize" },
]

function formatLastUpdated(timestamp: number): string {
  const diffSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (diffSeconds < 5) return "just now"
  if (diffSeconds < 60) return `${diffSeconds}s ago`
  const diffMinutes = Math.round(diffSeconds / 60)
  if (diffMinutes < 60) return `${diffMinutes}m ago`
  return `${Math.round(diffMinutes / 60)}h ago`
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural
}

function CountHeaderChip({ value, label }: { value: number; label: string }) {
  return (
    <span className="header-chip">
      <strong>{value.toLocaleString()}</strong> {countLabel(value, label)}
    </span>
  )
}

function CacheHeaderChip({ cacheStatus }: { cacheStatus: Record<string, number> }) {
  const warm = CACHE_LABELS.filter(({ key }) => (cacheStatus[key] ?? 0) > 0)
  if (warm.length === 0) return null
  const contents = warm.map(({ label, key }) => `${label}: ${cacheStatus[key]}`).join("\n")
  return (
    <span className="header-chip" title={contents}>
      <strong>
        {warm.length}/{CACHE_LABELS.length}
      </strong>{" "}
      caches warm
    </span>
  )
}

function HeaderChips({
  activeHooks,
  totalRunningAgents,
  cacheStatus,
}: {
  activeHooks: number
  totalRunningAgents: number
  cacheStatus: Record<string, number> | null | undefined
}) {
  return (
    <div className="header-chips">
      <CountHeaderChip value={activeHooks} label="active hook" />
      <CountHeaderChip value={totalRunningAgents} label="running agent" />
      {cacheStatus ? <CacheHeaderChip cacheStatus={cacheStatus} /> : null}
    </div>
  )
}

function StatusPill({ connected, online }: { connected: boolean; online: boolean }) {
  const label = online ? (connected ? "Live" : "Connecting") : "Offline"
  return (
    <output
      className={cn(
        "status-pill",
        !online && "status-pill-offline",
        online && !connected && "status-pill-connecting"
      )}
    >
      <span className="status-pulse-dot" aria-hidden="true" />
      <span>{label}</span>
    </output>
  )
}

function LastUpdated({ value, online }: { value: string; online: boolean }) {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) {
    return (
      <span className="topbar-meta">{online ? "Waiting for data" : "No answer from daemon"}</span>
    )
  }
  if (!online) {
    // Nothing re-renders the header while the daemon is down, so a relative time would go stale.
    return (
      <time className="topbar-meta" dateTime={value} title={value}>
        Last updated {new Date(timestamp).toLocaleTimeString()}
      </time>
    )
  }
  return (
    <time className="topbar-meta" dateTime={value} title={new Date(timestamp).toLocaleString()}>
      Updated {formatLastUpdated(timestamp)}
    </time>
  )
}

export function Header({
  clock,
  totalDispatches,
  projects,
  activeWatches,
  activeHooks,
  cacheStatus,
  activeAgentProcessProviders = {},
}: HeaderProps): ReactElement {
  const { uptime, lastUpdated, online } = useSyncExternalStore(
    clock.subscribe,
    clock.getSnapshot,
    clock.getSnapshot
  )
  const reduceMotion = useReducedMotion()
  const connected = Number.isFinite(Date.parse(lastUpdated))
  const totalRunningAgents = Object.values(activeAgentProcessProviders).reduce(
    (sum, pids) => sum + pids.length,
    0
  )
  const isActive = totalRunningAgents > 0 || activeHooks > 0
  const mascotSrc =
    isActive && !reduceMotion ? "/public/swiz-buzz-animated.svg" : "/public/swiz-buzz-flat.svg"

  return (
    <header className="bento-title">
      <div className="topbar-primary">
        <div className="title-row-left">
          <img key={mascotSrc} src={mascotSrc} alt="" className="title-mascot" />
          <h1 className="topbar-title">swiz daemon</h1>
          <StatusPill connected={connected} online={online} />
        </div>
        <LastUpdated value={lastUpdated} online={online} />
      </div>
      {connected ? (
        <div className="topbar-secondary">
          <p className="topbar-summary">
            {uptime} uptime · {totalDispatches.toLocaleString()}{" "}
            {countLabel(totalDispatches, "dispatch", "dispatches")} · {projects} active{" "}
            {countLabel(projects, "project")} · {activeWatches} CI{" "}
            {countLabel(activeWatches, "watch", "watches")}
          </p>
          <HeaderChips
            activeHooks={activeHooks}
            totalRunningAgents={totalRunningAgents}
            cacheStatus={cacheStatus}
          />
        </div>
      ) : null}
    </header>
  )
}
