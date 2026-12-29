# Plugg install performance

Measured on 3 December 2026 using the isolated Plugg snapshot from the
[Node 22 compatibility checks](package-manager.md#verification). Changes to
local package outputs now refresh the affected snapshots instead of replacing
every workspace's `node_modules`. On this macOS host, a pristine unpacked cache
also brought clean cached reinstall time close to pnpm.

## Install time

Times include the CLI, daemon request, integrity checks, linking, and enabled
lifecycle scripts. Setup, deletion before clean reinstalls, and subsequent disk
measurement are excluded. Warm, changed-output, and clean results are medians
of three paired samples; cold results are one sample per manager.

| Scenario                                     |         Swiz |         pnpm |
| -------------------------------------------- | -----------: | -----------: |
| Empty package caches and no installed tree   |    249.993 s |    194.590 s |
| Unchanged installed tree and warm caches     |     23.192 s |     17.180 s |
| Two local packages' selected outputs changed |     21.488 s |     15.524 s |
| Deleted installed tree, caches retained      | **37.812 s** | **37.677 s** |

| Scenario               | Swiz samples             | pnpm samples             |
| ---------------------- | ------------------------ | ------------------------ |
| Unchanged              | 25.806, 23.192, 16.232 s | 18.121, 17.180, 15.937 s |
| Changed outputs        | 21.488, 22.232, 18.676 s | 16.678, 15.524, 14.424 s |
| Clean cached reinstall | 68.628, 37.812, 32.230 s | 37.677, 40.094, 31.125 s |

The clean cached medians differ by 0.135 seconds. The Swiz range of
32.230–68.628 seconds and pnpm range of 31.125–40.094 seconds show substantial
variation; this small sample does not establish a general winner. Managers ran
sequentially with their order counterbalanced across pairs. No unrelated heavy
I/O ran during accepted timed samples. The full test workload ran afterwards.

Cold means empty package and auxiliary caches, not a flushed operating-system
cache or cold registry/CDN. pnpm reported a low-speed registry warning during
its cold install. Both cold runs were slower than the previous comparison, so
the difference from that earlier run cannot be attributed solely to this code.

The previous delivered Swiz revision, `af43e4d19834217893c1986e35c44eb33ccbce76`,
took 95.083 seconds for one clean cached reinstall and 157.371 seconds for an
install after the full test suite changed local outputs. That latter run
replaced the whole workspace and spent 56.997 seconds deleting the old tree.
These are historical observations, not an additional matched control for the
new three-sample series. The previous report remains available in that revision.

A further unchanged Swiz install took 13.875 seconds. After fallback-only
hardening, a separate clean reinstall took 30.388 seconds. These acceptance
samples precede the final tool-cache exclusions and are excluded from the
paired medians.

## Changed local outputs

Each paired changed-output sample modified `shared-schemas`' generated source
map and `server-crm`'s generated `.turbo` log. Both files belong to their local
package's selected contents; `server-crm` has no `files` allowlist. The changes
were restored before the clean reinstall series.

All three Swiz samples refreshed exactly two snapshots and retained the other
4,229 snapshots' package-directory and manifest inodes. The root
`node_modules` directory was retained, and installed bytes matched the changed
source files. pnpm also produced the expected bytes. Its existing local files
were hard-linked to the source, so changes to those files were already visible
before installation; the newly added log still required an install. Inode
replacement alone is not evidence that a lifecycle script rebuilt a package.

The implementation separates local-content fingerprints from other install
inputs. When only local contents change and the installed tree remains intact,
it stages those local snapshots and any affected packages with permitted build
scripts, then replaces only the selected package directories. Existing
dependency links and executable wrappers keep their stable target paths.
Workspace lifecycle scripts still run. Manifest, lockfile, configuration,
runtime, build-policy, or installed-tree changes retain conservative full
reinstallation behavior; `--force` bypasses installed-tree reuse.

The receipt stores separate hashes for workspace layout and each snapshot.
Validation still checks the installed tree; recording a successful partial
refresh only needs to rehash replaced snapshots. Importer-level `.cache`,
`.vite`, `.vite-temp`, `.vitest-cache`, and `.pnpm-task-run-state-v1` directories
are excluded from tree validation, while directories with those names inside
installed packages remain checked.

The first full-suite acceptance exposed those last two directories: the tests
passed, but their task-state and transpiler-cache output caused a 66.080-second
full reinstall. A 212-test reproducer changed no package fingerprints and
isolated the layout invalidation. Excluding exactly those importer-level paths
made the same tree match its original receipt. A live install then reused all
4,231 snapshots in 7.372 seconds. This diagnostic sample follows explicit tree
inspection and is not part of the paired performance series.

After repeating the entire test workload with the fix, all 4,231 installed
package fingerprints still matched the receipt despite 11,447 changed
tool-output entries. Only `server-crm`'s selected local contents differed from
the previous install. The next install took 8.167 seconds, refreshed that one
snapshot, and preserved all other 4,230 package-directory and manifest inodes
plus all 48 importer `node_modules` directories. All eleven local copies then
matched their source contents and permissions. This acceptance timing follows
the explicit metadata audit, which warms filesystem caches; it is excluded
from the paired performance medians.
The following unchanged install reused all 4,231 snapshots, confirming that
the updated receipt also supports subsequent reuse.

## Cache and disk footprint

Swiz retains verified compressed tarballs and, on macOS when directory cloning
is available, pristine unpacked registry packages. The unpacked cache is
validated before use; tarball integrity is still checked. Patches and lifecycle
scripts run on independent installed copies. Cache damage is repaired from the
verified tarball. Unsupported cloning or optional-cache storage failures fall
back to normal extraction. Other platforms retain the extraction path.

The directory clone uses the operating system's
[`clonefile`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/man/man2/clonefile.2)
through an optional, lazily loaded
[`bun:ffi`](https://bun.com/docs/runtime/ffi) call. Failure disables further
clone attempts for that installation. The cache is not required for correctness.

Sizes were captured immediately after cold installs, before tests generated
additional output. They include all 48 importer `node_modules` directories and
dedicated package and auxiliary caches, excluding source, Git metadata, and
package-manager executables. GiB means 1,048,576 KiB.

| Measurement                                  |       Swiz |       pnpm |
| -------------------------------------------- | ---------: | ---------: |
| Installed tree, allocated blocks (`du -skc`) |  5.142 GiB |  5.147 GiB |
| Cache, allocated blocks                      |  5.427 GiB |  8.815 GiB |
| Installed tree plus cache, allocated blocks  | 10.569 GiB | 13.962 GiB |
| Installed tree, apparent size (`du -A -skc`) |  4.263 GiB |  4.270 GiB |
| Cache, apparent size                         |  4.626 GiB |  7.460 GiB |
| Installed tree plus cache, apparent size     |  8.889 GiB | 11.730 GiB |

The faster reinstall trades cache space for less repeated decompression and
file creation: Swiz's earlier compressed-only cache measured 0.980 GiB of
allocated blocks. Combined traversal deduplicates hard links, but `du` does not
measure unique physical storage for shared APFS clone extents. These totals
therefore do not establish the managers' relative physical disk consumption.
Volume-wide free-space counters were retained in the raw evidence but are too
coarse and affected by other writers to resolve that question.

In Swiz's second clean paired sample, materialization took 13.963 seconds,
snapshot linking 3.547 seconds, lifecycle scripts 2.379 seconds, and receipt
recording 9.445 seconds. The first clean sample spent 35.822 seconds in
materialization and 12.131 seconds recording its receipt. Phase timings are
available from the daemon with `SWIZ_PM_PROFILE=1`.

## Reproduction and evidence

- Host: macOS 27.2.1, arm64, APFS.
- Plugg revision: `d0a4edbd8e6e0aa71a643145749a50a0bc8c18d6`.
- Archived source: 14,151 files; SHA-256
  `310f855a331f902fa368f5ef0052300289d228ed851f9403befbe6796a421a42`.
- Swiz base: `af43e4d19834217893c1986e35c44eb33ccbce76`.
- Paired-series PM source snapshot SHA-256:
  `6e47e4f43581b7ada2dbadee2e1a9afc2e5e42e84e0eab0fee4a1831c527d5ea`.
- Final PM source snapshot SHA-256:
  `b2443f3e5346f3d3ba58c9995f03aa6e5dae29a7626000ae04e446d9486c1500`.
  Changes after the paired series cover cancellation tests, optional-cache
  failure handling, and the two additional importer-cache exclusions discovered
  during full-suite acceptance. The successful clone algorithm is unchanged.
- Node 22.23.5, ABI 127; native pnpm 12.10.1; Bun 1.4.4 for the daemon and
  project scripts. The CLI and native regression tests used pinned Bun 1.3.14.
- Both managers ran through the existing `com.swiz.daemon` LaunchAgent.
  The final service PID owned port 7943, passed health checks, and matched
  the parent PID observed by the Node 22 native-module probe.
- Fresh project copies contained identical validated outputs for eleven locked
  local `file:` packages, normal Git indexes, and separate store, npm, Bun,
  native, node-gyp, and XDG caches.
- Installs used `install --frozen-lockfile`, lifecycle scripts enabled,
  `CI=true`, and a command-only `https://registry.npmjs.org/` override.
  Existing security and lifecycle policies remained enabled.
- Swiz used `swiz pm --dir PROJECT --store-dir CACHE install --frozen-lockfile`;
  native pnpm ran through `swiz pm exec` with its own `--store-dir`,
  `--state-dir`, and `--reporter=append-only`.

Every accepted install exited zero and preserved all 48 manifests, workspace
configuration, and lockfile bytes. Independent audits after the paired series
found identical 4,231 snapshots, 18,405 dependency edges, 235 workspace links,
and 408 excluded optional references, with no resolution problems. All 4,231
installed manifests and 34 patched files across 13 contexts for 11 patches
matched byte for byte. All 14,151 archived source files remained unchanged in
both copies. Native `re2` require-and-execute probes passed in both final
installations under Node 22, ABI 127.

Nested pnpm commands emitted `Cannot check whether dependencies are outdated`.
The Swiz installation has no pnpm workspace-state file; pnpm's pre-run check
depends on that metadata, as described in its
[workspace-state issue](https://github.com/pnpm/pnpm/issues/15272).
The commands continued successfully, and the independent graph and content
audits above checked the actual installation. No settings were changed to
suppress the warning.

The focused Swiz regression run passed 127 tests and 567 assertions across eight
files, including the pnpm interoperability oracle and daemon routes. Lint and
typechecking passed. Disabling partial refresh made its behavioral regression
fail; restoring the implementation made it pass again. Coverage also exercises
dependent builds, failed and cancelled refreshes, unsafe local symlinks, corrupt
cache entries, tarball integrity, independent copies, and extraction fallback.

Final Plugg acceptance passed with `test:all -- --force --concurrency=2` and
`VITEST_MAX_WORKERS=2`: 34,895 tests passed and 42 were skipped across 38
test-bearing projects. Both Turbo phases completed all 35 and 67 tasks with
zero cache hits. The command exited zero in 839.633 seconds, and every project's
counts matched the earlier successful pnpm and Swiz Node 22 runs. The unchanged
pnpm implementation was not subjected to another full-suite run for this
performance iteration. The post-test refresh and archived-source audit also
passed, as described above.

Raw commands, timestamps, output, disk rows, source identities, and comparison
JSON are retained locally under
`/private/tmp/swiz-pm-plugg-b5JF3R/performance/incremental/`. These disposable
local artifacts are not a portable benchmark distribution or a performance
guarantee.
