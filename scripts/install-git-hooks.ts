import { runIdentityCommand, updateRepositoryGitConfig } from "../src/github-identity.ts"

const options = { cwd: process.cwd(), env: process.env }
const events = ["pre-commit", "commit-msg", "pre-push"]

async function git(args: string[], allowMissing = false) {
  const result = await runIdentityCommand(["git", ...args], options)
  if (result.exitCode === 0) return result.stdout
  if (allowMissing && result.exitCode === 1 && !result.stderr) return undefined
  throw new Error(result.stderr || `git ${args.join(" ")} failed`)
}

// Preserve embedded NUL separators between multiple values. Only a single
// exact command/event pair is ours. For flags, use Git's effective boolean.
async function read(key: string, type?: "bool") {
  const flags = type === "bool" ? ["--bool", "--get"] : ["--get-all"]
  const values = await git(["config", "--null", ...flags, key], true)
  return values?.slice(0, -1)
}

async function registration(event: string) {
  const name = `swiz-${event}`
  const key = `hook.${name}`
  const command = `sh scripts/git-hooks.sh ${event}`
  const [commands, triggers, eventEnabled, hookEnabled] = await Promise.all([
    read(`${key}.command`),
    read(`${key}.event`),
    read(`hook.${event}.enabled`, "bool"),
    read(`${key}.enabled`, "bool"),
  ])
  if (eventEnabled === "false" || hookEnabled === "false") {
    console.error(`prepare: preserving disabled Git hook ${name}.`)
    return
  }
  const changes: string[][] = []
  if (commands === undefined && triggers === undefined) {
    changes.push(["--add", `${key}.command`, command], ["--add", `${key}.event`, event])
  } else if (commands !== command || triggers !== event) {
    throw new Error(`prepare: preserving conflicting Git hook ${name}.`)
  }
  return { name, event, changes }
}

if ((await git(["rev-parse", "--show-toplevel"]))?.trimEnd() !== options.cwd) {
  throw new Error("prepare: expected the Swiz worktree root.")
}

// Validate every name before publishing a single repository config transaction.
const hooks = (await Promise.all(events.map(registration))).filter((hook) => hook !== undefined)
const changes = hooks.flatMap((hook) => hook.changes)
if (changes.length) {
  await updateRepositoryGitConfig(options, runIdentityCommand, changes, "Register Swiz Git hooks")
}
for (const { name, event } of hooks) {
  const listed = await git(["hook", "list", event])
  if (!listed?.split("\n").includes(name)) throw new Error(`prepare: inactive Git hook ${name}.`)
  console.error(`prepare: active Git hook ${name}.`)
}
