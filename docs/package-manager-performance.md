# Plugg install performance

Measured on 3 December 2026 using the same isolated Plugg snapshot as the
[Node 22 compatibility checks](package-manager.md#verification). Swiz now reuses
an unchanged installation and prepares packages concurrently. These measurements
show substantial improvements over the previous implementation, while pnpm
remains faster when rebuilding a deleted `node_modules` from its cache.

## Install time

Times include the CLI, daemon request, integrity checks, linking, and enabled
lifecycle scripts. Setup, deletion before clean reinstalls, and subsequent disk
measurement are excluded.

| Scenario | Swiz before | Swiz after | pnpm final comparison |
| --- | ---: | ---: | ---: |
| Empty package caches and no installed tree | 457.415 s | 177.341 s | 144.485 s |
| Unchanged installed tree and warm caches | 142.652 s | 12.914 s | 12.487 s |
| Deleted installed tree, caches retained | 118.359 s | 95.083 s | 35.777 s |

Final unchanged-install values are medians of three alternating samples:

| Manager | Samples | Range |
| --- | --- | --- |
| Swiz | 12.914, 18.260, 11.468 s | 11.468–18.260 s |
| pnpm | 13.585, 12.487, 11.404 s | 11.404–13.585 s |

Swiz was 2.58 times faster cold, 11.05 times faster unchanged, and 1.24 times
faster on a clean cached reinstall than its previous implementation. The final
warm medians are similar; these small sample sets do not establish a general
winner. A further Swiz install after the clean reinstall reused all 4,231
snapshots in 16.271 seconds.

The unchanged-tree condition matters. After the full test workload, an additional
install took 157.371 seconds and rebuilt the tree. Comparing the two copies'
selected local-package inputs found changes in two of eleven packages:
`shared-schemas` source maps and `server-crm`'s generated `.turbo` logs (the latter
has no `files` allowlist). Reuse correctly invalidated; the following unchanged
install reused all snapshots in 14.327 seconds. The rebuilding sample spent
56.997 seconds deleting the replaced tree. Changed local inputs still cause a
whole-workspace rebuild; the warm median above does not represent that workload.

Cold and clean results are individual samples. The earlier pnpm reference run
took 164.728, 9.817, and 27.414 seconds respectively, illustrating run-to-run
variation. The final pnpm cold run retried one `expo-image` registry response
timeout. Cold means empty package and auxiliary caches, not a flushed operating
system cache or a cold registry/CDN. No unrelated heavy I/O ran during accepted
timed samples. One earlier Swiz clean sample overlapped a recursive file listing;
it was excluded and repeated before the values above were selected.

## Disk footprint

Sizes below were captured immediately after the final cold installs, before
tests generated additional output. They cover all 48 importer `node_modules`
directories and each manager's dedicated package and auxiliary caches. Source
files, Git metadata, and package-manager executables are excluded. GiB means
1,048,576 KiB.

| Measurement | Swiz | pnpm |
| --- | ---: | ---: |
| Installed tree, allocated blocks (`du -skc`) | 5.142 GiB | 5.147 GiB |
| Cache, allocated blocks | 0.980 GiB | 8.791 GiB |
| Installed tree plus cache, allocated blocks | 6.121 GiB | 13.939 GiB |
| Installed tree, apparent size (`du -A -skc`) | 4.263 GiB | 4.270 GiB |
| Cache, apparent size | 0.973 GiB | 7.437 GiB |
| Installed tree plus cache, apparent size | 5.236 GiB | 11.707 GiB |

The combined traversal deduplicates hard links, but `du` does not establish
unique physical storage for shared APFS clone extents. pnpm's macOS default
remains clone-first. Therefore the smaller Swiz cache totals **do not prove a
corresponding reduction in physical disk consumption**. See the
[pnpm 12 release notes](https://pnpm.io/blog/releases/12.0).

Volume-wide available-space counters were also recorded: the final cold samples
reported decreases of 8,000,000 KiB for Swiz and 4,000,000 KiB for pnpm. An earlier
Swiz cold sample reported 4,000,000 KiB. These coarse, shared-volume observations
are affected by other writers and APFS allocation, so they cannot resolve unique
per-project physical usage. Unchanged warm samples reported no counter change.

The installed trees are almost the same size. Swiz's cache retains verified
compressed tarballs; a clean reinstall must decompress and extract them again.
That explains part of the remaining time/storage tradeoff with pnpm's store.

## Implementation

- Prepare up to four packages concurrently and write up to eight files per
  package. Decompress each archive once and avoid redundant directory creation.
- Publish verified downloads with an atomic rename. On failure or cancellation,
  stop queued work, cancel siblings, and drain started writes before cleanup.
- Record a successful-install receipt. Reuse requires matching installation
  inputs and installed-tree metadata; workspace lifecycle scripts still run.
  Missing or changed files, links, permissions, runtime executables, local
  `file:` contents, or build policy cause a rebuild. `--force` bypasses reuse.
- Exclude only per-request `CODEX_TOOL_CALL_ID` and
  `CODEX_NETWORK_PROXY_ATTRIBUTION` from the environment fingerprint. Both remain
  forwarded unchanged, and other environment values still invalidate reuse.
- Expose phase timings with `SWIZ_PM_PROFILE=1`, emitted by the daemon.

In the final clean Swiz sample, materialization took 58.366 seconds, snapshot
links 4.939 seconds, lifecycle scripts 3.552 seconds, and receipt-tree recording
18.744 seconds. The first unchanged sample spent 9.561 seconds validating the
tree and 1.292 seconds running workspace lifecycle scripts. The receipt checks
roughly 450,000 entries without reading every installed file's contents or
following symlinks. It preserves conservative invalidation rather than treating
an unchanged lockfile alone as proof of an intact installation.

## Reproduction and evidence

- Host: macOS 27.2.1, arm64, APFS.
- Plugg revision: `d0a4edbd8e6e0aa71a643145749a50a0bc8c18d6`.
- Archived source: 14,151 files; SHA-256
  `310f855a331f902fa368f5ef0052300289d228ed851f9403befbe6796a421a42`.
- Swiz baseline: `b67a5de31c2ce7f7555865d8dfe5ee9a0f4ab694`.
- Final PM source snapshot SHA-256:
  `61f9b0c4a153fefaf4b419127f7c6d8b6d15a3ab7fc9c0a8e60e34309ad68c3d`.
- Node 22.23.5, ABI 127; native pnpm 12.10.1; Bun 1.4.4 for daemon and
  project scripts. The Swiz CLI and native regression tests used pinned Bun 1.3.14.
- Both managers ran through the existing `com.swiz.daemon` LaunchAgent. The
  final service PID owned port 7943, passed health/metrics checks, and matched
  the parent PID observed by a child process.
- Each phase used fresh project copies, identical validated output for the
  eleven locked local `file:` packages, a normal Git index, and separate store,
  npm, Bun, native, node-gyp, and XDG caches. Managers ran sequentially.
- Installs used `install --frozen-lockfile`, lifecycle scripts enabled,
  `CI=true`, and a command-only `https://registry.npmjs.org/` override.
  Existing security and lifecycle policies remained enabled.
- Swiz was invoked with `swiz pm --dir PROJECT --store-dir CACHE install
  --frozen-lockfile`; pnpm was invoked through `swiz pm exec` with its own
  `--store-dir`, `--state-dir`, and `--reporter=append-only`.

Every accepted install exited zero and preserved all 48 manifests, workspace
configuration, and lockfile bytes. Independent final audits found identical
4,231 snapshots, 18,405 dependency edges, 235 workspace links, and 408 excluded
optional references, with no resolution problems. All 4,231 installed manifest
files and 34 patched files across 13 contexts for 11 patches matched byte for
byte. All 14,151 archived source files remained unchanged in both copies. Both
native `re2` installations passed a Node 22 require-and-execute check.

The focused Swiz regression run passed 114 tests and 520 assertions across eight
files, including the pnpm interoperability oracle and daemon routes. Lint and
typechecking passed. Disabling concurrency or reuse made their behavioral
regressions fail; restoring the implementation made them pass again.

Full Plugg acceptance of this final implementation passed with
`test:all -- --force --concurrency=2` and `VITEST_MAX_WORKERS=2`: 34,895 tests
passed and 42 were skipped across 38 test-bearing projects, with no failures or
reruns. Both Turbo phases completed all 35 and 67 tasks with zero cache hits.
The command exited zero in 1,020.759 seconds. Every project's counts matched
the earlier successful pnpm and Swiz Node 22 runs; the unchanged pnpm
implementation was not subjected to another full-suite run for this benchmark.

Raw commands, timestamps, output, disk rows, source identities, and comparison
JSON are retained locally under
`/private/tmp/swiz-pm-plugg-b5JF3R/performance/`. These disposable local artifacts
are not a portable benchmark distribution or a performance guarantee.
