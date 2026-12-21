# ViceKit v0.2.0

Feature release adding the viBay marketplace stack on top of the eight-kit runtime.

## Changes in v0.2.0

- **MapKit** (`kits/map/index.js`, `MapKit.*`): seeded landmarks, custom points, order blips with expiry and menu entries, destination/route math, E-key interaction menu (open/select/confirm/close) and the five hotpatch surfaces (`config_hot`, `function_hook`, `memory_bytes`, `vtable`, `api_intercept`).
- **GameKit** (`kits/game/index.js`, `GameKit.*`): BuckMe/Cash accounts, in-game clock and day rollover, vehicle registration fee 2-5% (default 3%) with automatic keys, wanted/crime memory, airport weapon exemption with an owned aircraft, owned-aircraft no-wanted entry, weapon/armor inventory, subtitle history, Accept(SPACE)/Decline(R) choice prompts and property ledger.
- **NPCKit handover appointments**: deterministic appearance probability (80% vehicles by default, 100% weapons), BuckMe/Cash due amounts, weapon dialogue subtitle, Accept/Decline decision, clean-record gate at the military base, completion/cancel and one-game-day (86,400 s) expiry.
- **VehicleKit delivery conditions**: listings require >= 90% health; normal vehicles (>= 90%) carry no cosmetic damage; 1% bait roll shows 96% clean on viBay but delivers at 20% health / 80% damage with cosmetic damage; lock state helpers.
- **PhoneKit**: generic third-party app registration (`phone.registerApp` / `phone.unregisterApp`).
- **viBay mod** (`mods/vibay/`): packages 12 merchants / 331 products with PhoneKit, MapKit, NPCKit, GameKit and VehicleKit; `npm run pack:vibay` builds `dist/vibay.vckpkg`; integration tests cover purchase -> pickup -> handover -> ownership.
- **Docs/tests**: 209 public APIs, 901 usage-matrix items (745 automated, 97 manual, 59 uncovered); live engine/GPU/anti-cheat behaviour remains manual/uncovered. Coverage is item-count based and is **not 100% coverage**; see the residual risk sections for what was not verified.

# ViceKit v0.1.1

Patch release on top of the first public v0.1.0 release: a modular mod loader,
embedded Luau sandbox, runtime dynamic-analysis toolkit and in-memory hotpatch
orchestrator for GTA VI compatibility layers (Vodaka and Larp-City).

## Changes in v0.1.1

- `tools/release/verify-release.js --remote` now sets `process.exitCode` instead
  of calling `process.exit()` while GitHub `fetch` sockets are still closing,
  avoiding a Windows libuv assertion after a successful remote verification.
- Re-verified the published v0.1.0 assets (checksums, package validation, source
  archive hygiene, GitHub Release asset digests) and republished this patch
  release with the full asset set below.

## Highlights / Changes (v0.1.0 baseline)

- **Native Luau 0.751 sandbox** (`core/vm/`, `core/sandbox/`): one isolated
  native host process per mod VM, official vendored Luau 0.751, allocator
  ceiling, deterministic instruction budgets, removed OS/file/debug/require
  globals, captured bounded `print` and a JSON-only host bridge.
- **`.vck` / `.vckpkg` mod loader** (`core/loader/`, `sdk/luau/`): manifest
  validation, UTF-8 Luau scripts, bounded resources, deterministic ZIP packing,
  SHA-256 hashes and rejection of path traversal, symlinks, native binaries,
  zip bombs, unlisted files and oversized packages.
- **Six simulated kits** (130 public API methods): `PhoneKit`, `CameraKit`,
  `VehicleKit`, `TextureKit`, `CharacterKit`, `NPCKit`. Deterministic
  in-memory simulation; no real device, GPU, audio or engine APIs.
- **Permissions, write windows and command bus**: manifest/caller permission
  intersection, session-scoped grants, fail-closed CommandBus, idempotency,
  `read_version` checks, single globally serialised write window, leases and
  heartbeats, deadlock detection with victim selection, append-only audit and
  event stream with monotonic cursor.
- **Dynamic analysis** (`core/analysis/`): bounded probes, trace samples with
  cursors/versions, statistics (`summarize`, `percentile`, `compareMetrics`,
  `diffValues`), hotpath summaries, gzip-compressed hash-verified artifacts and
  an 8 MiB default DiskGuard budget with rotation/retention and explicit denial
  of full memory dumps.
- **In-memory hotpatch orchestration** (`core/hotpatch/`): evidence-gated and
  matrix-linked descriptors; `config_hot`, `function_hook`, `memory_bytes`,
  `vtable`, `api_intercept` and trusted-installer `script_inject`; preconditions;
  verification plans; minimal snapshots; idempotent apply; automatic rollback
  on apply/verification failure; manual rollback/hot-unload; crash recovery;
  terminal no-replay ledgers.
- **Multi-AI orchestration** (`core/orchestrator/`, `agents/`): planner,
  observer, analyzer, builder, verifier and reviewer role definitions; task
  DAG/readiness/version-drift checks; artifact consumption; checkpoints;
  SA-1→SA-2→SA-3→SA-4 workflow; `orchestrate demo`, `analyze demo`,
  `hotpatch demo`.
- **Read-only launcher adapters** (`core/launcher-adapter/`): Vodaka and
  Larp-City discovery from processes/config/logs, `InstallDirGuard` write/copy
  protection, launcher smoke, and opt-in TCP JSON-lines `LiveBridge` with
  optional handshake token. No injection, no game copy, no install writes.
- **Tooling and docs**: `vicekit` CLI (doctor, discover, smoke, pack, inspect,
  verify-package, run, analyze/hotpatch/orchestrate demos, matrix, api dump,
  disk, test report, coverage, version), JSON schemas, proto3 wire contracts,
  per-kit usage matrices, documentation consistency/security checker, release
  asset builder/verifier/publisher.
- **Tests**: unit, sandbox, integration, concurrency, hotpatch, launcher
  adapter, protocol/schema, data-driven usage-matrix and documentation/security
  suites.

## Compatibility

- Expected game version: **GTA VI 1.0.2.1** (checked by launcher discovery
  against logs/metadata; version drift beyond this is not dynamically tested).
- **Vodaka 0.7.7 semantics / `vodaka-series-s` profile** in the deterministic
  harness. On the machine used for this release, read-only discovery reports
  `LAUNCHER_RUNNING`, the game process is not running and no authorized
  `VICEKIT_BRIDGE_ENDPOINT` is configured, so live attach is
  **SKIPPED/BLOCKED (not verified)**.
- **Larp-City harness profile (`larp-series-s`)**: same kernel with Larp-City
  profile labels; phone flow works and PiP/split-screen are explicitly rejected
  with `VK_E_PHONE_UNSUPPORTED`. The Larp-City installation is **not present**
  on this machine; real-instance tests are skipped and live attach is
  **SKIPPED** (no game copy is made).
- Supported host environment: Windows 11, Node.js >= 22 (tested on Node 24),
  MSVC Build Tools for the native Luau host. The native host binary is
  gitignored and built locally.

## Assets

`npm run release:assets` produces the following files in `dist/` (uploaded to
the GitHub Release `v0.1.1`):

- `vicekit-v0.1.1.zip` — source distribution (no native binaries, no build
  outputs, no `.git`, no `dist`).
- `example-mod.vckpkg` — validated read-only example mod package.
- `coverage-report.md` — generated usage-matrix coverage report (explicitly not
  100% coverage).
- `test-report.md` — real TAP test run report copied from `docs/test-report.md`.
- `RELEASE_NOTES.md` — this file.
- `SHA256SUMS` — SHA-256 checksums for every other asset.

## Verification

- **Harness / automated suite:** real counts, failures and explicit skipped
  reasons are recorded in `docs/test-report.md` (release copy `test-report.md`)
  from an actual `node --test --test-concurrency=1 "tests/**/*.test.js"` / `test report` run.
  It exercises the real native Luau VM, simulated kits, CommandBus/write
  windows, hotpatch lifecycle, concurrency, launcher adapters and package
  security. No fabricated counts are included in these notes.
- **Usage matrices:** validated with `node tools/usage-matrix/validate.js`:
  675 enumerated items (548 automated, 74 manual, 53 uncovered), P0=186,
  P1=357, P2=132; 130/130 public APIs mapped. Matrix counts are item-count
  coverage, **not 100% coverage**; see `coverage-report.md` and
  `docs/usage-matrix/*.md` for boundaries, manual steps and residual risks.
- **Live tests:** Vodaka live attach is **SKIPPED/BLOCKED** (game not running,
  no authorized bridge endpoint); Larp-City real instance is **SKIPPED** (not
  installed). `smoke --launcher vodaka` and `smoke --launcher larp-city` both
  report `overall: PARTIAL` with `live.attach: SKIPPED`; harness compatibility
  smokes pass. Live-game behaviour is not claimed as PASS.
- **Docs/security check:** `node tools/docs/check.js` validates required docs,
  forbidden content patterns and matrix/coverage consistency.

## Known Uncovered Items

Explicitly manual or uncovered in the usage matrices and not validated on a
real game in this release:

- Live in-game hotpatch application, verification and rollback against a real
  Vodaka/Larp-City session.
- Real GPU/rendering behaviour: HDR, color space, DPI/scaling, fonts, emoji,
  RTL shaping, vsync/tearing, exotic resolutions (8K/ultrawide), GPU device
  loss.
- Real controllers, touch/gamepad hardware, real OS IME/clipboard, stylus,
  accessibility sync, hardware power button.
- Real audio mixer/routing.
- Real engine physics, animation, ragdoll, pathfinding/navmesh, crowd
  streaming, vehicle dynamics.
- Real texture decode/upload/GPU memory and streaming.
- Larp-City real instance (not installed on the build machine).
- Game/compatibility-layer version drift beyond 1.0.2.1 / Vodaka 0.7.7.
- Anti-cheat interactions, production OOM, host disk failures, live
  network/TLS, cross-process hotpatch ledger.

## Residual Risks

- ViceKit's parent process, kits, OS/Node runtime and MSVC-built native host
  are trusted; the sandbox protects against untrusted `.vck` logic, not a
  compromised local machine.
- The Luau host and vendored Luau 0.751/nlohmann json 3.11.3 are C++ code;
  memory-safety issues could crash or affect a host process. Inputs are JSON
  bounded, but no formal proof exists.
- Package/release integrity is hash-based (SHA-256, `SHA256SUMS`), not
  public-key signed.
- The opt-in live bridge is an unencrypted TCP JSON-lines client authorized by
  the operator; endpoint exposure/access control is an operator decision.
- Simulated kit behaviour may diverge from real game engine/launcher behaviour
  and future updates/anti-cheat. Manual/uncovered matrix items remain
  unverified; coverage is bounded and not 100%.

## Install / Verify

```powershell
git clone git@github.com:lamioIsNew/ViceKit.git
cd ViceKit
node --version

# 1. Build the vendored Luau 0.751 native host (MSVC Build Tools + pwsh)
npm run build:native
node tools/vicekit-cli/bin/vicekit.js doctor

# 2. Verify downloaded/checked-out release assets against SHA256SUMS
#    On PowerShell:
Get-FileHash -Algorithm SHA256 -Path dist\*
#    Compare each hash with dist\SHA256SUMS, or on Unix-like shells:
#    sha256sum -c SHA256SUMS
npm run release:verify

# 3. Run the example mod in the harness
node tools/vicekit-cli/bin/vicekit.js pack mods/example-mod -o dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js verify-package dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js run dist/example-mod.vckpkg --ticks 3

# 4. Validate matrices and docs
node tools/usage-matrix/validate.js
node tools/docs/check.js
```

License: Apache-2.0 (see `LICENSE`). Third-party: official Luau 0.751
(`third_party/luau/LICENSE.txt`, `third_party/luau/lua_LICENSE.txt`) and
nlohmann json 3.11.3, MIT (notice in `third_party/json/json.hpp`).
