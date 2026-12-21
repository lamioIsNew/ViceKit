# ViceKit

ViceKit is a modular mod loader, embedded Luau sandbox, runtime dynamic-analysis
toolkit and in-memory hotpatch orchestrator for GTA VI compatibility layers
(Vodaka and Larp-City). It is designed for deterministic, auditable, permissioned
experimentation on a compatibility-layer harness, with an explicit opt-in path
for an authorized live bridge.

ViceKit does **not** modify or copy game files, does **not** load native mod
executables/DLLs, and never injects into a game or launcher process. Mods are
UTF-8 Luau source in a signed-by-hash `.vckpkg` package and run inside an
isolated native Luau 0.751 host process with a strict permission and write
window model.

## Features

- **Mod loader and package format** — UTF-8 `.vck` Luau scripts, `manifest.json`,
  `.vckpkg` ZIP packages with path-traversal, symlink, native-binary, zip-bomb,
  unlisted-file and SHA-256 validation.
- **Sandboxed Luau VM** — one native host process per mod VM, official vendored
  Luau 0.751, allocator ceiling, deterministic instruction budget, removed
  `os`/`io`/`debug`/`require` capabilities, captured `print`, JSON-only host
  bridge.
- **Eight simulated kits** — `PhoneKit`, `CameraKit`, `VehicleKit`, `TextureKit`,
  `CharacterKit`, `NPCKit`, `MapKit` and `GameKit` (209 public API methods). They are deterministic
  in-memory simulations and never touch real device, GPU, audio or engine APIs.
- **Permission and write-window model** — manifest permissions intersected with
  caller grants, session-scoped grants, a single globally serialised write
  window, leases and heartbeats, idempotent commands, read-version checks and an
  append-only audit log.
- **Dynamic analysis** — bounded probes, trace samples with event cursors and
  resource versions, statistics (summary, percentile, metric comparison,
  structural diff), compressed artifacts with SHA-256 integrity checks and an
  8 MiB default disk budget.
- **In-memory hotpatch orchestration** — evidence-gated, matrix-linked patch
  descriptors; `config_hot`, `function_hook`, `memory_bytes`, `vtable`,
  `api_intercept` and `script_inject`; minimal snapshots, idempotent apply,
  automatic rollback on failure or verification failure, hot-unload and
  no-replay ledgers.
- **Multi-AI orchestration** — one game instance, one Runtime Agent, many
  workers; dependency-ordered tasks, shared read locks, exclusive write locks,
  deadlock detection with victim selection, checkpoints, artifact consumption
  and cascading failure handling.
- **Read-only launcher adapters** — process/config/log discovery for Vodaka and
  Larp-City with an `InstallDirGuard` that denies writes/copies into install,
  game, data and cache directories, and an opt-in TCP JSON-lines `LiveBridge`.
- **Usage matrices** — machine-readable and human-readable matrices for every
  kit with explicit automated, manual and uncovered items, plus a data-driven
  matrix runner and traceability to every public API method.

## Architecture at a glance

```text
.vckpkg (manifest + UTF-8 .vck + resources)
        │
        ▼
ModLoader ──► native Luau host process (official Luau 0.751, sandbox)
        │            │  JSON host calls
        │            ▼
        └──► RuntimeAgent ──► CommandBus ──► RuntimeKernel (simulated kits)
                   │               │
                   │               ├─ permissions, read_version, idempotency,
                   │               │  write-window validation, audit, events
                   │               ▼
                   │          Orchestrator ── tasks/DAG, leases, write windows,
                   │               │          locks, deadlock, checkpoints
                   │               ▼
                   │          HotpatchManager ── descriptors, snapshots,
                   │               │               verification, rollback
                   │               ▼
                   │          ProbeRegistry + ArtifactStore + SnapshotStore
                   │               │
                   └───────────────┴──► DiskGuard (bounded, compressed output)

Launcher adapters (read-only) ──► discovery + InstallDirGuard
                                └─► LiveBridge (opt-in TCP JSON-lines to an
                                    authorized VICEKIT_BRIDGE_ENDPOINT)
```

## Repository layout

| Path | Purpose |
| --- | --- |
| `core/vm/` | Native Luau host source/build script and `LuauProcessVm` |
| `core/sandbox/` | SDK prelude loader (`sdk/luau/*.luau`) |
| `core/loader/` | `.vckpkg` package validation, ZIP handling and `ModLoader` |
| `core/runtime/` | `RuntimeKernel`, `RuntimeAgent`, `GameRuntime` |
| `core/command-bus/` | Fail-closed command dispatch, idempotency, audit, events |
| `core/orchestrator/` | Task DAG, leases, write windows, locks, deadlock, checkpoints |
| `core/hotpatch/` | Patch lifecycle manager and minimal snapshot store |
| `core/analysis/` | Probe registry, artifact store and statistics |
| `core/disk-guard/` | Bounded 8 MiB default disk budget and rotation |
| `core/launcher-adapter/` | Read-only Vodaka/Larp-City discovery, guard, smoke, `LiveBridge` |
| `core/protocol/` | JSON-lines codec and wire-contract validators |
| `core/session/` | Event bus and append-only audit log |
| `core/usage-matrix/` | Matrix registry and validation helpers |
| `kits/` | Eight simulated game kits (phone, camera, vehicle, texture, character, npc, map, game) |
| `mods/example-mod/` | Read-only example mod packaged into `.vckpkg` |
| `mods/vibay/` | viBay marketplace mod: 12 merchants / 331 products, MapKit pickup + E menu, NPCKit handover, GameKit rules |
| `examples/` | Sample `.vck` scripts and closed-loop scenario demos |
| `sdk/luau/` | Luau SDK bindings (`ViceKit`, `PhoneKit`, ...) |
| `sdk/schema/` | JSON schemas for mod, patch, task, artifact, permissions, matrix |
| `protocols/` | Language-neutral proto3 wire contracts |
| `agents/` | Planner, observer, analyzer, builder, verifier, reviewer role definitions |
| `tools/` | `vicekit` CLI, release scripts, docs check, coverage, API dump |
| `tests/` | Unit, sandbox, integration, concurrency, hotpatch, launcher and matrix tests |
| `docs/` | User docs, deep dives and per-kit usage matrices |
| `third_party/` | Vendored official Luau 0.751 and nlohmann json 3.11.3 |

## Quick start

Requirements: Node.js >= 22 (tested on Node 24), Git, and on Windows MSVC Build
Tools with the C++ workload and `pwsh` for building the native Luau host.

```powershell
git clone git@github.com:lamioIsNew/ViceKit.git
cd ViceKit
node --version

# Build the vendored Luau 0.751 native host (output is gitignored)
npm run build:native

# Environment / native host / adapters / disk guard check
node tools/vicekit-cli/bin/vicekit.js doctor

# Pack and run the example mod in the harness
node tools/vicekit-cli/bin/vicekit.js pack mods/example-mod -o dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js inspect dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js verify-package dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js run dist/example-mod.vckpkg --ticks 3

# Pack and load the viBay marketplace mod (12 merchants / 331 products)
npm run pack:vibay
node tools/vicekit-cli/bin/vicekit.js inspect dist/vibay.vckpkg
node tools/vicekit-cli/bin/vicekit.js run dist/vibay.vckpkg --ticks 2

# Usage matrix validation and docs consistency
node tools/usage-matrix/validate.js
node tools/usage-matrix/coverage.js
node tools/docs/check.js

# Tests (or write docs/test-report.md from a real TAP run)
node --test --test-concurrency=1 "tests/**/*.test.js"
node tools/coverage/run-coverage.js report
```

The native host binary `core/vm/native/bin/vicekit-luau-host.exe` is **not
committed**; it is built locally with `npm run build:native` (the build script
finds MSVC Build Tools via standard install paths/`vswhere` and compiles the
vendored Luau sources plus `core/vm/native/vicekit_luau_host.cpp`).

## Current verification status

- **Harness suite:** deterministic tests exercise the real native Luau VM, the
  simulated kits, CommandBus, write windows, hotpatch lifecycle, concurrency,
  launcher adapters and package security. Real run counts are recorded in
  `docs/test-report.md` (generated by a real TAP run, never fabricated here).
- **Coverage:** item-count matrices, **not** line coverage and **not 100%**
  coverage. Current `node tools/usage-matrix/validate.js` output is 901
  enumerated items (745 automated, 97 manual, 59 uncovered), P0=199, P1=551,
  P2=151, with 209/209 public APIs mapped. See `coverage-report.md` and
  `docs/usage-matrix/*.md` for explicit boundaries and residual risks.
- **Live Vodaka:** read-only discovery on the development machine shows
  `LAUNCHER_RUNNING` (Vodaka 0.7.7, game process not running, no authorized
  bridge endpoint). `live.attach` is reported **SKIPPED**, so `smoke --launcher
  vodaka` returns `overall: PARTIAL`.
- **Live Larp-City:** not installed on this machine (`NOT_INSTALLED`); real
  instance tests are explicitly skipped and `smoke --launcher larp-city` is
  `PARTIAL` with `live.attach` **SKIPPED**. The Larp-City harness-profile
  compatibility smoke passes (including expected rejection of PiP and
  split-screen).
- **Live-game-only behaviour** (real in-game hotpatch, GPU/HDR/DPI rendering,
  controllers, IME, audio, engine physics/animation/crowd streaming, real
  texture upload, version drift) is manual or uncovered and never reported as
  automated PASS.

## Documentation

- [docs/docs.md](docs/docs.md) — complete user guide and tutorial
- [docs/scripting.md](docs/scripting.md) — Luau SDK, sandbox and `.vck` scripting
- [docs/security.md](docs/security.md) — threat model, sandbox, permissions and residual risks
- [docs/hotpatch.md](docs/hotpatch.md) — patch lifecycle, descriptor format and rollback
- [docs/dynamic-analysis.md](docs/dynamic-analysis.md) — probes, traces, artifacts and statistics
- [docs/multi-ai-orchestration.md](docs/multi-ai-orchestration.md) — roles, tasks, leases, write windows and the SA-1→SA-4 workflow
- `docs/architecture.md`, `docs/module-api.md`, `docs/function.md` — architecture, module API and per-function reference
- `docs/usage-matrix/AUTOMATION.md` and `docs/usage-matrix/<kit>.md` — matrix automation contract and kit matrices
- `docs/test-report.md` and `coverage-report.md` — real test run and matrix coverage report

## Security summary

- Only validated `.vck` packages run in the sandbox; native executables/DLLs
  and script file/process/network APIs are rejected by package validation and
  by the native host.
- No game or launcher install directory is ever written to or copied from;
  `InstallDirGuard` fails closed with `VK_E_INSTALL_GUARD`/`VK_E_COPY_DENIED`.
- Live bridge use is explicit opt-in (`VICEKIT_BRIDGE_ENDPOINT`, optional
  `VICEKIT_BRIDGE_TOKEN` in the handshake only); it is a TCP JSON-lines client
  and never injects code.
- Permissions are least-privilege and intersected with caller grants; writes
  require an active write window bound to the task/AI and target kit even when
  the permission is present. Every command, patch transition, lease and
  rollback is audited.
- Disk output is capped by an 8 MiB default budget with category limits,
  compression, rotation and explicit refusal of full memory dumps.
- Secrets, proxy endpoints, tokens and local machine paths must never be
  committed. Report vulnerabilities responsibly rather than opening a public
  exploit issue.

## Release

Current version: **v0.2.0** (GitHub remote
`git@github.com:lamioIsNew/ViceKit.git`, default branch `main`). Every delivery
requires a GitHub Release with all assets built by `npm run release:assets`,
verified with `npm run release:verify`, published with
`node tools/release/publish.js`, and checked remotely with
`node tools/release/verify-release.js --remote`. See `RELEASE_NOTES.md` and
[docs/docs.md](docs/docs.md) for the release workflow. Do not force-push `main`
or rewrite release tags.

## License

Apache-2.0. See [LICENSE](LICENSE). Third-party components: official Luau 0.751
(see `third_party/luau/LICENSE.txt` and `third_party/luau/lua_LICENSE.txt`) and
nlohmann json 3.11.3, MIT (notice in `third_party/json/json.hpp`).
