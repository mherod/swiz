import type { CSSProperties, ReactElement } from "react"
import { useEffect, useState } from "react"
import { postJson } from "../lib/http.ts"
import { startVisiblePolling } from "../lib/polling.ts"

interface ProjectIssueLabel {
  name: string
  color: string | null
}

interface ProjectIssueActor {
  login: string
}

interface ProjectIssue {
  number: number
  title: string
  updatedAt: string | null
  state: string | null
  author: ProjectIssueActor | null
  assignees: ProjectIssueActor[]
  labels: ProjectIssueLabel[]
}

interface ProjectIssuesResponse {
  repo: string | null
  issues: ProjectIssue[]
  /** Every cached open issue, not only the rows returned under the limit. */
  total?: number
}

type IssuesVariant = "compact" | "full"

/** Rows requested per view; the server caps the list at 30. */
const ISSUE_LIMITS: Record<IssuesVariant, number> = { compact: 10, full: 30 }

function formatIssueCount(count: number): string {
  return `${count.toLocaleString()} open issue${count === 1 ? "" : "s"}`
}

function formatIssueUpdatedAt(updatedAt: string | null): string {
  if (!updatedAt) return "Updated recently"
  const value = new Date(updatedAt)
  if (Number.isNaN(value.getTime())) return "Updated recently"
  const formatted = value.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
  return `Updated ${formatted}`
}

function splitRepo(repo: string | null): { owner: string; name: string } | null {
  if (!repo) return null
  const [owner, name] = repo.split("/")
  if (!owner || !name) return { owner: repo, name: repo }
  return { owner, name }
}

function repoMonogram(repo: string | null): string {
  const parts = splitRepo(repo)
  if (!parts) return "SW"
  return `${parts.owner[0] ?? ""}${parts.name[0] ?? ""}`.toUpperCase()
}

function emptyStateContent(
  cwd: string | null,
  repo: string | null
): { title: string; body: string } {
  if (!cwd) {
    return {
      title: "No project selected",
      body: "Pick a project in the left rail to inspect its cached GitHub issues.",
    }
  }
  if (!repo) {
    return {
      title: "No GitHub remote",
      body: "This project is not linked to GitHub, so there is no issue cache to show here.",
    }
  }
  return {
    title: "Cache is clear",
    body: "No open issues are currently cached for this repository. If that looks wrong, the daemon likely has not refreshed GitHub yet.",
  }
}

/** Text is mixed towards white because GitHub's darker label colours are unreadable on this theme. */
function labelStyle(color: string | null): CSSProperties | undefined {
  if (!color) return undefined
  return {
    borderColor: `#${color}66`,
    background: `#${color}1f`,
    color: `color-mix(in oklab, #${color} 45%, white)`,
  }
}

function issuesSummary(repo: string | null, shown: number, total: number): string {
  if (!repo) return "GitHub issues for the selected project."
  if (shown > 0 && shown < total) return `Showing the ${shown} most recently updated.`
  return `Cached open issues for ${repo}.`
}

function IssuesHero({
  repo,
  loading,
  shownCount,
  totalCount,
  variant,
}: {
  repo: string | null
  loading: boolean
  shownCount: number
  totalCount: number
  variant: IssuesVariant
}) {
  const repoParts = splitRepo(repo)
  return (
    <div className="project-issues-hero">
      <div>
        <p className="project-issues-kicker">
          {variant === "full" ? "Issue workbench" : "GitHub cache"}
        </p>
        <div className="project-issues-title-row">
          <h2 id="project-issues-title" className="section-title">
            {variant === "full" ? "GitHub Issues" : "Issues"}
          </h2>
          <span className="project-issues-count-pill">
            {loading ? "Loading" : formatIssueCount(totalCount)}
          </span>
        </div>
        <p className="project-issues-summary">{issuesSummary(repo, shownCount, totalCount)}</p>
      </div>
      <div className="project-issues-controls">
        {repoParts ? (
          <div className="project-issues-repo-badge">
            <span className="project-issues-repo-monogram" aria-hidden="true">
              {repoMonogram(repo)}
            </span>
            <div>
              <div className="project-issues-repo-owner">{repoParts.owner}</div>
              <div className="project-issues-repo-name">{repoParts.name}</div>
            </div>
          </div>
        ) : null}
        {repo ? (
          <a
            className="project-issues-repo-link"
            href={`https://github.com/${repo}/issues`}
            target="_blank"
            rel="noreferrer"
          >
            View all on GitHub
          </a>
        ) : null}
      </div>
    </div>
  )
}

function IssuesEmptyShell({
  mark,
  title,
  body,
  isLoading,
}: {
  mark: string
  title: string
  body: string
  isLoading?: boolean
}) {
  return (
    <div
      className={`project-issues-empty-shell${isLoading ? " project-issues-empty-shell-loading" : ""}`}
    >
      <div className="project-issues-empty-mark">{mark}</div>
      <div>
        <p className="project-issues-empty-title">{title}</p>
        <p className="project-issues-empty-body">{body}</p>
      </div>
    </div>
  )
}

function IssueItem({ issue, repo }: { issue: ProjectIssue; repo: string | null }) {
  // The panel lists open issues, so a badge on every row would say nothing.
  const unusualState = issue.state && issue.state.toLowerCase() !== "open" ? issue.state : null
  return (
    <li className="project-issues-item">
      <a
        className="project-issues-link"
        href={repo ? `https://github.com/${repo}/issues/${issue.number}` : undefined}
        target="_blank"
        rel="noreferrer"
      >
        <div className="project-issues-row">
          <span className="project-issues-number">#{issue.number}</span>
          <span className="project-issues-title">{issue.title}</span>
          {unusualState ? <span className="project-issues-state">{unusualState}</span> : null}
        </div>
        <div className="project-issues-meta">
          <span>{formatIssueUpdatedAt(issue.updatedAt)}</span>
          {issue.author?.login ? <span>Opened by {issue.author.login}</span> : null}
          {issue.assignees.length > 0 ? (
            <span>Assigned to {issue.assignees.map((assignee) => assignee.login).join(", ")}</span>
          ) : null}
        </div>
        {issue.labels.length > 0 ? (
          <div className="project-issues-labels">
            {issue.labels.slice(0, 4).map((label) => (
              <span
                key={label.name}
                className="project-issues-label"
                style={labelStyle(label.color)}
              >
                {label.name}
              </span>
            ))}
          </div>
        ) : null}
      </a>
    </li>
  )
}

interface IssuesPanelContentProps {
  error: string
  loading: boolean
  repo: string | null
  issues: ProjectIssue[]
  emptyState: { title: string; body: string }
}

function IssuesPanelContent({ error, loading, repo, issues, emptyState }: IssuesPanelContentProps) {
  return (
    <>
      {error ? (
        <p className="project-issues-error" role="alert">
          {error}
        </p>
      ) : null}

      {loading ? (
        <IssuesEmptyShell
          mark="…"
          title="Refreshing cache"
          body="Loading open issues for the selected project."
          isLoading
        />
      ) : null}

      {!loading && !error && issues.length === 0 ? (
        <IssuesEmptyShell mark={repo ? "0" : "?"} title={emptyState.title} body={emptyState.body} />
      ) : null}

      {!loading && issues.length > 0 ? (
        <ul className="project-issues-list">
          {issues.map((issue) => (
            <IssueItem key={issue.number} issue={issue} repo={repo} />
          ))}
        </ul>
      ) : null}
    </>
  )
}

function useProjectIssues(cwd: string | null, limit: number) {
  const [repo, setRepo] = useState<string | null>(null)
  const [issues, setIssues] = useState<ProjectIssue[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    const clear = () => {
      setRepo(null)
      setIssues([])
      setTotal(0)
    }
    clear()
    setError("")
    if (!cwd) {
      setLoading(false)
      return
    }

    let initialLoad = true

    return startVisiblePolling(async (signal) => {
      if (initialLoad) setLoading(true)
      try {
        const result = await postJson<ProjectIssuesResponse>(
          "/projects/issues",
          { cwd, limit },
          signal
        )
        if (signal.aborted) return
        const nextIssues = result.issues ?? []
        setRepo(result.repo)
        setIssues(nextIssues)
        setTotal(Math.max(result.total ?? 0, nextIssues.length))
        setError("")
      } catch (loadError) {
        if (signal.aborted) return
        setError(loadError instanceof Error ? loadError.message : String(loadError))
        clear()
      } finally {
        if (!signal.aborted) {
          initialLoad = false
          setLoading(false)
        }
      }
    }, 5000).stop
  }, [cwd, limit])

  return { repo, issues, total, loading, error }
}

export function ProjectIssuesPanel({
  cwd,
  variant = "compact",
}: {
  cwd: string | null
  variant?: IssuesVariant
}): ReactElement {
  const { repo, issues, total, loading, error } = useProjectIssues(cwd, ISSUE_LIMITS[variant])
  const emptyState = emptyStateContent(cwd, repo)

  return (
    <section
      className={`card project-issues-card${variant === "full" ? " project-issues-card-full" : ""}`}
      aria-labelledby="project-issues-title"
    >
      <IssuesHero
        repo={repo}
        loading={loading}
        shownCount={issues.length}
        totalCount={total}
        variant={variant}
      />
      <IssuesPanelContent
        error={error}
        loading={loading}
        repo={repo}
        issues={issues}
        emptyState={emptyState}
      />
    </section>
  )
}
