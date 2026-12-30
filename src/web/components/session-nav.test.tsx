import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { Window } from "happy-dom"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import type { SessionActionError, SessionPreview } from "./session-browser-types.ts"
import { SessionNav } from "./session-nav.tsx"

const CWD = "/project"
let window: Window
let container: HTMLElement
let root: Root
let kills: Array<[string, number]>
const globals = new Map<string, PropertyDescriptor | undefined>()

beforeEach(() => {
  window = new Window({ url: "http://localhost/" })
  for (const [key, value] of Object.entries({
    window,
    document: window.document,
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  kills = []
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  await window.happyDOM.close()
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
  globals.clear()
})

async function render(sessions: SessionPreview[], actionError: SessionActionError | null = null) {
  const project = { cwd: CWD, name: "project", lastSeenAt: Date.now(), sessionCount: 1, sessions }
  await act(async () =>
    root.render(
      <SessionNav
        projects={[project]}
        killingPids={new Set()}
        deletingSessionId={null}
        actionError={actionError}
        selectedProjectCwd={CWD}
        selectedSessionId={null}
        onSelectProject={() => {}}
        onSelectSession={() => {}}
        onKillAgentPid={(sessionId, pid) => {
          kills.push([sessionId, pid])
        }}
        onDeleteSession={() => {}}
      />
    )
  )
}

function row(sessionId: string): HTMLElement {
  const button = container.querySelector(`[data-session-select="${sessionId}"]`)
  return button!.closest<HTMLElement>(".session-row")!
}

function session(id: string, extra: Partial<SessionPreview>): SessionPreview {
  return { id, provider: "claude", mtime: Date.now(), ...extra }
}

describe("SessionNav kill button", () => {
  it("kills the process of the row that was clicked", async () => {
    await render([
      session("first", { processAlive: true, processPids: [100] }),
      session("second", { processAlive: true, processPids: [200] }),
    ])

    await act(async () =>
      row("second").querySelector<HTMLButtonElement>(".session-action-kill")!.click()
    )
    const confirmation = row("second").querySelector(".session-action-confirm-kill")!
    expect(confirmation.getAttribute("aria-label")).toBe(
      "Confirm killing session second, process 200"
    )
    expect(row("first").querySelector(".session-action-confirm-kill")).toBeNull()
    expect(kills).toEqual([])

    await act(async () => confirmation.querySelector("button")!.click())
    expect(kills).toEqual([["second", 200]])
  })

  it("offers no kill or delete when the process cannot be matched to a session", async () => {
    await render([
      session("matched", { processAlive: true, processPids: [100] }),
      session("unmatched", { processAlive: true, processPids: [] }),
      session("finished", { processAlive: false, processPids: [] }),
    ])

    expect(row("matched").querySelector(".session-action-kill")).not.toBeNull()
    expect(row("unmatched").querySelector(".session-action-kill")).toBeNull()
    expect(row("unmatched").querySelector(".session-action-delete")).toBeNull()
    expect(row("finished").querySelector(".session-action-kill")).toBeNull()
    expect(row("finished").querySelector(".session-action-delete")).not.toBeNull()
  })

  it("shows a refused action on the row it belongs to", async () => {
    await render([session("first", {}), session("second", {})], {
      sessionId: "second",
      message: "Nothing was stopped.",
    })
    expect(row("second").querySelector('[role="alert"]')!.textContent).toBe("Nothing was stopped.")
    expect(row("first").querySelector('[role="alert"]')).toBeNull()
  })
})
