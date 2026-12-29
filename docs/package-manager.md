# swiz pm

`swiz pm` is Swiz's native npm package manager. The Swiz daemon resolves registry
metadata, downloads and verifies tarballs, reads and writes project files, and
links dependencies itself using Bun APIs. Installation does not launch npm, pnpm,
or Bun's package manager and does not depend on an installed pnpm executable.

The CLI only transports requests, input, output, and exit status over loopback.
All package filesystem and network IO, including script subprocesses, belongs to
the daemon. There is no local execution fallback. On macOS, install the service
with `swiz daemon install`, or load new code into the existing service with
`swiz daemon restart`. On Linux, run `swiz daemon` under your process supervisor.

```sh
swiz pm install
swiz pm add lodash
swiz pm add typescript -D
swiz pm remove lodash
swiz pm update
swiz pm install --frozen-lockfile
swiz pm install --offline --frozen-lockfile
swiz pm install --force
swiz pm install --prod --ignore-scripts
swiz pm run test -- --watch
swiz pm exec tsc --noEmit
swiz pm --filter '@example/*' run build
swiz pm --filter ./packages/app add lodash
swiz pm -C packages/app list --json
swiz pm store path
swiz pm help
```

`swiz pm` without a command installs the project. `i`, `rm`, `uninstall`, `up`,
and `ls` are aliases. A script name can replace `run <name>`. Script and executable
arguments are forwarded literally, with local `node_modules/.bin` directories on
`PATH`; their exit status is preserved. Binary stdin/stdout and stderr are relayed
through the daemon. Scripts receive pipes, not a pseudo-terminal. Commands that
require terminal raw mode are not supported. Commands run on macOS and Linux.

Each daemon job receives the caller's working directory and environment without
changing the daemon's global environment or cwd. Up to four jobs may run at once;
install locks still serialize mutations within one workspace. Client disconnects
and interrupts cancel downloads and terminate script process groups. Daemon
shutdown cancels active jobs and waits for installation cleanup. The CLI never
automatically retries a disconnected mutation.
Quiet jobs remain connected beyond Bun's default HTTP idle timeout. The client
still bounds the initial daemon response and honors interrupts and cancellation.

## Compatibility contract

This first implementation targets a defined subset of pnpm's CLI and v9 project
format; it is not a complete replacement for every pnpm feature.

| Area                  | Supported behavior                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Registry resolution   | npm versions, semver ranges, dist tags, scoped packages, `npm:` aliases, transitive and optional dependencies                                                                                    |
| Lockfiles             | v9 `pnpm-lock.yaml` project documents, optionally preceded by pnpm's package-manager environment document; importers, packages, snapshots, and existing peer-context snapshots                   |
| Reproducible installs | A matching lock skips registry metadata resolution; frozen installs reject manifest/workspace/override/hook/extension/patch drift; an unchanged lock retains its original bytes                  |
| Resolution hooks      | Root `.pnpmfile.mjs` or `.pnpmfile.cjs` with synchronous or asynchronous `hooks.readPackage`; pnpm-compatible `pnpmfileChecksum`                                                                 |
| Overrides             | Root `overrides` with exact/scoped package names, target version ranges, immediate-parent selectors, registry versions/ranges/tags, `npm:` replacements, and `-` removals                        |
| Manifest extensions   | `packageExtensions` with package/version selectors, missing dependency and peer entries, and pnpm-compatible checksums                                                                           |
| Patches               | Exact-version `patchedDependencies`, pnpm SHA-256 hashes, and unified text edits, additions, or deletions                                                                                        |
| Workspaces            | `pnpm-workspace.yaml` package globs and exclusions, root importer, `workspace:*`, `workspace:^`, `workspace:~`, version ranges, aliases, relative workspace references                           |
| Package layout        | Isolated `.pnpm/<snapshot>/node_modules/<package>` directories, direct dependency symlinks, transitive links, executable wrappers, private hoists under `.pnpm/node_modules`                     |
| Dependency edits      | `add`, `remove`, dependency group flags `-D`/`-O`/`-P`, `-E`, workspace-root `-w`, filtered edits, workspace-wide updates within manifest ranges                                                 |
| Install options       | `--frozen-lockfile`, `--no-frozen-lockfile`, `--lockfile-only`, `--offline`, `--force`, `--prod`, `--no-optional`, `--ignore-scripts`                                                            |
| Selection             | `-C`/`--dir`, `-r`/`--recursive` for scripts/edits, `--filter` package-name globs or relative paths                                                                                              |
| Configuration         | CLI registry/cache options; npm and Bun registry environment overrides; user, workspace-root, and current-project `.npmrc`; scope registries and URL-scoped `_authToken` with `${ENV}` expansion |

Install and update resolve the entire workspace into a shared root lockfile.
Filtered installs and filtered updates are rejected; filters select packages for
add/remove/run/exec/list. Adding to a workspace root requires `-w` or an explicit
filter. Recursive script execution orders selected workspace dependencies first;
cycles are reported. The root is excluded from recursive scripts by default.

Installed registry dependencies are privately hoisted by default, as in pnpm, so
packages with undeclared transitive imports can resolve them. These links are not
exposed in the project's top-level `node_modules`. Declared dependencies retain
their own isolated versions; private-hoist conflicts prefer the closest dependency
in breadth-first order. `hoist: false` disables this, and `hoistPattern` supports
package-name `*` wildcards (including scoped names) and `!` exclusions in workspace
configuration. `publicHoistPattern` uses the same matching rules to expose selected
packages at the root; direct root dependencies retain their declared versions.
Hoisted linkers remain unsupported. For projects declaring pnpm 11 or later,
linker and install settings come from workspace configuration; `.npmrc` supplies
registry and authentication settings, matching pnpm's configuration split.

Executable wrappers expose the executable package's dependency context and
private hoists through `NODE_PATH`, preserving caller-provided paths. This lets
tools resolve plugins from configuration files in workspace directories, as pnpm
does. Wrappers preserve arguments and exit status and remain usable when the
workspace moves or the wrapper is invoked through another symlink.

Fresh resolution supports ordinary peer dependencies with automatic peer
installation. A single fresh resolution cannot select multiple versions of the
same peer provider, workspace peer providers, or providers with their own peers.
Those cases fail explicitly; existing compatible v9 snapshots can carry multiple
registry peer contexts. Explicit project configuration with `autoInstallPeers:
false` is not supported.

Workspace importer peers, including optional peers, are automatically installed
when no dependency group already declares the package. Existing `file:` directory
snapshots can reference included workspace projects. Their files are copied into
the isolated store using `files` patterns, with package manifests, main entries,
and README/license files retained. An explicit `files` list takes precedence over
root `.npmignore` and `.gitignore` files. Other local ignore rules and selected
symlinks fail explicitly. Fresh resolution of `file:` specifiers is not yet supported.

For two-document locks, Swiz installs the application graph from the second
document and preserves the first document byte for byte, including when dependency
edits rewrite the application graph. It does not install or switch pnpm itself.
Environment documents with config dependencies are rejected because those packages
can change dependency resolution. Overrides come from `pnpm-workspace.yaml` or,
when absent there, the root `package.json#pnpm.overrides`; importer specifiers
record the effective override without changing the manifest's declared range.
Selectors such as `brace-expansion@1` match intersecting declared dependency
ranges. `parent@^2>child@<3` additionally matches the immediate parent's name and
version; a matching parent rule takes precedence over a generic rule. Overrides
apply once to each manifest after `readPackage`, including workspace importers,
so a global rule cannot overwrite a parent-specific alias. Removal rules delete
matching dependency entries and associated peer metadata.

Package extensions fill missing dependency or peer entries before `readPackage`
and overrides. Existing declarations and peer metadata take precedence. Patch
files are read from within the workspace, hashed with CRLF normalization, and
applied to staged packages before linking or lifecycle scripts. Frozen installs
validate extension and patch checksums before installation changes. Binary
patches, renames, mode changes, and changes to package identity are rejected.
Text hunks follow pnpm's trailing-whitespace tolerance and search up to 20 lines
either side of their recorded position. Unchanged line endings and explicit
final-newline annotations are preserved.

Install commands discover `.pnpmfile.mjs` before `.pnpmfile.cjs`, alongside the
root lockfile. `readPackage` may change workspace and registry dependency
manifests for resolution, including replacing a peer with an aliased dependency.
Those transformations affect the lockfile and links but do not rewrite project
manifests or extracted package manifests. Package names and versions must remain
unchanged. `--ignore-scripts` disables lifecycle scripts, not resolution hooks.

Each install loads hooks in a fresh Bun subprocess owned by the daemon, using the
caller's environment and workspace-root cwd. Hook imports and globals cannot leak
between installs. Hook logs are relayed, errors fail the install, and cancellation
terminates the hook process group. This is process isolation, not a sandbox for
untrusted hook code.

When the module exports `hooks`, Swiz records pnpm's SHA-256/base64 checksum of the
file after normalizing CRLF to LF. Imported helper files are not part of that
checksum, matching pnpm. Frozen installs reject a missing, added, or changed hook
checksum before dependency requests or installation changes. A non-frozen install
resolves again and records the new checksum. Hook-file changes detected during
installation abort before replacing project files.

The following are not yet supported: older/newer lockfile versions, other
multi-document layouts, config dependencies, catalogs, override group/wildcard or
convergence selectors, override `$` references,
custom/global pnpmfile paths, `ignorePnpmfile`, pnpmfile hooks
other than `readPackage`, custom hook resolvers/fetchers,
injected workspaces, hoisted linkers, fresh `file:` resolution, Git/URL dependency specifiers,
arbitrary local links outside the workspace, workspace links inside registry
snapshots, advanced filter expressions, targeted updates, global installs,
publishing, audit, and pnpm store-management commands. Known unsupported
resolution settings and options produce errors instead of being silently applied.
Registry/transport failures, including optional-package failures, are reported;
platform-incompatible optional subtrees are skipped.

Swiz uses its own verified package cache, defaulting to `~/.cache/swiz/pm/v1`.
`--store-dir` changes that cache for one command. It does not share pnpm's
content-addressable store, `.modules.yaml`, or workspace-state metadata.
Nested pnpm commands may warn when their pre-run check cannot find pnpm's
workspace-state file. Switching managers may rebuild `node_modules`; the shared
interchange artifact is `pnpm-lock.yaml`.
Cached tarballs are verified again before use. On macOS, pristine extracted
packages are also cached and checked for changed files, permissions, and links.
A best-effort native `clonefile` accelerator creates independent copy-on-write
directories; patches and build scripts cannot modify the cached package or other
peer snapshots through shared hard links. If the accelerator or filesystem does
not support cloning, or the optional unpacked cache cannot be populated, Swiz
extracts the verified tarball instead. Other platforms continue to use tarball
extraction. Offline fresh resolution also
requires cached registry metadata. In CI, an existing lockfile is frozen by
default; `--no-frozen-lockfile` opts into resolution.

After a successful install, Swiz records a private receipt in
`node_modules/.swiz-pm-state.json`. An unchanged install can reuse the installed
tree and completed dependency builds while still validating frozen-lockfile,
hook, and patch settings and running workspace lifecycle scripts. Reuse requires
matching manifests, lockfile, configuration, install options, caller environment
(excluding per-request tracing IDs, which remain forwarded unchanged),
platform, and Node/Bun executable identities. Selected local `file:` contents and
permissions are fingerprinted separately. If only those inputs change, Swiz
replaces their snapshots and rebuilds affected dependents with permitted
lifecycle scripts. Unrelated snapshots, executable wrappers, dependency links,
and completed builds remain intact. Workspace lifecycle scripts still run.

Installed files are checked using inode, size, mode, modification
and change timestamps; directory entries and symlink targets are also checked
without following symlinks. This metadata check does not reread every installed
file's contents. Missing or changed entries conservatively trigger a rebuild.
Importer-level `node_modules/.cache`, `.vite`, `.vite-temp`, `.vitest-cache`, and
`.pnpm-task-run-state-v1` tool outputs do not invalidate the receipt; directories
with those names inside installed packages remain checked. Package contents are
recorded separately, so refreshing one local package does not require recording
every unchanged package again.
An older receipt format triggers one full install to establish the new receipt.

`--force` bypasses installation reuse and rebuilds from the verified package
cache, downloading cache misses as usual. A lifecycle failure leaves no
successful reuse receipt.
Package preparation overlaps up to four packages and eight file writes per
package. Cache downloads are published by atomic rename; failed or cancelled
preparation drains started work before removing staging files.

Set `SWIZ_PM_PROFILE=1` to print daemon-side phase timings for resolution,
materialization, linking, lifecycle scripts, and reuse validation.

See the [Plugg performance comparison](package-manager-performance.md) for cold
and warm install measurements, disk-footprint limits, and regression evidence.

## Lifecycle scripts and installation failures

Project `preinstall`, `install`, `postinstall`, and `prepare` scripts run after
linking. Dependency `preinstall`, `install`, and `postinstall` scripts use
`allowBuilds` when configured: names and exact-version selectors are supported,
explicit denial wins, and unlisted packages do not build. Otherwise the legacy
workspace or root `package.json#pnpm.onlyBuiltDependencies` list applies.
`--ignore-scripts` and the corresponding
`.npmrc`/environment setting disable all install lifecycle scripts. Swiz does not
implicitly invoke node-gyp for packages containing `binding.gyp`.

Resolution, integrity checks, archive validation, and link construction finish in
a temporary directory before replacing installed directories or saving manifests.
Failed preparation leaves the previous installation and manifests intact. Swaps
have rollback handling; if rollback itself fails, the error identifies preserved
recovery files. A lifecycle-script failure returns a failure status while keeping
the newly installed tree and lockfile, as scripts may already have side effects.

Tarballs must contain one top-level directory with a `package.json`, typically
`package/` or a DefinitelyTyped package name. That directory is stripped during
extraction. Harmless `.` path components are normalized, and duplicate entries
with identical contents and permissions are coalesced. Mixed roots, conflicting
normalized paths, traversal paths, escaping binary paths,
archive links, and special files are rejected. Archive and response sizes are
bounded. Published manifests may use legacy array-form `engines` or a semver `v`
prefix; version identity is compared after normalization and package bytes stay
unchanged. The strongest recognized integrity algorithm must match. Registry tokens
are scoped to the configured host/path on each request, including redirects;
HTTPS-to-HTTP redirects are rejected. Installation has a workspace lock to prevent
two Swiz installations from replacing the same tree concurrently. After an
interrupted process, confirm it has stopped before removing the reported
`.swiz-pm-install-lock` directory.

## Verification

The local-registry integration suite exercises transitive imports, executable
wrappers, scoped packages, aliases, workspace links, frozen and offline installs,
dependency edits, script exit codes, platform filtering, integrity failures,
unsafe paths, unsupported peer contexts, hook checksum drift, fresh hook processes,
hook failures, and cancellation cleanup:

```sh
bun test src/commands/pm/pm.test.ts src/commands/pm/overrides.test.ts src/commands/pm/configuration.test.ts src/commands/pm/store.test.ts src/commands/pm/concurrency.test.ts src/commands/pm/install-state.test.ts src/commands/pm/performance.test.ts --reporter=dots --parallel=2
```

An optional interoperability test uses an already installed pnpm executable as a
reference against the temporary local registry. It never installs into the Swiz
checkout or downloads pnpm:

```sh
SWIZ_PM_PNPM_ORACLE=/absolute/path/to/pnpm bun test src/commands/pm/pm.test.ts --reporter=dots
```

The reference check was exercised with pnpm 12.16.1: pnpm accepted Swiz's v9 lock
with frozen validation, including direct and transitive dependency overrides,
then Swiz consumed pnpm's regenerated lock offline and loaded the overridden
transitive dependency. The native suite also passes on Bun 1.3.14.
The hook interoperability check was exercised with pnpm 12.13.0. It covers
pnpm-generated and Swiz-generated locks, changed hook checksums, CRLF
normalization, transformed workspace dependencies, and replacing a peer dependency
with an npm alias. Live LaunchAgent acceptance kept a project's TypeScript 7
dependency while a parser plugin resolved the TypeScript 6 API alias; hook-worker
and executable parent PIDs matched the service. Both managers rejected checksum
drift before registry requests, and Swiz refreshed it from its offline cache.
Parent/version/alias override interoperability was also checked against native
pnpm 12.10.1 and 12.13.0: fresh resolution produced matching importer and snapshot graphs,
and each manager accepted the other's frozen lockfile.

Real-project acceptance used an isolated committed snapshot of
`@mherod/resect@1.9.0` (`93f80c4a8495f0c9d8532f823a63765265d4c32f`). Through the
shared LaunchAgent daemon, Swiz installed 221 of its 228 locked snapshots on
macOS arm64, skipping incompatible optional packages. TypeScript checking,
50 tests across four focused files, the CLI version command, the Biome executable,
and an MCP `initialize` handshake passed. An offline frozen reinstall retained
the exact original manifest, workspace configuration, and two-document lockfile.
The child-process parent PID matched the LaunchAgent daemon. A subsequent
lifecycle-enabled install observed the root `prepare` script under that daemon;
none of the 221 installed dependency manifests had install lifecycle scripts.
The full Bun 1.3.14 suite passed all 1,765 tests across 135 files with one worker.
Two-worker full runs had variable failures under both Swiz and native pnpm;
all 103 tests in the six affected files passed with two workers under each.

Plugg acceptance used two isolated copies of committed snapshot
`d0a4edbd8e6e0aa71a643145749a50a0bc8c18d6`, comparing native pnpm 12.10.1 with
Swiz through the LaunchAgent. Lifecycle-enabled frozen installs covered all 105
override selectors, 48 workspace importers, 4,231 reachable snapshots, 18,405
dependency edges, and 235 workspace links. Independent audits found identical
snapshot sets, optional exclusions, all 4,231 installed manifests, and 34 patched
files across 13 contexts for the eleven configured patches. All 14,151 archived
source files remained unchanged in both copies.

The full `test:all` selection ran with two Turbo tasks and two Vitest workers.
After reproducing normal Git index state, running browser suites through the
same daemon, refreshing both managers' local `file:` copies after workspace
builds, and fixing executable dependency-context resolution, affected-project
reruns passed. Final per-project counts matched across 38 test-bearing projects:
34,895 passed and 42 skipped, with no remaining failures. These totals combine
the full runs and explicit reruns; neither initial full run was entirely green.
Those initial runs used Node 26.13.0 and Bun 1.4.4 for project scripts; Plugg
declares Node 22.x, so they established parity only on that tested runtime.

The same isolated snapshots were subsequently reinstalled with lifecycle scripts
enabled on Node 22.23.5 (macOS arm64, ABI 127), retaining the project's Bun 1.4.4.
Both native `re2` installations passed a Node require-and-execute check. Each
complete `test:all -- --force --concurrency=2` invocation then exited successfully,
with `VITEST_MAX_WORKERS=2` and zero Turbo cache hits. Both phases completed all
35 and 67 tasks, and every project's counts matched: 34,895 passed and 42 skipped
across 38 test-bearing projects. No affected-project reruns were needed.

Each manager also passed the separate root script suite (164 Node tests and 65
Bun tests), Firebase browser-storage checks (24 tests plus six against the
CommonJS export), filesystem-cleaner tests (24), and Storybook helper tests (29).
Graph, manifest, patch, and archived-source audits retained the same parity and
unchanged source files. No additional Swiz code fixes were required for Node 22.
Nested pnpm commands can warn about Swiz's distinct install metadata; the graph
audit checks actual installed resolution independently.

Format references: [pnpm v9 lockfile specification](https://github.com/pnpm/spec/blob/master/lockfile/9.0.md),
[pnpm workspace protocol](https://pnpm.io/10.x/workspaces), and
[pnpm isolated node_modules layout](https://pnpm.io/10.x/symlinked-node-modules-structure),
[pnpm environment lock documents](https://github.com/pnpm/tasks/issues/27), and
[pnpm overrides](https://pnpm.io/settings/dependency-resolution#overrides), and
[pnpmfile hooks](https://pnpm.io/pnpmfile).
