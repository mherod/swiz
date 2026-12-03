import { afterEach, beforeEach, expect, it } from "bun:test"
import { mkdtempSync, rmSync, symlinkSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InstallState } from "./install-state.ts"
import type { Workspace } from "./model.ts"

let root: string
let workspace: Workspace
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "swiz-pm-state-"))
  const project = { dir: root, id: ".", manifest: { name: "app" }, original: '{"name":"app"}' }
  workspace = { root, current: project, projects: [project], config: {} }
  await Bun.write(join(root, "node_modules/entry.js"), "first")
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it("detects same-size edits even when the original modification time is restored", async () => {
  const file = join(root, "node_modules/entry.js")
  const timestamp = 1_234_567_890
  utimesSync(file, timestamp, timestamp)
  const state = new InstallState(workspace, "inputs")
  await state.record()
  expect(await state.reusable()).toBeDefined()
  await Bun.write(file, "other")
  utimesSync(file, timestamp, timestamp)
  expect(await state.reusable()).toBeUndefined()
})

it("requires a matching input digest and tolerates a damaged receipt", async () => {
  await new InstallState(workspace, "before").record()
  expect(await new InstallState(workspace, "after").reusable()).toBeUndefined()
  await Bun.write(join(root, "node_modules/.swiz-pm-state.json"), "invalid JSON")
  expect(await new InstallState(workspace, "before").reusable()).toBeUndefined()
})

it("checks symlink targets without traversing their directory contents", async () => {
  const external = join(root, "workspace-files/entry.js")
  await Bun.write(external, "first")
  symlinkSync("../workspace-files", join(root, "node_modules/workspace"), "dir")
  const state = new InstallState(workspace, "inputs")
  await state.record()
  await Bun.write(external, "changed outside node_modules")
  expect(await state.reusable()).toBeDefined()
})
