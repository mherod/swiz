import { expect, test } from "bun:test"
import { enrichDispatchPayload } from "./daemon-client.ts"
import { applyDispatchEnv, buildSpawnContext } from "./engine.ts"
import { extractCallerEnv } from "./worker-types.ts"

const context = { CODEX_THREAD_ID: "dispatch-fixture", SWIZ_CLIENT_TEST_CONTEXT: "1", TERM: "dumb" }
const transport = [
  "CODEX_NETWORK_PROXY",
  "CODEX_NETWORK_PROXY_ATTRIBUTION",
  "CODEX_NETWORK_PROXY_BROKERED_CREDENTIALS",
  "HTTPS_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "no_proxy",
  "GIT_SSL_NO_VERIFY",
  "GIT_SSL_CAINFO",
  "GIT_PROXY_SSL_CAINFO",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "GH_TOKEN",
]
const supplied = {
  ...context,
  ...Object.fromEntries(transport.map((key) => [key, "payload-override"])),
  SWIZ_INVALID: { nested: true },
}

test("dispatch carries session context without copying managed proxy metadata", () => {
  const key = "CODEX_NETWORK_PROXY_TEST_METADATA"
  const saved = process.env[key]
  try {
    process.env[key] = "private"
    const captured: Record<string, any> = {}
    enrichDispatchPayload(captured, "codex")
    expect(Object.hasOwn(captured._env, key)).toBe(false)
    const enriched: { _env: Record<string, unknown> } = { _env: supplied }
    enrichDispatchPayload(enriched, "codex")
    expect(enriched._env).toEqual(context)
  } finally {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
})

test("the worker, pre-parsed spawn and inline dispatch use process-owned network settings", () => {
  const payload = JSON.stringify({ _env: supplied, cwd: "/fixture" })
  expect(extractCallerEnv(payload)).toEqual(context)
  const before = new Map(
    [...transport, ...Object.keys(context)].map((key) => [key, process.env[key]])
  )
  const { spawnEnv, spawnCwd } = buildSpawnContext(payload)
  expect(spawnCwd).toBe("/fixture")
  const restore = applyDispatchEnv(payload)
  try {
    for (const key of transport) {
      expect(spawnEnv?.[key] === before.get(key)).toBe(true)
      expect(process.env[key] === before.get(key)).toBe(true)
    }
    for (const [key, value] of Object.entries(context)) {
      expect(spawnEnv?.[key]).toBe(value)
      expect(process.env[key]).toBe(value)
    }
  } finally {
    restore()
  }
  for (const [key, value] of before) expect(process.env[key] === value).toBe(true)
})

test.each(["{", "null", "{}", '{"_env":[]}'])(
  "malformed caller context is ignored (%s)",
  (input) => {
    expect(extractCallerEnv(input)).toBeNull()
    expect(buildSpawnContext(input).spawnEnv).toBeUndefined()
    applyDispatchEnv(input)()
  }
)
