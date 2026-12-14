import { readdir, stat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { LRUCache } from "lru-cache"
import { getHomeDir } from "./home.ts"
import { projectKeyFromCwd } from "./project-key.ts"
import type { Session } from "./transcript-schemas.ts"
import { getCachedFileJson, getCachedFileText } from "./utils/file-cache.ts"
import { streamJsonlEntries } from "./utils/jsonl.ts"

const SESSION_PROVIDER_PRECEDENCE = ["claude", "gemini", "cursor", "antigravity", "codex"] as const

function providerRank(provider: Session["provider"] | undefined): number {
  if (!provider) return SESSION_PROVIDER_PRECEDENCE.length
  const idx = SESSION_PROVIDER_PRECEDENCE.indexOf(provider)
  return idx === -1 ? SESSION_PROVIDER_PRECEDENCE.length : idx
}

export function sortSessionsDeterministic(sessions: Session[]): Session[] {
  return sessions.sort(
    (a, b) =>
      b.mtime - a.mtime ||
      providerRank(a.provider) - providerRank(b.provider) ||
      a.id.localeCompare(b.id)
  )
}

function limitSessionList(sessions: Session[], limit?: number): Session[] {
  const sorted = sortSessionsDeterministic(sessions)
  return limit === undefined ? sorted : sorted.slice(0, Math.max(0, limit))
}

function pushLimitedSession(sessions: Session[], session: Session, limit?: number): void {
  if (limit !== undefined && limit <= 0) return
  sessions.push(session)
  if (limit === undefined || sessions.length <= limit) return
  limitSessionList(sessions, limit)
  sessions.length = limit
}

export async function findSessions(projectDir: string, limit?: number): Promise<Session[]> {
  let entries: string[]
  try {
    entries = await readdir(projectDir)
  } catch {
    return []
  }

  const sessions: Session[] = []
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue
    const id = entry.slice(0, -6)
    const filePath = join(projectDir, entry)
    try {
      const s = await stat(filePath)
      pushLimitedSession(sessions, { id, path: filePath, mtime: s.mtimeMs }, limit)
    } catch {}
  }

  return limitSessionList(sessions, limit)
}

async function readProjectRoot(path: string): Promise<string | null> {
  try {
    const raw = await getCachedFileText(path)
    const trimmed = raw.trim()
    return trimmed ? resolve(trimmed) : null
  } catch {
    return null
  }
}

async function readGeminiSessionId(sessionPath: string): Promise<string | null> {
  try {
    const parsed = (await getCachedFileJson(sessionPath)) as Record<string, any>
    const sessionId = parsed.sessionId
    if (typeof sessionId === "string" && sessionId.trim()) {
      return sessionId
    }
  } catch {}
  return null
}

async function collectGeminiChatSessions(
  chatsDir: string,
  sessions: Session[],
  limit?: number
): Promise<void> {
  let chatEntries: import("node:fs").Dirent[]
  try {
    chatEntries = await readdir(chatsDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const chatEntry of chatEntries) {
    if (!chatEntry.isFile()) continue
    if (!chatEntry.name.startsWith("session-") || !chatEntry.name.endsWith(".json")) continue
    const sessionPath = join(chatsDir, chatEntry.name)
    try {
      const s = await stat(sessionPath)
      const id = (await readGeminiSessionId(sessionPath)) ?? chatEntry.name.replace(/\.json$/, "")
      pushLimitedSession(
        sessions,
        {
          id,
          path: sessionPath,
          mtime: s.mtimeMs,
          provider: "gemini",
          format: "gemini-json",
        },
        limit
      )
    } catch {}
  }
}

async function matchesBucketTarget(
  bucketDir: string,
  geminiHistory: string,
  bucketName: string,
  target: string,
  fallbackName: string
): Promise<boolean> {
  const roots = new Set<string>()
  const tmpRoot = await readProjectRoot(join(bucketDir, ".project_root"))
  if (tmpRoot) roots.add(tmpRoot)
  const historyRoot = await readProjectRoot(join(geminiHistory, bucketName, ".project_root"))
  if (historyRoot) roots.add(historyRoot)
  return roots.size > 0 ? [...roots].some((root) => root === target) : bucketName === fallbackName
}

export async function findGeminiSessions(
  targetDir: string,
  home?: string,
  limit?: number
): Promise<Session[]> {
  home = home ?? getHomeDir()
  const geminiTmp = join(home, ".gemini", "tmp")
  const geminiHistory = join(home, ".gemini", "history")
  const target = resolve(targetDir)
  const sessions: Session[] = []

  let buckets: import("node:fs").Dirent[]
  try {
    buckets = await readdir(geminiTmp, { withFileTypes: true })
  } catch {
    return []
  }

  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    const bucketDir = join(geminiTmp, bucket.name)
    const matches = await matchesBucketTarget(
      bucketDir,
      geminiHistory,
      bucket.name,
      target,
      basename(target)
    )
    if (!matches) continue
    await collectGeminiChatSessions(join(bucketDir, "chats"), sessions, limit)
  }

  return limitSessionList(sessions, limit)
}

const CODEX_ID_SUFFIX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parseCodexIdFromFilename(name: string): string {
  const base = name.replace(/\.(jsonl|json)$/i, "")
  const uuidMatch = base.match(CODEX_ID_SUFFIX)
  return uuidMatch?.[0] ?? base
}

const CODEX_META_TYPES = new Set(["session_meta", "turn_context"])

function extractCodexMetaPayload(parsed: unknown): Record<string, any> | null {
  if (!parsed || typeof parsed !== "object") return null
  const record = parsed as Record<string, any>
  if (!CODEX_META_TYPES.has(record.type as string)) return null
  const payload = record.payload
  if (!payload || typeof payload !== "object") return null
  return payload as Record<string, any>
}

function extractStringMeta(payload: Record<string, any>, key: string): string | null {
  const val = payload[key]
  return typeof val === "string" && val.trim() ? (val as string) : null
}

type CodexSessionSource = "primary" | "thread_spawn" | "guardian" | "unknown"

interface CodexSessionMeta {
  id: string | null
  cwd: string | null
  source: CodexSessionSource
}

interface CodexSessionFingerprint {
  ino: number
  mtimeMs: number
  size: number
}

interface CachedCodexSessionMeta extends CodexSessionFingerprint {
  meta: CodexSessionMeta
}

export interface CodexSessionDiscoveryMetrics {
  cacheEntries: number
  metadataEvictions: number
  metadataHits: number
  metadataMisses: number
}

const MAX_CODEX_SESSION_META_CACHE_ENTRIES = 4096
const codexSessionMetaCache = new Map<string, CachedCodexSessionMeta>()
const codexSessionDiscoveryMetrics = {
  metadataEvictions: 0,
  metadataHits: 0,
  metadataMisses: 0,
}

export function getCodexSessionDiscoveryMetrics(): CodexSessionDiscoveryMetrics {
  return {
    cacheEntries: codexSessionMetaCache.size,
    ...codexSessionDiscoveryMetrics,
  }
}

function fingerprintMatches(
  cached: CachedCodexSessionMeta,
  fingerprint: CodexSessionFingerprint
): boolean {
  return (
    cached.ino === fingerprint.ino &&
    cached.mtimeMs === fingerprint.mtimeMs &&
    cached.size === fingerprint.size
  )
}

function cacheCodexSessionMeta(
  sessionPath: string,
  fingerprint: CodexSessionFingerprint,
  meta: CodexSessionMeta
): void {
  codexSessionMetaCache.delete(sessionPath)
  codexSessionMetaCache.set(sessionPath, { ...fingerprint, meta })
  while (codexSessionMetaCache.size > MAX_CODEX_SESSION_META_CACHE_ENTRIES) {
    const oldestPath = codexSessionMetaCache.keys().next().value
    if (typeof oldestPath !== "string") break
    codexSessionMetaCache.delete(oldestPath)
    codexSessionDiscoveryMetrics.metadataEvictions++
  }
}

function getCachedCodexSessionMeta(
  sessionPath: string,
  fingerprint: CodexSessionFingerprint
): CodexSessionMeta | null {
  const cached = codexSessionMetaCache.get(sessionPath)
  if (!cached || !fingerprintMatches(cached, fingerprint)) return null
  codexSessionDiscoveryMetrics.metadataHits++
  codexSessionMetaCache.delete(sessionPath)
  codexSessionMetaCache.set(sessionPath, cached)
  return cached.meta
}

function classifyCodexSessionSource(payload: Record<string, any>): CodexSessionSource {
  const source = payload.source
  if (typeof source === "string") return "primary"
  if (!source || typeof source !== "object") return "unknown"

  const subagent = (source as Record<string, any>).subagent
  if (!subagent || typeof subagent !== "object") return "unknown"
  if ((subagent as Record<string, any>).other === "guardian") return "guardian"
  if ((subagent as Record<string, any>).thread_spawn) return "thread_spawn"
  return "unknown"
}

async function readCodexSessionMeta(
  sessionPath: string,
  fingerprint: CodexSessionFingerprint
): Promise<CodexSessionMeta> {
  const cached = getCachedCodexSessionMeta(sessionPath, fingerprint)
  if (cached) return cached
  codexSessionDiscoveryMetrics.metadataMisses++

  let id: string | null = null
  let cwd: string | null = null
  let source: CodexSessionSource = "unknown"
  let recordsRead = 0

  for await (const record of streamJsonlEntries(sessionPath)) {
    recordsRead++
    const payload = extractCodexMetaPayload(record)
    if (!payload) continue

    id ??= extractStringMeta(payload, "id")
    cwd ??= extractStringMeta(payload, "cwd")
    if (source === "unknown") source = classifyCodexSessionSource(payload)
    if (id && cwd) break
    if (recordsRead >= 16) break
  }

  const meta = { id, cwd, source }
  cacheCodexSessionMeta(sessionPath, fingerprint, meta)
  return meta
}

/** A tool workdir can differ from the Codex session's original project.
 * Require the exact owner ID in live metadata, never just a filename match. */
export async function hasLiveCodexTranscript(sessionId: string, since: number): Promise<boolean> {
  if (sessionId.match(CODEX_ID_SUFFIX)?.[0] !== sessionId) return false
  const cwd = join(getHomeDir(), ".codex", "sessions")
  const files = new Bun.Glob(`**/*-${sessionId}.jsonl`)
  for await (const path of files.scan({ cwd, absolute: true, onlyFiles: true })) {
    const info = await stat(path)
    if (info.mtimeMs < since) continue
    const meta = await readCodexSessionMeta(path, info)
    if (meta.id === sessionId && meta.cwd && meta.source !== "guardian") return true
  }
  return false
}

interface CodexScan {
  targetPath: string
  sessions: Session[]
  limit?: number
  modifiedSinceMs?: number
}

async function processCodexFileEntry(
  entryPath: string,
  entryName: string,
  { targetPath, sessions, limit, modifiedSinceMs }: CodexScan
): Promise<void> {
  try {
    const s = await stat(entryPath)
    // Reading session metadata is the expensive step; skip files too old to qualify.
    if (modifiedSinceMs !== undefined && s.mtimeMs < modifiedSinceMs) return
    const {
      id: parsedId,
      cwd,
      source,
    } = await readCodexSessionMeta(entryPath, {
      ino: s.ino,
      mtimeMs: s.mtimeMs,
      size: s.size,
    })
    if (source === "guardian") return
    if (!cwd || resolve(cwd) !== targetPath) return
    pushLimitedSession(
      sessions,
      {
        id: parsedId ?? parseCodexIdFromFilename(entryName),
        path: entryPath,
        mtime: s.mtimeMs,
        provider: "codex",
        format: "codex-jsonl",
      },
      limit
    )
  } catch {}
}

export async function findCodexSessions(
  targetDir: string,
  home?: string,
  limit?: number,
  modifiedSinceMs?: number
): Promise<Session[]> {
  home = home ?? getHomeDir()
  const codexRoot = join(home, ".codex", "sessions")
  const sessions: Session[] = []
  const scan: CodexScan = { targetPath: resolve(targetDir), sessions, limit, modifiedSinceMs }
  const pendingDirs = [codexRoot]

  while (pendingDirs.length > 0) {
    const current = pendingDirs.pop()!
    let entries: import("node:fs").Dirent[]
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      const entryPath = join(current, entry.name)
      if (entry.isDirectory()) {
        pendingDirs.push(entryPath)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
      await processCodexFileEntry(entryPath, entry.name, scan)
    }
  }

  return limitSessionList(sessions, limit)
}

/**
 * What a Cursor `store.db` was found to match, without keeping the database itself.
 *
 * The scan only ever asks "does this session belong to this project", but it used to
 * answer that by decoding the whole SQLite file to a string through the shared file
 * cache — so every workspace Cursor had ever opened stayed resident as raw local data
 * (#814). Only the fingerprint and the roots already compared are retained; the
 * decoded text is dropped as soon as the comparison is done.
 *
 * Checked roots are tracked alongside matched ones so a proven non-match — the common
 * case, since most sessions belong to other projects — does not re-read on every poll.
 */
interface CursorMatchRecord {
  mtimeMs: number
  size: number
  ino?: number
  matchedProjectRoots: Set<string>
  checkedProjectRoots: Set<string>
}

const CURSOR_MATCH_CACHE = new LRUCache<string, CursorMatchRecord>({ max: 512 })

/** The retained record for this exact file, or a fresh one when identity moved. */
function cursorRecordFor(
  sessionPath: string,
  s: { mtimeMs: number; size: number; ino?: number }
): CursorMatchRecord {
  const ino = typeof s.ino === "number" && Number.isFinite(s.ino) ? s.ino : undefined
  const cached = CURSOR_MATCH_CACHE.get(sessionPath)
  if (cached && cached.mtimeMs === s.mtimeMs && cached.size === s.size && cached.ino === ino) {
    return cached
  }
  return {
    mtimeMs: s.mtimeMs,
    size: s.size,
    ino,
    matchedProjectRoots: new Set<string>(),
    checkedProjectRoots: new Set<string>(),
  }
}

async function cursorSessionMatchesTarget(
  sessionPath: string,
  targetDir: string
): Promise<boolean> {
  const targetPath = resolve(targetDir)
  const fileUrlNeedle = `file://${targetPath}`
  try {
    const s = await stat(sessionPath)
    const record = cursorRecordFor(sessionPath, s)
    if (record.checkedProjectRoots.has(targetPath)) {
      return record.matchedProjectRoots.has(targetPath)
    }

    // Read without caching the bytes: this is a binary database, and the answer we
    // want is one boolean per project root.
    const text = await Bun.file(sessionPath).text()
    const matched = text.includes(targetPath) || text.includes(fileUrlNeedle)

    record.checkedProjectRoots.add(targetPath)
    if (matched) record.matchedProjectRoots.add(targetPath)
    CURSOR_MATCH_CACHE.set(sessionPath, record)
    return matched
  } catch {
    return false
  }
}

/** Test seam: drop retained Cursor match records. */
export function clearCursorMatchCache(): void {
  CURSOR_MATCH_CACHE.clear()
}

async function processCursorSessionEntry(
  sessionEntry: import("node:fs").Dirent,
  workspaceDir: string,
  targetDir: string,
  sessions: Session[],
  limit?: number
): Promise<void> {
  if (!sessionEntry.isDirectory()) return
  const sessionDir = join(workspaceDir, sessionEntry.name)
  const sessionPath = join(sessionDir, "store.db")
  try {
    const s = await stat(sessionPath)
    if (!s.isFile()) return
  } catch {
    return
  }
  if (!(await cursorSessionMatchesTarget(sessionPath, targetDir))) return
  try {
    const s = await stat(sessionPath)
    pushLimitedSession(
      sessions,
      {
        id: sessionEntry.name,
        path: sessionPath,
        mtime: s.mtimeMs,
        provider: "cursor",
        format: "cursor-sqlite",
      },
      limit
    )
  } catch {}
}

export async function findCursorSessions(
  targetDir: string,
  home?: string,
  limit?: number
): Promise<Session[]> {
  home = home ?? getHomeDir()
  const chatsRoot = join(home, ".cursor", "chats")
  const sessions: Session[] = []

  let workspaceEntries: import("node:fs").Dirent[]
  try {
    workspaceEntries = await readdir(chatsRoot, { withFileTypes: true })
  } catch {
    return []
  }

  for (const workspaceEntry of workspaceEntries) {
    if (!workspaceEntry.isDirectory()) continue
    const workspaceDir = join(chatsRoot, workspaceEntry.name)
    let sessionEntries: import("node:fs").Dirent[]
    try {
      sessionEntries = await readdir(workspaceDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionEntry of sessionEntries) {
      await processCursorSessionEntry(sessionEntry, workspaceDir, targetDir, sessions, limit)
    }
  }

  return limitSessionList(sessions, limit)
}

function cursorProjectKeyCandidates(targetDir: string): Set<string> {
  const key = projectKeyFromCwd(resolve(targetDir))
  const withoutLeadingDashes = key.replace(/^-+/, "")
  return new Set([key, withoutLeadingDashes])
}

async function collectCursorSessionFiles(
  sessionDir: string,
  sessions: Session[],
  limit?: number
): Promise<void> {
  let files: import("node:fs").Dirent[]
  try {
    files = await readdir(sessionDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue
    const sessionPath = join(sessionDir, file.name)
    try {
      const s = await stat(sessionPath)
      pushLimitedSession(
        sessions,
        {
          id: file.name.replace(/\.jsonl$/, ""),
          path: sessionPath,
          mtime: s.mtimeMs,
          provider: "cursor",
          format: "cursor-agent-jsonl",
        },
        limit
      )
    } catch {}
  }
}

async function collectCursorTranscriptSessions(
  transcriptRoot: string,
  sessions: Session[],
  limit?: number
): Promise<void> {
  let transcriptEntries: import("node:fs").Dirent[]
  try {
    transcriptEntries = await readdir(transcriptRoot, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of transcriptEntries) {
    if (!entry.isDirectory()) continue
    await collectCursorSessionFiles(join(transcriptRoot, entry.name), sessions, limit)
  }
}

export async function findCursorAgentTranscriptSessions(
  targetDir: string,
  home?: string,
  limit?: number
): Promise<Session[]> {
  home = home ?? getHomeDir()
  const projectsRoot = join(home, ".cursor", "projects")
  const keyCandidates = cursorProjectKeyCandidates(targetDir)
  const sessions: Session[] = []

  let projectEntries: import("node:fs").Dirent[]
  try {
    projectEntries = await readdir(projectsRoot, { withFileTypes: true })
  } catch {
    return []
  }

  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue
    if (!keyCandidates.has(projectEntry.name)) continue
    const transcriptRoot = join(projectsRoot, projectEntry.name, "agent-transcripts")
    await collectCursorTranscriptSessions(transcriptRoot, sessions, limit)
  }

  return limitSessionList(sessions, limit)
}

const ANTIGRAVITY_PROJECT_HINT_FILES = new Set([
  "task.md",
  "task.md.resolved",
  "task.md.resolved.0",
  "implementation_plan.md",
  "implementation_plan.md.resolved",
  "implementation_plan.md.resolved.0",
  "walkthrough.md",
  "walkthrough.md.resolved",
  "walkthrough.md.resolved.0",
])

const PATH_REFERENCE_BOUNDARIES = new Set([
  '"',
  "'",
  "`",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "<",
  ">",
  ",",
  ";",
  ":",
  "=",
  "?",
  "#",
  "\\",
  "/",
])

function isPathReferenceBoundary(char: string | undefined): boolean {
  return char === undefined || /\s/.test(char) || PATH_REFERENCE_BOUNDARIES.has(char)
}

function sampleReferencesPath(sample: string, targetPath: string): boolean {
  let start = 0
  while (start < sample.length) {
    const index = sample.indexOf(targetPath, start)
    if (index < 0) return false
    const before = index > 0 ? sample[index - 1] : undefined
    const after = sample[index + targetPath.length]
    if (isPathReferenceBoundary(before) && isPathReferenceBoundary(after)) return true
    start = index + targetPath.length
  }
  return false
}

async function antigravitySessionMatchesTarget(
  brainSessionDir: string,
  targetDir: string
): Promise<boolean> {
  let entries: import("node:fs").Dirent[]
  try {
    entries = await readdir(brainSessionDir, { withFileTypes: true })
  } catch {
    return false
  }

  const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
  const preferred = fileNames.filter((name) => ANTIGRAVITY_PROJECT_HINT_FILES.has(name))
  const fallback = fileNames
    .filter(
      (name) => name.endsWith(".md") || name.endsWith(".resolved") || name.endsWith(".resolved.0")
    )
    .slice(0, 5)

  const candidates = [...new Set([...preferred, ...fallback])].slice(0, 8)
  if (candidates.length === 0) return false

  const targetPath = resolve(targetDir)
  for (const name of candidates) {
    try {
      const content = await getCachedFileText(join(brainSessionDir, name))
      const sample = content.slice(0, 200_000)
      if (sampleReferencesPath(sample, targetPath)) {
        return true
      }
    } catch {}
  }

  return false
}

export async function findAntigravitySessions(
  targetDir: string,
  home?: string,
  limit?: number
): Promise<Session[]> {
  home = home ?? getHomeDir()
  const sessions: Session[] = []

  await collectAntigravityCliSessions(home, targetDir, sessions, limit)
  await collectLegacyAntigravitySessions(home, targetDir, sessions, limit)

  return limitSessionList(sessions, limit)
}

async function collectAntigravityCliSessions(
  home: string,
  targetDir: string,
  sessions: Session[],
  limit?: number
): Promise<void> {
  const cliBrainDir = join(home, ".gemini", "antigravity-cli", "brain")
  try {
    const cliEntries = await readdir(cliBrainDir, { withFileTypes: true })
    for (const entry of cliEntries) {
      if (!entry.isDirectory()) continue
      const id = entry.name
      const brainSessionDir = join(cliBrainDir, id)
      const transcriptPath = join(brainSessionDir, ".system_generated", "logs", "transcript.jsonl")

      try {
        const s = await stat(transcriptPath)
        const matchesTarget = await antigravitySessionMatchesTarget(brainSessionDir, targetDir)
        if (!matchesTarget) continue

        pushLimitedSession(
          sessions,
          {
            id,
            path: transcriptPath,
            mtime: s.mtimeMs,
            provider: "antigravity",
            format: "antigravity-jsonl",
          },
          limit
        )
      } catch {}
    }
  } catch {}
}

async function collectLegacyAntigravitySessions(
  home: string,
  targetDir: string,
  sessions: Session[],
  limit?: number
): Promise<void> {
  const antigravityRoot = join(home, ".gemini", "antigravity")
  const conversationsDir = join(antigravityRoot, "conversations")
  const brainDir = join(antigravityRoot, "brain")

  try {
    const pbEntries = await readdir(conversationsDir, { withFileTypes: true })
    for (const entry of pbEntries) {
      if (!entry.isFile()) continue
      if (!entry.name.endsWith(".pb")) continue

      const id = entry.name.replace(/\.pb$/, "")
      const sessionPath = join(conversationsDir, entry.name)
      const brainSessionDir = join(brainDir, id)
      const matchesTarget = await antigravitySessionMatchesTarget(brainSessionDir, targetDir)
      if (!matchesTarget) continue

      try {
        const s = await stat(sessionPath)
        pushLimitedSession(
          sessions,
          {
            id,
            path: sessionPath,
            mtime: s.mtimeMs,
            provider: "antigravity",
            format: "antigravity-pb",
          },
          limit
        )
      } catch {}
    }
  } catch {}
}
