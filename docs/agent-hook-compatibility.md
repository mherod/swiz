# Agent hook compatibility

Swiz hook scripts produce a canonical response. Dispatch translates it into the originating agent's native protocol after merging hook results. A schema accepting a field does not establish that the host enforces it. The adapters therefore restrict output to the supported behaviour for each event.

This document describes Swiz's implementation checked against upstream documentation on 6 December 2026. Client version, hook enablement, and trust settings still determine which events run.

## Response contracts

| Agent       | Tool denial                                     | Argument rewrite                                           | Context                                           | Keep working after Stop           |
| ----------- | ----------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------- | --------------------------------- |
| Claude Code | `hookSpecificOutput.permissionDecision: "deny"` | `hookSpecificOutput.updatedInput`                          | Event-specific `additionalContext`                | `decision: "block"` with `reason` |
| Codex       | `decision: "block"` and a native denial         | `updatedInput` with explicit `permissionDecision: "allow"` | Event-specific context or `systemMessage`         | `decision: "block"` with `reason` |
| Cursor      | `permission: "deny"`, `agent_message`           | Generic `preToolUse`: `updated_input` with explicit allow  | `additional_context` on supported feedback events | `followup_message`                |
| Gemini CLI  | `decision: "deny"`, `reason`                    | `hookSpecificOutput.tool_input`                            | Event-specific context or `systemMessage`         | `decision: "deny"`, `reason`      |
| Antigravity | `decision: "deny"`, `reason`                    | `overwrite`                                                | Lifecycle `injectSteps`                           | `decision: "continue"`, `reason`  |

Ordinary advice does not grant permission. A denial wins over an argument rewrite. Swiz requires explicit canonical approval before forwarding rewritten arguments; it removes a conflicting rewrite when a blocking result wins. Claude's ordinary allow hints are omitted, while Codex retains the explicit allow required by its rewrite contract.

An explicit universal stop (`continue: false`) must not accidentally become a request for another turn. Cursor and Antigravity adapters distinguish this from a hook blocking the agent's attempt to finish.

### Claude Code

`PermissionRequest` accepts all six permission-suggestion variants: adding, replacing or removing rules, changing mode, and adding or removing directories. Validation preserves suggestion metadata without approving or applying it.

For shell `Monitor` calls, Bash-matched handlers run on a per-handler Bash projection during `PreToolUse` and `PermissionRequest`. Bash-derived approvals and input rewrites are discarded; pre-tool denials and approval requests remain effective. Explicit `Monitor` and unmatched handlers retain the native payload and output semantics. WebSocket monitors and post-tool events do not use the Bash alias. These boundaries follow [Claude's hook reference](https://code.claude.com/docs/en/hooks).

`PreSkillShellCommand` protects Bash and PowerShell commands injected while a skill loads, on Claude Code 2.1.332 or newer. Its dedicated synchronous policy applies shared command and sandbox checks, blocks destructive PowerShell deletion, and routes stash retirement to an ordinary tool call after loading. It runs outside Git repositories and in subagents, without task, skill-loading or delivery prerequisites. It cannot grant permission or rewrite input: `ask`, `defer`, and input rewrites become denials. A denial blocks the injected command; `continue: false` stops the skill invocation. Hook errors, malformed input/output and timeouts block. Generated handlers set `onFailure: "block"`; a missing Swiz binary exits nonzero. See [Claude's event reference](https://code.claude.com/docs/en/hooks#preskillshellcommand).

Standalone installation checks `claude --version`: supported versions receive the event, older versions lose only Swiz-managed entries for it, and unknown versions preserve existing entries without adding new ones. Doctor and startup self-heal honor the same capability gate. Plugin packages include the event and require users to verify the running host is 2.1.332+; the plugin manifest has no minimum-client-version enforcement. `requiredMinimumVersion` only works in managed settings, so Swiz does not write it into ordinary user settings. A successful CLI probe does not prove another desktop or embedded host uses that same version.

### Codex

Swiz removes fields that Codex parses but does not support on `PreToolUse`, including `continue`, `stopReason`, and `suppressOutput`. Canonical `ask` becomes a denial with an approval explanation. Rewrites retain explicit allow. `PermissionRequest` uses its separate nested `decision: { behavior, message? }`; advice leaves approval undecided, and a canonical denial becomes native `behavior: "deny"`. Reserved permission fields are rejected. These distinctions follow the [Codex hook contract](https://learn.chatgpt.com/docs/hooks).

The bundled permission-request handler records context; registering it does not create an automatic approval policy. Existing user handlers retain fields such as `onFailure` and `additionalContextLimit` when settings are merged.

### Cursor

Generic `preToolUse` approval requests become denials because that event does not enforce `ask`; the shell/MCP-specific adapters can retain `ask`. A shell-specific argument rewrite becomes an actionable denial because that response cannot carry the generic rewrite field. Post-tool feedback uses `additional_context`, and `postToolUseFailure` receives the same context shape. See the [current hook reference](https://docs.grok.com/build/agents-window/hooks), reached from Cursor's documentation.

Swiz decodes serialized `tool_output` JSON while retaining scalar values, including `false`, `0`, and `null`. Invalid JSON remains text. Failure payloads normalize `error_message` without inventing a successful result. Host/version coverage must be checked separately; a shell shim cannot supply editor or lifecycle events.

### Gemini CLI

Swiz emits Gemini's native decisions and `tool_input` rewrites. Canonical `ask` becomes a denial instead of silently allowing the action. Context and stop responses use the event-specific fields described in the [Gemini hooks reference](https://geminicli.com/docs/hooks/reference/).

### Antigravity

Global hooks live in `~/.gemini/config/hooks.json`; workspace hooks use `.agents/hooks.json`. Swiz writes a named `swiz` group: tool events contain matcher groups, while lifecycle events contain flat handlers. Native `allow` delegates to the host's permission policy; Swiz does not synthesize `auto_approve`. Session context uses `injectSteps`, and a blocked `PreInvocation` uses an error step with `terminationBehavior: "terminate"`. See the [Antigravity hooks reference](https://antigravity.google/docs/hooks/).

Current `edit_file`, `write_file`, and `read_file` names are recognized alongside retained historical aliases. Payload normalization handles `Path`, `Content`, literal `Target`/`Replacement`, and camelCase session/tool metadata. Ambiguous multi-edit projections remain unavailable rather than presenting an incomplete edit as complete. `PostToolUse` has no supported feedback payload, so its native response is `{}`.

## Event registration

`src/agents.ts` owns event mappings; `src/manifest.ts` owns handlers. Installation emits only supported, non-scheduled routes with a non-empty handler list. A known route is not evidence of an installed handler.

| Agent       | Mapped native events                                                                                                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, `SessionEnd`, `UserPromptSubmit`, `PreCompact`, `PostCompact`, `PermissionRequest`, `SubagentStart`, `SubagentStop`                                                                                          |
| Cursor      | `preToolUse`, `postToolUse`, `postToolUseFailure`, `stop`, `sessionStart`, `sessionEnd`, `beforeSubmitPrompt`, `preCompact`, `afterAgentResponse`, `subagentStart`, `subagentStop`; shell-specific `beforeShellExecution` and `afterShellExecution` registrations |
| Gemini CLI  | `BeforeTool`, `AfterTool`, `AfterAgent`, `SessionStart`, `SessionEnd`, `BeforeAgent`, `PreCompress`, `Notification`                                                                                                                                               |
| Antigravity | `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart`, `PreInvocation`                                                                                                                                                                                              |

See [Claude lifecycle coverage](./lifecycle-event-coverage.md) for its existing route inventory.

Reserved surfaces:

- Codex `Interrupt`, `PreModelRequest`, and `PostModelRequest` have no canonical Swiz handlers. `SessionEnd` is advisory and its installed synchronous timeout is capped at three seconds. `SessionStart` accepts the documented `fork` source.
- Antigravity `PostInvocation` is recognized as public but has no canonical mapping. Unsupported session, compaction, task, and permission events are not installed.

## Validation and recovery

The current dependency remains `agent-hook-schemas` 0.4.0. Swiz keeps narrow local compatibility definitions for gaps such as Claude permission suggestions and `PreSkillShellCommand`, Codex's `fork` source, Cursor failure context, and Antigravity lifecycle steps. A dependency upgrade must preserve these behaviours before removing those definitions.

The originating agent travels with the dispatch request, including through the daemon. Thin CLI errors, local timeout responses, daemon recovery advice, and fast Stop responses pass through the same native formatting boundary. An already-formatted daemon response is not translated a second time.

Regression coverage includes native output shapes, permission precedence, input normalization, generated plugin parity, installer preservation of user handlers, and subprocess recovery paths. These tests establish Swiz's emitted contract; they do not establish end-to-end acceptance by every installed client version.

After changing mappings, regenerate packaged hooks with `bun run scripts/build-plugin-hooks.ts`, run its `--check` mode and `src/plugin-package.test.ts`, then review `swiz install --hooks-only --dry-run --no-doctor` for the intended agents. Apply the reviewed installation and verify a second dry run has no changes. Restart the installed daemon with `swiz daemon restart` after changing modules already loaded by it.
