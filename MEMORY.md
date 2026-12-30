# Swiz repository memory

[AGENTS.md](AGENTS.md) is the shared guide. Each `CLAUDE.md` points to its sibling. The links below identify the rule or implementation that answers each question.

## Git and session closure

- [Delivery sequence](scripts/AGENTS.md#delivery-sequence) covers commit ownership, signature checks, the permitted destination, remote parity and CI for the pushed SHA.
- [Recovery and completion](scripts/AGENTS.md#recovery-and-completion) covers interrupted pushes, timeouts, cancelled runs and the ordered stop checklist.
- [Test selection](scripts/AGENTS.md#test-selection-and-verification) explains the differences between Git’s pre-push input and [the CI workflow](.github/workflows/ci.yml).

## Stop hook: CI + native tasks (hard gate)

| Stop message                                   | Where to check                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| “Wait for CI to complete, then check results”  | [Delivery steps 8–9](scripts/AGENTS.md#delivery-sequence) apply even for `task #unkn-1`.                            |
| “If the work is already done, use TaskUpdate…” | [Completion evidence](AGENTS.md#tasks) and [the task store](src/AGENTS.md#task-storage) cover native and MCP tasks. |
| “If the work is still needed…”                 | [Issue acceptance](AGENTS.md#issues) and [delivery](AGENTS.md#commit-and-push) cover unfinished work.               |

Set `RUN_ID` to the verified CI run ID. This query keeps all jobs visible.

```sh
gh run view "$RUN_ID" --json conclusion,status,jobs --jq '{conclusion,status,jobs:[.jobs[]|{name,conclusion,status}]}'
```

[Issue #300](https://github.com/mherod/swiz/issues/300) records the historical `swiz tasks complete` evidence prefixes (`commit:`, `pr:`, `file:`, `test:`, `note:`). Current task updates use the [task tools](AGENTS.md#tasks).

## Hook edge cases

- [Hook development](hooks/AGENTS.md) covers dispatch, payloads, side effects, GitHub throttling and stop feedback.
- [Source conventions](src/AGENTS.md) cover daemon verification, settings, GitHub identity, guardian decisions and conversion tests.
- [Issue handling](AGENTS.md#issues) covers label gates, body files and completion evidence. [Commit instructions](scripts/AGENTS.md#delivery-sequence) cover literal paths in messages.

## Local context

[Project memory](AGENTS.md#project-memory) describes the boundary between shared rules and local evidence. When present, `.swiz/memory/MEMORY.md` is the checkout-local index selected by [resolveProjectMemory()](src/project-memory.ts).
