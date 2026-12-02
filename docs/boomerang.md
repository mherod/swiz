# SwizBoomerang

SwizBoomerang sends an authorized command through a temporary macOS user LaunchAgent and brings back its output, exit status and cleanup evidence. It uses the one-shot mechanism developed in Boomerang (formerly unsandboxyourself).

The MCP tool prepares and collects; the CLI executes through the agent's normal terminal approval path. Preparing a command does not approve it. The daemon never executes arbitrary commands for this tool, and there is no `execute` action or `approved` flag.

## Dependency setup first

Prefer the project's pinned package manager with strict offline mode and its original lockfile constraints. `--prefer-offline` and a frozen lockfile can still access the network.

Alternatively, reuse an existing checkout with matching lockfile, dependency manifests, package-manager/runtime versions and platform:

```sh
ditto "/path/to/compatible-worktree/node_modules" "/path/to/current-worktree/node_modules"
```

Copy whole dependency trees, verify workspace links resolve inside the intended checkout, and run a normal frozen offline relink when needed. Preserve lifecycle scripts and managed Git hooks. A populated content store alone does not prove that registry metadata is cached.

If these methods cannot supply the needed dependencies, use the already-authorized registry explicitly on that command. Do not silently turn an offline request into an online install or ask for the same authorization again. Platform resource and network denials remain binding; Boomerang is not an alternative route around them. The registry guard also checks installs inside `swiz boomerang`, and the CLI checks the underlying invocation before launching.

## MCP round trip

1. Call `SwizBoomerang` with `action: "prepare"`, an absolute executable followed by separate arguments, and optional `timeoutSeconds` and `env`. The working directory comes from the MCP client's project context.

   ```json
   {
     "action": "prepare",
     "command": ["/bin/echo", "hello"],
     "timeoutSeconds": 15
   }
   ```

2. Run the returned `invocation` through the native terminal tool. Every argument, environment override, working directory and timeout is visible in that invocation. Use the normal sandbox attempt and exact approved retry when justified. A generic launchctl exit 5 is ambiguous; it does not itself prove a sandbox restriction. Keep the same request ID for a failed bootstrap retry. Never rerun a completed command merely to collect its result.

3. Call `SwizBoomerang` with `action: "collect"` and the returned `requestId`. A missing receipt means no completed result is available; await any running terminal call instead of launching a duplicate.

The tool is registered on new `swiz mcp` connections. Reconnect an existing MCP client to discover it after upgrading. Restarting the canonical `com.swiz.daemon` LaunchAgent updates daemon handlers; it does not replace an already-running stdio server's tool catalog.

## CLI

```sh
swiz boomerang --timeout 15 --cwd "/path/to/project" -- /bin/echo "hello"
```

`--request-id` accepts an ID from MCP prepare; otherwise the CLI generates one. `--env KEY=VALUE` is repeatable. The caller's environment is not copied: the job receives its launchd environment plus explicit overrides. Supply a command-scoped `PATH` when lifecycle scripts need executables outside launchd's default path. Arguments after `--` belong to the executable, including flags; there is no implicit shell expansion.

Timeout defaults to 60 seconds and must be between 1 and 900 seconds. Timeout returns 124; SIGINT returns 130; SIGTERM returns 143. Child and launchctl failures preserve their exit codes. Cleanup failure changes an otherwise successful exit to 1 and is reported separately from the child result.

The CLI uses a unique `com.swiz.boomerang.*` service in the current user's `gui/<uid>` domain. Its plist and logs are temporary, with `RunAtLoad` and `KeepAlive` disabled. It never installs a persistent agent, enables/disables a service, changes the canonical daemon's ownership, or requests root access. Normal completion, timeout and handled interruption unload the service and verify its absence.

Receipts live in the private per-user temporary directory `/tmp/swiz-boomerang-<uid>`. Collection requires a UUID and the matching canonical project directory; it accepts neither arbitrary file paths nor symlinks. Each receipt retains up to 64 KiB of UTF-8 text per stream with explicit truncation flags. The native CLI forwards the full byte streams. Successful cleanup removes the temporary plist/log directory; cleanup failure retains it and reports the service name for inspection. Receipts remain available for later collection until temporary files are cleared.

A request already executing is locked against duplicate execution. An executed request cannot be replayed; create a new plan only for an intentionally new run. SIGKILL or machine shutdown cannot run CLI cleanup: inspect the exact reported service before recovering an interrupted run, and do not delete a lock merely to force a retry.
