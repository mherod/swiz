import { spyOn } from "bun:test"

// Preflight tests exercise the CLI up to its first dispatch. Record attempts in
// the child's private working directory so a failed loopback connection cannot
// masquerade as a local decision. dispatch.test.ts covers the HTTP transport.
const requests: string[][] = []
async function daemonFetch(...args: Parameters<typeof fetch>) {
  const request = new Request(...args)
  const url = new URL(request.url)
  const event = url.searchParams.get("event") ?? ""
  const hookEventName = url.searchParams.get("hookEventName") ?? ""
  requests.push([request.method, url.origin + url.pathname, event, hookEventName])
  await Bun.write("daemon-requests.json", JSON.stringify(requests))
  if (process.env.SWIZ_TEST_HUNG_DAEMON === "1") return new Promise<Response>(() => {})
  return Response.json({
    systemMessage: "daemon reached",
    ...(event === "preSkillShellCommand" ? { hookSpecificOutput: { hookEventName } } : {}),
  })
}

spyOn(globalThis, "fetch").mockImplementation(Object.assign(daemonFetch, { preconnect: () => {} }))
