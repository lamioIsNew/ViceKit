# ViceKit User Guide and Tutorial

This guide covers installation, network/proxy setup, running against Vodaka and
Larp-City, writing and packing `.vck` mods, permissions, dynamic analysis,
hotpatch orchestration, the write window, disk budgets, the CLI reference,
testing, release workflow, troubleshooting and security. It is written against
the actual implementation in this repository; where a behaviour is harness-only
or requires a live game, it is marked explicitly.

## 1. What ViceKit is (and is not)

ViceKit is a modular mod loader, embedded Luau sandbox, runtime dynamic-analysis
toolkit and in-memory hotpatch orchestrator for GTA VI compatibility layers
(Vodaka and Larp-City).

What it is:

- A loader for `.vckpkg` packages containing UTF-8 Luau (`.vck`) scripts and
  bounded resources, with a manifest, hashes and strict validation.
- An embedded Luau 0.751 sandbox: each mod runs in its own native host process
  (`core/vm/native/bin/vicekit-luau-host.exe`) with a memory ceiling, an
  instruction budget and no file/process/network APIs.
- Eight deterministic simulated kits exposed to scripts as `PhoneKit`,
  `CameraKit`, `VehicleKit`, `TextureKit`, `CharacterKit`, `NPCKit`, `MapKit` and
  `GameKit` (spelling of `CharacterKit` is exact). They model state machines, render
  metrics, input, vehicle/camera/texture/character/NPC behaviour in memory.
  They are **not** real device, GPU, audio, engine or game APIs.
- Runtime dynamic analysis: read-only probes, bounded trace samples with event
  cursors and resource versions, statistics and compressed artifacts.
- In-memory hotpatch orchestration: evidence-gated, matrix-linked descriptors;
  minimal snapshots; idempotent apply; verification; automatic and manual
  rollback; hot-unload; no cross-session replay.
- Multi-AI orchestration: one game instance, one Runtime Agent, many workers;
  dependency-ordered tasks, shared read locks, a single globally serialised
  write window, leases/heartbeats, deadlock detection and checkpoints.

What it is not:

- It is **not** a mod that modifies, patches or copies game files. No file in a
  launcher/game install directory is written, replaced, injected or copied.
- It does **not** load native mod executables or DLLs. Packages reject native
  binaries by extension and by magic bytes; only `.vck` scripts and bounded
  resources/bytecode/companion manifests are allowed.
- It does **not** inject code into a process. Live attach is an explicit opt-in
  TCP JSON-lines client to an authorized bridge endpoint exposed by a real
  session; if that endpoint is absent, live attach is SKIPPED/BLOCKED.
- It does **not** claim 100% coverage or live-game PASS without a live run.

Two operating modes:

| Mode | Meaning | Typical command |
| --- | --- | --- |
| **Harness** | Deterministic in-process `GameRuntime` with simulated kits; `Vodaka` (`vodaka-series-s`) or `Larp-City` (`larp-series-s`) profile labels; temporary disk data outside the repo | `run`, `analyze demo`, `hotpatch demo`, `orchestrate demo`, tests |
| **Live** | Read-only launcher discovery plus optional TCP JSON-lines attach to an authorized `VICEKIT_BRIDGE_ENDPOINT` when the game process is running | `discover`, `smoke --launcher ...` |

## 2. Requirements and installation

Requirements:

- Node.js >= 22 (tested on Node 24; `node --version`).
- Git.
- On Windows, MSVC Build Tools with the C++ x64 toolchain and `pwsh`
  (PowerShell 7) for `npm run build:native`. The build script locates
  `vcvars64.bat` through standard Visual Studio paths or `vswhere`.

Steps:

```powershell
git clone git@github.com:lamioIsNew/ViceKit.git
cd ViceKit
node --version

# Build the vendored official Luau 0.751 native host (MSVC)
npm run build:native

# Verify environment, native host, matrices, kits, adapters and disk guard
node tools/vicekit-cli/bin/vicekit.js doctor
```

`npm run build:native` compiles `third_party/luau` (VM, Ast, Bytecode,
Compiler, Common) plus `core/vm/native/vicekit_luau_host.cpp` and writes
`core/vm/native/bin/vicekit-luau-host.exe`. That binary is **gitignored** and
not committed or included in source release assets; every checkout builds it
locally. `doctor` reports `checks.native_luau_host.present` and its SHA-256 and
exits non-zero if the host binary is missing.

## 3. Network and proxy configuration (developer machine only)

ViceKit itself has no proxy code. Runtime code, tests and mod scripts never read
`HTTPS_PROXY` or `HTTP_PROXY`; live bridge connections go directly to the
configured `VICEKIT_BRIDGE_ENDPOINT` over TCP.

If your own development shell needs a proxy for `npm install`, `git`/SSH or
GitHub API calls, configure the standard environment variables **only in your
local shell**:

```powershell
$env:HTTPS_PROXY = "http://<your-proxy-host>:<port>"
$env:HTTP_PROXY  = "http://<your-proxy-host>:<port>"
# optional, per-process; remove when not needed
Remove-Item Env:HTTPS_PROXY, Env:HTTP_PROXY
```

- On POSIX shells use `export HTTPS_PROXY=...` / `HTTP_PROXY=...` in your shell
  profile or session only.
- SSH remotes such as `git@github.com:lamioIsNew/ViceKit.git` may need a
  local-only `~/.ssh/config` (`ProxyCommand`/`Host github.com` settings). Keep
  it on your machine; never commit it.
- **Never** write an actual proxy IP/port, credentials, tokens or local machine
  paths into repository files, configs, docs or commits.
- In an environment without a proxy, tools use direct connections. If the
  network is unavailable, commands must fail with concrete network errors
  (for example DNS `ENOTFOUND`/`EAI_AGAIN`, `ECONNREFUSED`, TLS/certificate
  errors, or HTTP 4xx/5xx from the GitHub API). ViceKit does not silently mask
  those errors; `verify-release.js --remote` reports network errors in
  `remote.errors`.

## 4. Running against Vodaka

Discovery is read-only and queries processes (via PowerShell `Win32_Process` on
Windows), launcher config and bounded log tails. It never launches, injects,
copies or writes.

```powershell
node tools/vicekit-cli/bin/vicekit.js discover
node tools/vicekit-cli/bin/vicekit.js smoke --launcher vodaka
```

On the machine used to prepare these docs, `discover` reports for Vodaka:

- `state: "LAUNCHER_RUNNING"`, `available: true`, launcher PID present,
  `gamePid: null`, `compatLayer.version` `0.7.7`,
  `compatLayer.type` "Vodaka/larp HLE (Wine-like Xbox Series compatibility
  layer)".
- `attachable: false` with reason "no authorized bridge endpoint; ViceKit does
  not inject native mods or modify install directories" because no game process
  is running and `VICEKIT_BRIDGE_ENDPOINT` is not configured.
- `guard.forbiddenRoots` contains the discovered install root, game directory
  and data/cache directories; `guard.writable: false`.

`smoke --launcher vodaka` output shape:

```text
ViceKit launcher smoke: Vodaka
overall: PARTIAL (wroteToInstall: false)
discovery: available=true state=LAUNCHER_RUNNING attachable=false launcherPid=<pid> gamePid=none
attachReason: no authorized bridge endpoint; ViceKit does not inject native mods or modify install directories
compatLayer: Vodaka/larp HLE (Wine-like Xbox Series compatibility layer) build=unknown version=0.7.7
versionCheck: supported=false expected=1.0.2.1 detected=unknown
[PASS] adapter.discover: ...
[PASS] guard.install_dir_readonly: guard denied 4/4 synthetic writes; no files written
[SKIPPED] live.attach: no authorized bridge endpoint; ...
[PASS] compat.harness_smoke: harnessCheck passed
```

`overall` is `PARTIAL` because `live.attach` is **SKIPPED**. The guard step
only tests synthetic paths with `InstallDirGuard`; it never creates files.

Harness mode works without a running game or bridge:

```powershell
node tools/vicekit-cli/bin/vicekit.js run dist/example-mod.vckpkg --ticks 3
```

This loads `example-mod.vckpkg` into the sandboxed harness with the Vodaka
profile (`vodaka-series-s`), grants only `phone.read` from the manifest, calls
`on_load`, ticks three times, and prints the load result, per-tick results,
budgets and disk status. `ok` is `true` when `on_load` succeeds.

How a real live attach would work (manual/live-only until a real game is
running):

1. A real game process (`game_scarlett_master.exe`) is running and discovered
   under the launcher/game directory, so `discover` reports `GAME_RUNNING`.
2. The compatibility layer exposes an authorized bridge endpoint, and you set
   `VICEKIT_BRIDGE_ENDPOINT=tcp://<host>:<port>` (only `tcp://` is accepted)
   and optionally `VICEKIT_BRIDGE_TOKEN=<token>` in your local environment.
   With both a running game process and the endpoint, `attachable` becomes
   `true` and `smoke` attempts a handshake (`attach_session` with the optional
   bearer token inside the handshake params only; never logged).
3. The bridge protocol is TCP JSON-lines: request
   `{"id":"vk_1","op":"attach_session","params":{...}}\n`, response
   `{"id":"vk_1","ok":true,"value":...}\n` or
   `{"id":"vk_1","ok":false,"error":{"code":"VK_E_*","message":"...","details":{}}}`.
   Supported operations are `attach_session`, `read_state`, `execute_read`,
   `execute_write`, `apply_hotpatch`, `revert_hotpatch`. See
   `docs/module-api.md` and `protocols/runtime-agent.proto` / `protocols/orchestrator.proto`
   for the full contracts.
4. If the game process is not running or `VICEKIT_BRIDGE_ENDPOINT` is absent,
   `attachable` stays `false`, `live.attach` is `SKIPPED`/`BLOCKED`, and no
   live test may claim PASS. ViceKit never injects native code into the game;
   `InstallDirGuard` forbids any write into the install/game/data/cache roots
   with `VK_E_INSTALL_GUARD` (and copies with `VK_E_COPY_DENIED`).

## 5. Larp-City compatibility smoke

Larp-City is the second supported compatibility launcher. Discovery is
read-only and uses `VICEKIT_LARP_CITY_DIR` or `LARP_CITY_DIR` (or a running
process) for its root. It never copies the game.

```powershell
node tools/vicekit-cli/bin/vicekit.js smoke --launcher larp-city
```

On this machine Larp-City is **not installed**:

```text
ViceKit launcher smoke: Larp-City
overall: PARTIAL (wroteToInstall: false)
discovery: available=false state=NOT_INSTALLED attachable=false launcherPid=none gamePid=none
attachReason: Larp-City installation was not found; set VICEKIT_LARP_CITY_DIR or LARP_CITY_DIR or run the launcher
...
[PASS] adapter.discover: state=NOT_INSTALLED ...
[PASS] guard.install_dir_readonly: no install dirs; no install writes attempted
[SKIPPED] live.attach: Larp-City installation was not found; ...
[PASS] compat.harness_smoke: harnessCheck passed
```

Real-instance tests are skipped explicitly; `overall` is never faked as pass
when `live.attach` is skipped.

Harness Larp-City profile behaviour:

- `run <pkg> --launcher larp-city` (or `createHarness({ launcher: 'Larp-City',
  profile: 'larp-series-s' })`) uses profile `larp-series-s` and renderer
  `larp-compat` with the same kernel and kits.
- The phone flow (power, boot, unlock, open/close apps, render) works.
- Picture-in-picture and split screen are explicitly unsupported in that
  profile: `phone.simulate` with `pip_enter` or `split_screen` fails with
  `VK_E_PHONE_UNSUPPORTED` and a message naming the Larp-City compatibility
  profile.
- The cross-profile compatibility smoke used by `orchestrate demo` creates a
  separate harness with the Larp-City profile labels; `cross_profile_used_copy`
  is `false` — no game files are copied or touched.

## 6. Writing a `.vck` mod

A `.vck` file is UTF-8 Luau source (NUL bytes and non-UTF-8 are rejected). The
package entry must live under `scripts/` or `src/` and end in `.vck`.
Every script is prepended with the Luau SDK prelude
(`sdk/luau/vicekit.luau`, then `phonekit.luau`, `camerakit.luau`,
`vehiclekit.luau`, `texturekit.luau`, `characterkit.luau`, `npckit.luau`).
The kit globals are metatable bindings that call `ViceKit.call("<kit>.<method>", args)`.

Lifecycle:

- `on_load()` is called after the script loads.
- `on_tick(ctx)` is called once per runtime tick with `{ dtMs, tick }`; if it
  is missing, the loader reports `skipped: true` for that mod.
- Top-level script code runs during load under the load budget.

SDK globals: `ViceKit`, `PhoneKit`, `CameraKit`, `VehicleKit`, `TextureKit`,
`CharacterKit`, `NPCKit`.

`ViceKit.invoke(method, args)` versus `ViceKit.call(method, args)`:

- `ViceKit.invoke` returns two values: `true, value` on success or
  `false, errorTable` on failure (where `errorTable.code` is a `VK_E_*` code).
  Use it when you want to handle denial/failure without throwing.
- `ViceKit.call` returns `value` on success and raises a Luau error whose
  message starts with the error code (`"VK_E_PERMISSION: ..."`) on failure. The
  SDK kit bindings use `ViceKit.call`, so `PhoneKit.powerOn()` throws on denial.
- `ViceKit.array(t)` marks a table as a JSON array (needed for empty/ambiguous
  arrays); `ViceKit.log(...)` is an alias for `print`.

`print` capture: prints are captured by the native host into the call result's
`logs` array (up to 256 lines and 64 KiB per call); they are not written to the
console or disk. Traces on error are appended to the same bounded log buffer.

Forbidden globals/capabilities: `os`, `io`, `debug`, `package`, `require`,
`dofile`, `loadfile`, `load`, `loadstring`, `getfenv`, `setfenv`, `newproxy`,
`gcinfo`, `collectgarbage`, `warn`. Available standard libraries: base,
coroutine, table, string, math, utf8, bit32, buffer and vector. There is no
file, process, socket or native-handle access.

Full small example (read-only):

```lua
--!nocheck
-- scripts/main.vck (manifest requests phone.read only)
local ticks = 0

function on_load()
    local st = PhoneKit.getState()
    local apps = PhoneKit.listApps()
    print("power=" .. tostring(st.power) .. " apps=" .. tostring(#apps.apps))
    return { power = st.power, appCount = #apps.apps, sdk = ViceKit.VERSION }
end

function on_tick(ctx)
    ticks = ticks + 1
    local ok, metrics = ViceKit.invoke("phone.getRenderMetrics", {})
    if not ok then
        print("metrics unavailable: " .. tostring(metrics.code))
        return { tick = ctx.tick, error = metrics.code }
    end
    PhoneKit.renderFrame({ frameMs = 12 })
    return { tick = ctx.tick, ticks = ticks, budgetMs = metrics.renderBudgetMs }
end
```

Example with a write window (structure of a write-capable mod):

```lua
--!nocheck
-- scripts/main.vck (manifest requests phone.read and phone.write;
-- the runtime session must be bound to a RUNNING task holding an active
-- write window covering "phone").
local function boot()
    local ok, err = ViceKit.invoke("phone.powerOn", {})
    if not ok then return false, err end
    ViceKit.call("phone.finishBoot", {})
    ViceKit.call("phone.unlock", { pin = "1234" })
    ViceKit.call("phone.openApp", { appId = "messages" })
    return true, PhoneKit.getState()
end

function on_load()
    local st = PhoneKit.getState()
    if st.power ~= "off" then
        return { skipped = true, power = st.power }
    end
    return { booted = true }
end

function on_tick(ctx)
    local st = PhoneKit.getState()
    if st.power == "off" then
        local ok, res = boot()
        if not ok then
            return { tick = ctx.tick, denied = res.code }
        end
        return { tick = ctx.tick, ui = res.ui.state, app = res.ui.appId }
    end
    return { tick = ctx.tick, ui = st.ui.state }
end
```

Important: the CLI `vicekit run` harness does not create an orchestrator task,
lease or write window, so a mod that writes will fail with
`VK_E_WRITE_WINDOW` even if `--grant phone.write` is passed. To execute a write
mod you must create a RUNNING task with `allow_state_change: true`, start it,
open a write window with `request_write_window`, and load the mod with a
session bound to that task/AI (for `ModLoader`: pass `task_id` and an `ai_id`
equal to the task's `ai_id`; the active window is auto-bound when it belongs to
that session's task and AI, or bind `write_window_id` on the session directly).
See section 11 and `docs/scripting.md`.

Budgets:

- Per-mod VM memory: default 8 MiB (`memoryBytes` in `loadPackage`; valid
  range 1 MiB..64 MiB). Exceeding it yields `VK_E_VM_MEMORY`.
- Instruction (safepoint tick) budgets: load default 300000, `callMod` default
  100000, `on_tick` default 50000. Exceeding yields `VK_E_VM_BUDGET`.
- Loader aggregate budgets: max 16 mods, 100 MiB configured mod RAM, 10 MiB
  virtualization overhead (2 MiB base + 0.5 MiB per VM); errors are
  `VK_E_VM_BUDGET_RAM`/`VK_E_VM_BUDGET_OVERHEAD`.
- VM call timeout defaults: 8 s for load/call, 5 s for init; timeout yields
  `VK_E_VM_TIMEOUT` and kills the host process.

## 7. Packing a `.vckpkg`

`manifest.json` required fields (validated against
`sdk/schema/mod.schema.json` plus explicit checks):

| Field | Rules |
| --- | --- |
| `id` | `^[a-z0-9][a-z0-9._-]{2,63}$` (e.g. `com.vicekit.example-mod`) |
| `name` | `^[a-z][a-z0-9_-]{1,31}$` |
| `version` | Semver (`MAJOR.MINOR.PATCH` plus optional prerelease/build) |
| `api_version` | Must be `"1.0"` |
| `entry` | `scripts/...vck` or `src/...vck`; must be listed in `files` with kind `script` |
| `description` | 1..2000 characters |
| `author` | String 1..128 chars or object with `name` (optional `email`, `url`) |
| `kits` | Non-empty unique subset of `phone`, `camera`, `vehicle`, `texture`, `character`, `npc` |
| `permissions` | Unique subset of the permission catalog; kit-scoped permissions require that kit in `kits` |
| `files` | Non-empty array of `{ path, kind, sha256? }`; `manifest.json` itself is not listed |
| `resources` | Optional unique array of safe paths |

Allowed `files[].kind` values and extensions:

- `script` — must be `.vck`; must be UTF-8, no NUL bytes.
- `resource` — allowed resource extensions such as `.json`, `.txt`, `.md`,
  `.csv`, `.yaml`, `.yml`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.svg`, `.ttf`,
  `.otf`, `.woff`, `.woff2`, `.wav`, `.ogg`, `.mp3`, `.flac`, `.lang`,
  `.atlas`, `.frag`, `.glsl`, `.lua`, `.toml`, `.ini`.
- `bytecode` — must be `.luac`.
- `manifest` — companion JSON manifest, must be `.json`.
- `native` is intentionally absent and native executables/scripts are rejected
  both by extension and by file magic (`MZ`/PE, ELF, Mach-O/Universal).

Pack:

```powershell
node tools/vicekit-cli/bin/vicekit.js pack mods/example-mod -o dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js inspect dist/example-mod.vckpkg
node tools/vicekit-cli/bin/vicekit.js verify-package dist/example-mod.vckpkg
```

`pack` walks the mod directory (skipping `.git`, `node_modules` and `.vckpkg`
files), rejects symlinks (`VK_E_PKG_SYMLINK`), rejects native/executable files
(`VK_E_PKG_NATIVE`), computes SHA-256 for every file, updates `manifest.files`,
creates a deterministic ZIP and round-trip validates the result. If
`manifest.files` is present and non-empty, the directory must contain exactly
those files and no unlisted files (`VK_E_PKG_UNLISTED` / `VK_E_PKG_MANIFEST`);
if absent/empty, files are discovered automatically and written into the
manifest. Hashes are computed by `pack`; you may also declare `sha256` in the
manifest and mismatches fail with `VK_E_PKG_HASH` at read time.

Package safety rules enforced on read (`readPackage` / `readZip`):

- ZIP limits: max 256 entries, 4 MiB per entry, 16 MiB total uncompressed,
  8 MiB package bytes, compression ratio > 200 for entries over 1 MiB rejected
  as zip-bomb (`VK_E_PKG_SIZE`), max name length 240 (180 for manifest paths).
- Paths are relative POSIX paths: no absolute paths, drive letters, leading `/`,
  backslashes, NUL, empty/`.`/`..` segments, or trailing `/` directory entries
  (`VK_E_PKG_TRAVERSAL`/`VK_E_PKG_FORMAT`).
- Symlinks (Unix mode `0120000`) and special files are rejected
  (`VK_E_PKG_SYMLINK`/`VK_E_PKG_FORMAT`).
- Only stored/deflate entries are supported; encrypted ZIPs, multi-disk ZIPs,
  duplicates, local/central filename mismatches, bad CRCs and out-of-bounds data
  are rejected (`VK_E_PKG_FORMAT`/`VK_E_PKG_DUPLICATE`).
- Every archive entry except `manifest.json` must be listed in `files`
  (`VK_E_PKG_UNLISTED`) and every listed file must exist.
- `package_hash` is the SHA-256 of the entire `.vckpkg` ZIP bytes;
  `manifest_hash` is the SHA-256 of `manifest.json`; per-file hashes are
  SHA-256 of file bytes. `inspect` prints manifest, files, archive entries and
  these hashes; `verify-package` re-parses and validates the package.

## 8. Permissions

Catalog permissions:

- Kit permissions: `phone.read`, `phone.write`, `camera.read`, `camera.write`,
  `vehicle.read`, `vehicle.write`, `texture.read`, `texture.write`,
  `character.read`, `character.write`, `npc.read`, `npc.write`.
- Extra mod permissions: `analysis.probe`, `hotpatch.apply`,
  `hotpatch.verify`, `hotpatch.rollback`, `runtime.snapshot`, `artifact.read`,
  `artifact.write`.
- Orchestration/admin permissions used by sessions/tasks (from
  `GameRuntime.adminPermissions()`): `orchestrator.submit`,
  `orchestrator.start`, `orchestrator.control`, `orchestrator.complete`,
  `checkpoint.commit`, `write.window`, `disk.admin`.

How grants work:

- A mod manifest declares the permissions it requests. `ModLoader.loadPackage`
  computes effective permissions as the **intersection** of manifest
  permissions and caller `grantedPermissions` (an array); if the caller passes
  no grant list (`null`), all manifest permissions are granted. The wildcard
  grant `*` matches every manifest permission in that intersection.
  `requireAllGrants: true` rejects loading with `VK_E_PKG_PERMISSION` if any
  requested permission is not granted; otherwise the mod loads with the subset
  and reports `denied_permissions`.
- A session is created with `attach_session({ ai_id, role, permissions,
  task_id, write_window_id })`. Session permissions are fixed at attach time
  and re-checked on every host call / RuntimeAgent operation. Sessions can be
  read-only (for example only `phone.read`); the CLI `run --grant a,b` passes
  caller grants for the loaded mod.
- Runtime permission matching accepts an exact grant, a namespace wildcard such
  as `phone.*`, a trailing `*`, or `*`. Package manifests cannot use wildcards
  or unknown permissions (`VK_E_PKG_PERMISSION`), and a kit-scoped permission
  requires that kit to be declared in `manifest.kits`.
- **Read-only sessions** cannot write: a write method without `<kit>.write`
  fails with `VK_E_PERMISSION`. A session/task with `allow_state_change: false`
  cannot obtain a write window (`VK_E_APPROVAL_REQUIRED`).
- **Write permission alone is not enough.** A write command also requires
  `write_intent: true`, an active write window whose `window_id` belongs to the
  same task and AI and covers the target kit, and a valid task lease. Missing
  window/validator is rejected fail-closed with `VK_E_WRITE_WINDOW`.
- Task declarations attach a `permissions` array for the worker session;
  readiness, locks and write windows are checked independently of those grants.
- `run --grant phone.write` on a write mod still fails with
  `VK_E_WRITE_WINDOW` in the CLI harness because no window is opened.

Permission table per kit (default method permission is `<kit>.read` for read
methods and `<kit>.write` for write methods):

| Kit | Read permission | Write permission | Read methods | Write methods | Hook / config / memory / vtable |
| --- | --- | --- | ---: | ---: | --- |
| `phone` | `phone.read` | `phone.write` | 12 | 31 | hook `phone.renderBudget`; config `renderBudgetMs` (8); region `phone.render.config`; vtable `phone.render.dispatch` |
| `camera` | `camera.read` | `camera.write` | 4 | 15 | hook `camera.fovBias`; config `maxPitch` (80); region `camera.fov.config`; vtable `camera.update.dispatch` |
| `vehicle` | `vehicle.read` | `vehicle.write` | 5 | 11 | hook `vehicle.speedCap`; config `maxSpeedKmh` (220); region `vehicle.physics.config`; vtable `vehicle.physics.dispatch` |
| `texture` | `texture.read` | `texture.write` | 6 | 8 | hook `texture.streamChunk`; config `streamChunkBytes`; region `texture.stream.config`; vtable `texture.upload.dispatch` |
| `character` | `character.read` | `character.write` | 4 | 19 | hook `character.damageScale`; config `damageScale` (1); region `character.stats.config`; vtable `character.anim.dispatch` |
| `npc` | `npc.read` | `npc.write` | 5 | 10 | hook `npc.speedScale`; config `pathSpeed` (1); region `npc.limits.config`; vtable `npc.behavior.dispatch` |

No real device APIs are exposed: kit state reports
`capabilities.realDeviceApis: false` and `capabilities.simulatedOnly: true`.
Phone calls are simulated UI/input/render arithmetic; camera/vehicle/texture/
character/NPC calls operate on in-memory simulated state; none access real
hardware, files, network or engine memory.

## 9. Submitting a dynamic analysis task

Tasks are declared to the Orchestrator (`submit_task` / `Orchestrator.SubmitTask`).
Fields (`sdk/schema/task.schema.json`, `protocols/orchestrator.proto`):

| Field | Meaning / default |
| --- | --- |
| `task_id` | Unique id (`^[A-Za-z0-9._:-]{1,96}$`); self-dependency rejected |
| `ai_id` | Worker identity (default `unassigned`) |
| `role` | `planner`, `observer`, `analyzer`, `builder`, `verifier`, `reviewer` |
| `priority` | 1..10, lower number is higher priority (default 5) |
| `deadline` | ISO timestamp, epoch ms or null; expiry times the task out |
| `read_resources` | Resource names (e.g. `phone`, `camera:ui`) under shared read locks |
| `write_resources` | Resources this task may lock inside a write window |
| `dependencies` | Upstream task ids that must SUCCEED with a verified checkpoint |
| `permissions` | Permission grants for the worker session |
| `patch_type` | `read_only_analysis` or a writable patch type (`config_hot`, `function_hook`, `memory_bytes`, `vtable`, `api_intercept`, `script_inject`) |
| `expected_artifacts` | Artifact types required at checkpoint commit (can be empty) |
| `success_criteria` / `failure_criteria` | Declarative strings or objects |
| `rollback_strategy` | Label/description (default `none`) |
| `snapshot_scope` | Kits/regions for minimal snapshots |
| `allow_state_change` | Explicit approval gate; `false` makes the task read-only and blocks write windows |
| `disk_budget` | `{ max_artifact_bytes, max_total_bytes }` (default 512 KiB / 2 MiB) |
| `trace_id` | Optional correlation id |

A task with no dependencies becomes `READY`; otherwise it stays `BLOCKED`
until every dependency is `SUCCEEDED` with a committed verified checkpoint whose
artifacts verify and whose captured resource versions have not drifted for the
downstream task's read resources.

Typical dynamic-analysis flow on a session:

1. `submit_task` (observer, read-only, `expected_artifacts: ["trace"]` etc.),
   `start_task` (acquires a lease and read locks, binds upstream artifacts).
2. `attach_session` with the worker AI/role/permissions and `task_id`.
3. `register_probe({ session_id, kit, point, sample_limit, task_id })` requires
   `analysis.probe`; drive reads; collect `getSamples`/`series`;
   `unregister_probe`.
4. `writeArtifact({ task_id, type, data, resource_versions })` through the
   ArtifactStore.
5. `consume_artifact(task_id, artifact_id)` for every upstream input artifact
   (required before completion).
6. `commit_checkpoint(task_id, { artifact_ids, summary })`.
7. `complete_task(task_id, { verification: { passed: true, checks: {...} } })`.

CLI demos and expected output shape:

```powershell
node tools/vicekit-cli/bin/vicekit.js analyze demo
node tools/vicekit-cli/bin/vicekit.js orchestrate demo
```

`analyze demo` prints JSON with `scenario: "dynamic-analysis"`, `mode:
"harness"`, `probe`, `baseline` and `candidate` summaries (`count`, `sum`,
`avg`, `min`, `max`, `p50`, `p90`, `p95`, `p99`), `diff` (`metric:
"phone.frame_ms"`, `delta: -4`, `delta_pct: -50`, `verdict: "improved"`),
`artifacts` (a `trace` and a `diff_report` with IDs, hashes, sizes,
`storage_uri`), `hotpath.top` call counts, `disk`, `audit_entries`, and
`read_only_game_state: true`.

`orchestrate demo` runs the four-task dependency chain described below and
prints `scenario: "SA-1->SA-2->SA-3->SA-4"`, `single_game_process: true`,
`trace`, `final_states` (all `SUCCEEDED`), `patch_id`, `patch_history`
(`DISCOVERED` → ... → `SUCCEEDED` → `ROLLED_BACK`), `rollback`, the Larp-City
harness compatibility result `larp_city_compat_smoke`, `checkpoints`,
`artifact_count`, `audit_entries`, `event_cursor`, `disk`, and
`cross_profile_used_copy: false`.

SA-1→SA-4 contract (mirrors `examples/scenarios.js`):

- **SA-1 observer** — read-only, probe `phone.frame`, capture 8 frame samples,
  write `trace` and `hot_paths` artifacts, commit checkpoint and complete.
- **SA-2 analyzer** — depends on SA-1, must consume SA-1 artifacts, derives a
  baseline from the upstream trace, discovers/analyzes/proposes a `config_hot`
  patch for `phone.renderBudgetMs` 8→4 linked to matrix item
  `PHONE-HOTPATCH-001` and SA-1 evidence artifacts, writes `diff_report` and
  `patch_description`, commits and completes.
- **SA-3 builder** — depends on SA-2, must consume SA-2 artifacts, gets the
  patch approved, opens a `phone` write window, applies (twice to verify
  idempotency), verifies with metrics/checks, writes `hotpatch_evidence` and
  `performance_metrics`, commits and completes.
- **SA-4 verifier** — depends on SA-3, must consume SA-3 artifacts, reads
  patched state/frame, runs a cross-profile Larp-City harness compatibility
  smoke, writes a `diff_report` with regression/compat checks, commits and
  completes. At the end the orchestrator hot-unloads the patch in memory.

See `docs/multi-ai-orchestration.md` for the full worked example.

## 10. Generating and approving a hotpatch

Closed loop:

**Observe → Hypothesize → Probe → Collect → Baseline → Diff → Propose →
Approve → Window → Apply → Verify → Archive/Rollback**

Lifecycle states (`PATCH_STATES`): `DISCOVERED`, `ANALYZED`, `PROPOSED`,
`APPROVED`, `SNAPSHOTTED`, `APPLIED`, `VERIFYING`, `SUCCEEDED`, `ROLLED_BACK`,
`FAILED`.

Key rules:

- `discover({ task_id, target, patch_type, matrix_item_id,
  evidence_artifact_ids, patch_id? })` requires:
  - a writable `patch_type` (not `read_only_analysis`);
  - `target.kit` (plus target fields for the type);
  - a non-empty `matrix_item_id`; if the manager has a `matrixRegistry`, the
    item must exist and belong to the target kit;
  - at least one `evidence_artifact_ids` entry that exists in the artifact
    store.
  Missing evidence/matrix fails with `VK_E_PATCH_EVIDENCE`.
- `analyze(patch_id, { original, patched, preconditions, verification_plan,
  rollback_plan, description, disk_budget, idempotency_key })` requires state
  `DISCOVERED`, at least one verification plan item, an object rollback plan,
  and an array of preconditions; it stores original/patched and computes the
  descriptor SHA-256 over `{task_id, target, patch_type, original, patched,
  preconditions, verification_plan, rollback_plan, matrix_item_id,
  evidence_artifact_ids}`.
- `propose(patch_id, { proposed_by })` moves `ANALYZED` → `PROPOSED`.
- `approve_patch` (Orchestrator gateway) or `approve` moves `PROPOSED` →
  `APPROVED` and records approver/time/note. If the patch has a owning task,
  that task must be `RUNNING`. `reject_patch` / `reject` moves `PROPOSED` →
  `FAILED` with reason. Invalid state transitions throw `VK_E_PATCH_STATE`.
- Applying requires `APPROVED`, a valid write window, approval record, and
  passing preconditions (`VK_E_PATCH_PRECONDITION` on mismatch). Applying is
  idempotent for the same descriptor hash while the patch is active
  (`APPLIED`/`VERIFYING`/`SUCCEEDED`): a repeat returns `idempotent: true` and
  increments `idempotent_replays` without re-applying.
- Before applying, a minimal scoped snapshot is created (in-memory by default;
  optional compressed bounded spill only with `disk_budget.spill_snapshot:
  true` and `max_snapshot_bytes`, default 128 KiB). Snapshot size limits are
  enforced by `SnapshotStore` and `DiskGuard` (`VK_E_SNAPSHOT_DENIED`). Full
  memory dumps are denied with `VK_E_FULL_DUMP_DENIED`.
- Apply failure restores the snapshot immediately so no partial patch survives.
- `verify_hotpatch({ session_id, patch_id, passed, metrics, checks, errors })`
  requires `hotpatch.verify`, patch state `APPLIED`, and same task if scoped.
  It evaluates the verification plan:
  - `no_errors`: `errors` must be empty;
  - `custom`: `checks[name] === true`;
  - `passed`: `passed === true`;
  - `metric_lte` / `metric_gte` / `metric_lt` / `metric_gt`: numeric metric at
    `metrics[item.metric]` compared to `item.value`;
  - `state_equals`: kernel resource `item.resource` state path equals value;
  - `resource_version_gte`: resource version >= value.
  Explicit `passed: false` or non-empty `errors` also fail. On pass it moves to
  `SUCCEEDED`; on failure it **automatically rolls back** to the pre-apply
  snapshot (`ROLLED_BACK`, returns `ok: false`, `rolledBack: true`, failures).
- Manual rollback/hot-unload: `revert_hotpatch({ session_id, patch_id, reason })`
  requires `hotpatch.rollback`, or `orchestrator.rollback(patch_id)` /
  `hotpatchManager.rollback` / `hotUnload`. Rollback restores scoped resources,
  config overrides, memory bytes, vtable pointers; removes API interceptors,
  reverts a handler override that did not exist before, uninstalls script
  injection and removes tick hooks; it is idempotent if already `ROLLED_BACK`.
- Snapshot bounds: snapshots are resource-scoped (selective per patch type),
  in-memory by default, max 256 retained snapshots (a full store rejects new
  snapshots instead of evicting active ones), max 64 history entries per patch,
  max 500 patch records (only terminal records are evictable; live patches are
  never dropped); spill is capped by `min(max_snapshot_bytes,
  DiskGuard.maxSnapshotBytes)` (128 KiB default) and the `snapshots` disk
  category (1 MiB).
- No cross-session auto replay: `exportLedger()` emits descriptors only, all as
  terminal `ROLLED_BACK` with `active: false`, `replay_blocked: true`;
  `importLedger()` validates the ledger and rejects (`VK_E_CONFLICT`) any
  `patch_id` already known to the manager (never overwriting a live patch),
  otherwise imports terminal with `replayed: 0`. Crash/session recovery
  (`recoverAfterCrash` / `endSession`) rolls back active patches in reverse
  application order and never replays them.

Patch types (examples in JSON; a complete descriptor example is in
`docs/hotpatch.md`):

- `config_hot`: target `{kit, key}`, original `{value}`, patched `{value}`.
  Example: `phone` / `renderBudgetMs` 8 → 4 (matrix `PHONE-HOTPATCH-001`).
- `function_hook`: target `{kit, method, hook}` (or `patched.hook`), original
  `{}`, patched `{hook, params}`. Registered hooks:
  `phone.renderBudget`→`phone.renderFrame`,
  `camera.fovBias`→`camera.getState`,
  `vehicle.speedCap`→`vehicle.getTelemetry`,
  `texture.streamChunk`→`texture.streamTexture`,
  `character.damageScale`→`character.damage`,
  `npc.speedScale`→`npc.advanceNpc`.
- `memory_bytes`: target `{kit, region, offset?}`, original `{hex}`, patched
  `{hex}` (equal non-zero length); apply verifies expected original bytes.
- `vtable`: target `{kit, slot}`, original `{pointer?}`, patched `{pointer}`.
- `api_intercept`: target `{kit, method?}` (default `*`), patched
  `{mode: "set"|"scale"|"tag"|"override", field?, value?, scale?}`.
- `script_inject`: target `{kit}`, patched `{script}`; runs only through the
  trusted runtime script installer (`configureScriptVm({vmFactory, sdkPrelude})`)
  with its own sandboxed Luau VM and is uninstalled deterministically on
  rollback; without a configured installer this fails with `VK_E_PATCH_TARGET`.

## 11. Write window and rollback

- **Single active window:** there is exactly one globally active write window
  at a time. Pending requests are ordered by task priority (lower number first,
  then submission order). Each request has `timeout_ms` (default 2000 ms for
  `request_write_window`, 5000 ms default window TTL) and rejects with
  `VK_E_LOCK_TIMEOUT` if it waits too long.
- **Prerequisites:** the task must be `RUNNING`, `allow_state_change: true`
  (otherwise `VK_E_APPROVAL_REQUIRED`), have a non-empty resource list (defaults
  to `task.write_resources`), hold a valid lease (`VK_E_LEASE_EXPIRED`
  otherwise), and for non-`read_only_analysis` tasks have at least one
  `APPROVED`/later active patch (`VK_E_APPROVAL_REQUIRED` otherwise).
- **Locks:** tasks hold shared read locks on `read_resources` while running.
  A write window requires exclusive write locks on its resources (no other
  writer and no other readers). On grant the window is active with
  `window_id`, `task_id`, `ai_id`, `resources`, `expires_at`, `ttl_ms`.
- **Validation:** CommandBus write commands and `apply_hotpatch` require the
  active window id, matching task and AI, target kit covered by the window,
  task still `RUNNING`, and a valid lease; otherwise `VK_E_WRITE_WINDOW`.
- **Release/expiry:** `release_write_window(window_id)` frees write locks (read
  locks stay until task end) and pumps the next queued request. If a window
  expires, the task ends, or its lease becomes invalid, the window expires,
  write locks are released and the next request is pumped. Expiry/task abort
  triggers rollback of patches owned by that task.
- **Leases and heartbeats:** `acquire_lease(ai_id, task_id, {ttl_ms})` default
  30 s; `heartbeat(lease_id, {ai_id?, ttl_ms?})` extends it; an expired/released
  lease rejects heartbeats with `VK_E_LEASE_EXPIRED`, and a foreign AI gets
  `VK_E_LEASE_INVALID`. Lease expiry (swept on task operations/tick) aborts a
  `RUNNING` task as `TIMED_OUT` with `VK_E_LEASE_EXPIRED`, releases locks,
  closes its window and rolls back its applied patches. `release_lease` on a
  running task is an abort (`FAILED`, `VK_E_LEASE_EXPIRED`). Task deadlines
  also time tasks out and roll back patches.
- **Deadlock detection:** the wait-for graph links pending window requests to
  the writer/readers holding their requested resources, and read-lock holders
  to the writer on their resources. DFS cycle detection finds a cycle. The
  victim is the lowest-priority task in the cycle (highest numeric priority),
  tie-broken by newest submission, then lexicographic task id. The victim is
  cancelled with `VK_E_DEADLOCK_VICTIM`, its patches are rolled back and its
  resources released; downstream cancellation is not cascaded by deadlock
  arbitration.
- **Failure handling:** `fail_task`/`cancel_task` (optionally
  `cancel_downstream: true`) abort the task, roll back its active patches in
  reverse order, release pending windows/locks/lease, and recompute downstream
  readiness. A failed/cancelled/timed-out dependency keeps downstream tasks
  `BLOCKED` with a reason such as `dependency_failed:<id>` (or cancels them
  explicitly when `cancel_downstream` is set).
- **Hot-unload:** after verification, call `revert_hotpatch` (or
  `orchestrator.rollback(patch_id)` / `hotpatchManager.hotUnload(patch_id)`).
  It restores the pre-apply snapshot in memory and transitions the patch to
  `ROLLED_BACK`; a second rollback is idempotent. `orchestrate demo` shows this
  at the end of SA-4, restoring `phone.renderFrame` to 8 ms and the phone
  resource version to its pre-patch value.

## 12. Disk budget

All persistent ViceKit output goes through `DiskGuard`. Default budget:

| Budget | Default |
| --- | --- |
| Total | 8 MiB (`8 * 1024 * 1024` bytes) |
| `artifacts` category | 3 MiB |
| `traces` category | 2 MiB |
| `snapshots` category | 1 MiB |
| `logs` category | 1 MiB |
| `ledger` category | 0.5 MiB |
| `maxArtifactBytes` | 512 KiB |
| `maxSnapshotBytes` | 128 KiB |
| `maxTraceBytes` | 512 KiB |
| `maxLogFileBytes` | 128 KiB |
| `maxLogFiles` | 3 |
| `retentionMs` | 7 days |
| `spillSnapshots` | `false` |

Behaviour:

- Writes validate kind (`artifacts`, `traces`, `snapshots`, `logs`, `ledger`),
  normalise names (no absolute paths, backslashes, NUL, `..`, or unsupported
  characters) and compress with gzip by default (`level 6`). The stored size
  must fit the per-category max; otherwise `VK_E_DISK_BUDGET`.
- Rotation/eviction removes oldest files in the category, then oldest files
  across categories, until space fits; if nothing can be evicted the write
  fails with `VK_E_DISK_BUDGET`. Log append rotates `base.log` →
  `base.1.log` ... up to `maxLogFiles` generations and enforces log/total
  budgets.
- `cleanupExpired()` removes files older than `retentionMs`.
- **Full-memory dump denied:** `DiskGuard.assertNotFullDump` rejects
  `meta.fullDump: true` and scopes `all-memory`, `full-memory`, `process-dump`,
  and `entire-game` snapshots with `VK_E_FULL_DUMP_DENIED`.
  `RuntimeAgent.snapshot_memory` refuses `full_memory`/`full_dump` with
  `VK_E_FULL_DUMP_DENIED`, requires an attached session with `runtime.snapshot`,
  and requires an explicit minimal scope of at most 8 kits + 8 memory regions;
  otherwise `VK_E_SNAPSHOT_DENIED`. Caller `max_bytes` can only lower the
  server-side ceiling (`DiskGuard.maxSnapshotBytes`, default 128 KiB). Snapshot
  spill is compressed and must stay under that effective limit both before and
  after compression (`VK_E_SNAPSHOT_DENIED`); in-memory snapshot payloads are
  capped at 8x that limit and a full 256-entry snapshot store fails closed.
  `restore_memory` requires an attached session with `hotpatch.rollback`,
  matching snapshot task ownership, and runs serialised on the CommandBus write
  chain.
- **Directories:** `vicekit disk status|cleanup [--dir <path>]` defaults to
  the gitignored `.vicekit-data/` directory under the repository root, or
  `--dir`. `core/platform/paths.js` `defaultDataDir()` honors
  `VICEKIT_DATA_DIR` (used by `tools/disk-guard/cleanup.js`); tests/tools place
  temporary artifacts outside the repository under the OS temp directory
  (`os.tmpdir()/opencode/vicekit-tests`, or `VICEKIT_TEMP_DIR`). `dist/` and
  `.vicekit-data/` are gitignored; temporary artifacts are never written into
  the repo.

CLI:

```powershell
node tools/vicekit-cli/bin/vicekit.js disk status
node tools/vicekit-cli/bin/vicekit.js disk cleanup
node tools/vicekit-cli/bin/vicekit.js disk status --dir <path>
```

`disk status` prints `root`, `budget`, `usedBytes`, `freeBytes` and per-category
`usedBytes`/`budgetBytes`/`files`. `disk cleanup` prints `cleaned` (removed
count and freed bytes) and the updated status.

## 13. CLI reference

Invocation: `node tools/vicekit-cli/bin/vicekit.js <command> [options]` (also
available as the `vicekit` bin when linked, and via npm scripts).

| Command | What it does |
| --- | --- |
| `doctor` | Prints version, Node, platform, native Luau host presence/SHA-256 and build hint, usage matrix summary, loaded kits, Vodaka/Larp-City adapter states, and default disk guard budget/status. Exits non-zero if the native host is missing. |
| `discover` | Read-only discovery of Vodaka and Larp-City (JSON): state, root/game dirs, pids, compat layer, attachability/reason, capabilities, probe points, version check, guard forbidden roots, notes. |
| `smoke --launcher <vodaka\|larp-city> [--json]` | Runs discovery, a synthetic guard read-only test, an opt-in live bridge attach (SKIPPED when not attachable), and a harness compatibility smoke. Prints a text summary (and JSON with `--json`). `overall` is `PASS` only if no step failed and nothing was skipped; otherwise `PARTIAL`/`FAIL`. |
| `pack <dir> -o <out.vckpkg>` | Builds and validates a `.vckpkg`; prints `ok`, `output`, `package_hash`, `size`, `manifest`, `files`, `meta`. |
| `inspect <pkg>` | Prints manifest, files, archive metadata/hashes and summary. |
| `verify-package <pkg>` | Validates package safety rules; prints `valid`, `id`, `version`, `package_hash`, `files`. |
| `run <pkg> [--grant a,b] [--ticks N] [--launcher vodaka\|larp-city] [--memory <bytes>]` | Loads a package into the sandboxed harness with all kits, grants the given permissions (or manifest permissions if `--grant` omitted), calls `on_load`, ticks `N` times with `on_tick`, prints load/ticks/budgets/disk JSON. Does not open a write window. |
| `analyze demo` | Runs the read-only dynamic-analysis demo (probe, baseline/candidate, metric diff, artifacts, hotpath, disk). |
| `hotpatch demo` | Runs the closed-loop hotpatch demo (evidence → proposal → approval → write window → idempotent apply → verify → complete → hot-unload rollback). |
| `orchestrate demo` | Runs the SA-1→SA-2→SA-3→SA-4 dependency/orchestration demo including cross-profile Larp-City smoke and final rollback. |
| `matrix validate` | Validates matrix schemas, P0/P1 rules, API traceability; prints item/status/priority counts and API mapping. |
| `matrix coverage` | Regenerates `coverage-report.md` from the matrices. |
| `docs check` | Runs `tools/docs/check.js`: required docs, all 130 public API names, matrix/coverage sync, forbidden content and secret/local-path hygiene. |
| `api dump` | Prints the kit API catalog JSON (kits, methods, permissions, hooks, config, memory regions, vtables, probe points) through the harness runtime. (`tools/api-dump/dump.js` also supports `--out`.) |
| `disk status [--dir <path>]` | Shows bounded disk budget usage. |
| `disk cleanup [--dir <path>]` | Removes expired artifacts/logs and prints the result/status. |
| `test report` | Runs the full test suite with TAP, writes `docs/test-report.md` with real counts/failures/skips, prints totals. |
| `coverage` | Prints per-kit matrix coverage JSON (`tools/coverage/run-coverage.js` without `report`). |
| `version` | Prints `vicekit 0.1.0`. |
| `help` | Prints command help. |

Parse rules: long flags (`--flag value` or `--flag` as `true`) and short flags
(`-o value`); unknown commands exit with code 2; `ViceKitError` failures print
`CODE: message` and exit 1.

## 14. Testing

Build the native host first, then run:

```powershell
npm run build:native
node --test --test-concurrency=1 "tests/**/*.test.js"
node tools/coverage/run-coverage.js report
node tools/usage-matrix/validate.js
node tools/usage-matrix/coverage.js
node tools/docs/check.js
```

- `node --test --test-concurrency=1 "tests/**/*.test.js"` runs unit, sandbox, integration,
  concurrency, hotpatch, launcher-adapter, protocol/schema, usage-matrix and
  docs security tests. `node tools/coverage/run-coverage.js report` (or
  `vicekit test report`) executes the same suite in TAP mode and writes
  `docs/test-report.md` with real counts, failures and explicit skipped
  reasons.
- `node tools/usage-matrix/validate.js` checks `docs/usage-matrix/*.json` and
  `docs/usage-matrix/*.md` consistency, P0/P1 rules and that every public API
  method is mapped. Current output on this checkout:

  ```text
  ViceKit usage-matrix validation: PASS
  items=675 automated=548 manual=74 uncovered=53
  by priority: P0=186 P1=357 P2=132
  public APIs mapped: 130/130
  ```

  Matrix totals are item counts, not line coverage, and **not 100% coverage**.
  The per-kit breakdown is in `coverage-report.md` and
  `docs/usage-matrix/<kit>.md`, including explicit manual steps and uncovered
  reasons/residual risks. Automated matrix items run against the deterministic
  in-process harness, never against a live game.
- `node tools/docs/check.js` checks required documentation files, forbidden
  content patterns (no local proxy endpoint, no misspelled names, no machine
  paths, no secret literals), tutorial topic tokens, coverage-report
  consistency and `.gitignore` entries.
- Live tests: on this machine Vodaka discovery runs and reports
  `LAUNCHER_RUNNING` with the game not running and no authorized bridge
  endpoint, so live attach tests are **SKIPPED/BLOCKED** (never PASS). Larp-City
  is not installed, so real-instance Larp-City tests are skipped; the harness
  Larp-City-profile compatibility smoke runs and passes. Manual verification
  is expected for live in-game behaviour, real GPU/HDR/DPI, input devices/IME,
  audio, engine physics/animation/crowd streaming, real texture upload, real
  Vodaka/Larp-City attach and version drift beyond 1.0.2.1.

## 15. Git and Release workflow

- Remote: only `git@github.com:lamioIsNew/ViceKit.git`; default branch `main`.
- Never commit secrets, tokens, proxy endpoints, local machine paths, the
  native build output (`core/vm/native/bin/`), `dist/`, `.vicekit-data/` or
  `.env` (all covered by `.gitignore`).
- Never force-push `main` or rewrite release tags. Every delivery requires a
  GitHub Release with assets.

Workflow:

```powershell
# 1. Commit changes on main (only intended files; no secrets/build output)
git status
git add <files>
git commit -m "..."

# 2. Tag v0.1.1 and push main + tag
git tag v0.1.1
git push origin main
git push origin v0.1.1

# 3. Build and verify release assets in dist/
npm run release:assets
npm run release:verify

# 4. Publish the GitHub Release (token from GH_TOKEN/GITHUB_TOKEN or the
#    git credential helper; never logged or written)
node tools/release/publish.js
#    Optional dry run:
node tools/release/publish.js --dry-run

# 5. Verify the remote release and asset digests
node tools/release/verify-release.js --remote
```

`npm run release:assets` runs `tools/release/build-assets.js`, which packs
`example-mod.vckpkg`, builds `vicekit-v0.1.1.zip` (source only; excludes native
binaries/build outputs/`.git`/`dist`), copies `RELEASE_NOTES.md`,
`coverage-report.md` and `docs/test-report.md` (as `test-report.md`), and
writes `SHA256SUMS` covering every other asset. `npm run release:verify` checks
local `dist/` assets, checksums, package validity, no native files in the source
zip and forbidden content using the same pattern checks as `docs check`
(proxy endpoint, forbidden framework mention, misspellings, machine paths,
token/key literals). `publish.js` creates or updates the release for
tag `v0.1.1` from `RELEASE_NOTES.md` and uploads every asset listed in
`SHA256SUMS` plus `SHA256SUMS` and `RELEASE_NOTES.md` itself, replacing
existing same-named assets. If the GitHub token is unavailable it exits with
non-zero status without publishing. `verify-release.js --remote` checks the release and all expected
assets via the GitHub API (network errors are reported in `remote.errors`).

## 16. Troubleshooting and common errors

Errors are `ViceKitError` values with a stable `VK_E_*` code, message and JSON
details; CLI errors print `CODE: message`. Common causes:

| Code | Typical cause and fix |
| --- | --- |
| `VK_E_VM_NATIVE_MISSING` | Native Luau host binary is missing. Run `npm run build:native` (needs MSVC Build Tools) and re-run `doctor`. |
| `VK_E_VM_BUDGET` | Script exceeded instruction budget (infinite loop, unbounded work) or exceeded load/tick budget. Reduce work per call or raise the budget option. |
| `VK_E_VM_MEMORY` | Script exceeded the per-VM memory ceiling (`memoryBytes`, default 8 MiB) or allocation failed. Reduce allocations or raise `memoryBytes` within 1..64 MiB and the 100 MiB aggregate limit. |
| `VK_E_PERMISSION` | Missing permission (manifest/caller intersection, session grants, task permissions, or package permission not allowed for declared kits). Grant the least privilege needed. |
| `VK_E_WRITE_WINDOW` | Write attempted without an active matching write window (or `write_intent` missing, or window/task/AI/kit mismatch, or no validator). Open a window through the orchestrator, bind the session, and ensure `apply_hotpatch` uses the same task. |
| `VK_E_PATCH_EVIDENCE` | `discover` called without a valid `matrix_item_id` or without at least one existing evidence artifact. Produce an artifact via dynamic analysis first. |
| `VK_E_PATCH_STATE` | Invalid patch lifecycle transition (wrong current state, wrong owning task, or attempt to verify/apply from the wrong state). Follow DISCOVERED→ANALYZED→PROPOSED→APPROVED→APPLIED→VERIFYING. |
| `VK_E_PATCH_PRECONDITION` | Patch precondition failed on apply, or original config/vtable/memory bytes did not match expected. Re-observe state and re-analyze. |
| `VK_E_DEPENDENCY_CONSUME` | Downstream task tried to complete without consuming every upstream input artifact (`consume_artifact`). Consume each input artifact first. |
| `VK_E_READ_VERSION` | Stale `read_version` supplied to a command after state changed. Re-read state and retry with the current version. |
| `VK_E_LEASE_EXPIRED` | Task lease expired (or was released) before heartbeat/completion/window request. Heartbeat within TTL; re-acquire lease after expiry; expired tasks time out and roll back. |
| `VK_E_DEADLOCK_VICTIM` | Task was selected as the deadlock victim (lowest priority/newest) and cancelled; its resources were released. Re-plan the task after the blocking task finishes. |
| `VK_E_PKG_NATIVE` | Package/mod source contains a native/executable extension or MZ/ELF/Mach-O magic. Remove native files; only `.vck`, allowed resources, `.luac` and JSON manifests are permitted. |
| `VK_E_PKG_TRAVERSAL` | Entry path is absolute, contains backslash, NUL, drive letter, `.`/`..` segments or escapes extraction. Use safe relative POSIX paths. |
| `VK_E_PKG_SYMLINK` | Symlink entry (mode `0120000`) in package or symlink in mod source. Remove symlinks and use regular files. |
| `VK_E_PKG_SIZE` | ZIP/entry exceeds limits (entries, per-entry bytes, total uncompressed, package bytes, compression ratio/zip bomb, name length). Reduce package size/compressibility or split. |
| `VK_E_DISK_BUDGET` | Disk category/total budget exceeded and nothing could be rotated, invalid name/path, or stored artifact too large. Run `disk cleanup`, remove old artifacts or reduce artifact size. |
| `VK_E_FULL_DUMP_DENIED` | Full-memory snapshot/dump requested (`full_memory`/`full_dump`, or scope all-memory/full-memory/process-dump/entire-game). Request explicit minimal kits/memory regions instead. |
| `VK_E_INSTALL_GUARD` | Attempted write inside a protected launcher/game/data/cache directory. Never write there; use temp/`.vicekit-data` paths. Copies raise `VK_E_COPY_DENIED`. |
| `VK_E_BRIDGE_UNAVAILABLE` | No authorized `VICEKIT_BRIDGE_ENDPOINT` (`tcp://host:port`), endpoint invalid, game not running/not attachable, connection refused/closed, or bridge closed. Configure the endpoint only when a real game process is running; otherwise live attach stays SKIPPED. |
| Network/proxy errors (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ETIMEDOUT`, TLS errors, HTTP 4xx/5xx) | npm/Git/GitHub calls failed without a working route or proxy. Configure `HTTPS_PROXY`/`HTTP_PROXY` only in your local shell if your machine needs one, check SSH config/network, and retry; ViceKit fails with explicit network errors when offline. |
| `VK_E_VM_COMPILE` / `VK_E_VM_EXPORT` / `VK_E_VM_TIMEOUT` | Luau compile error / missing export (`on_load`/`on_tick`) / VM call timeout (process killed). Check logs/traces in the error result, fix source or raise timeout within limits. |
| `VK_E_APPROVAL_REQUIRED` / `VK_E_LOCK_TIMEOUT` / `VK_E_TASK_BLOCKED` | Write window requested for read-only task or unapproved patch / lock wait timed out / task still BLOCKED (dependency, missing checkpoint, version drift). Inspect `orchestrator.get_status(task)` and fix prerequisites. |

## 17. Security notes

- **Only `.vck` in the sandbox:** never run mod executables or DLLs; packages
  reject them by extension and magic bytes. Do not add native loading yourself.
- **No game/install writes:** `InstallDirGuard` protects launcher/game/data/
  cache roots and rejects writes (`VK_E_INSTALL_GUARD`) and copies
  (`VK_E_COPY_DENIED`). ViceKit never copies the game.
- **Live bridge is explicit opt-in:** only `tcp://` endpoints; the optional
  `VICEKIT_BRIDGE_TOKEN` is sent only in the `attach_session` handshake and is
  never logged or placed in error details. No injection, no process launch.
- **Permissions are least privilege:** request only the kit permissions your
  mod needs; manifests are intersected with caller grants. Writes additionally
  require an active write window bound to the task/AI/kit and a valid lease.
- **Everything is audited:** commands, denied calls, sessions, probes, patch
  transitions, leases, windows, checkpoints and rollbacks append audit entries
  and publish events with a monotonic cursor.
- **Bounded disk:** all output goes through DiskGuard's 8 MiB default budget
  with category limits, compression, rotation and retention; full memory dumps
  are refused.
- **Secret hygiene:** never commit tokens, private keys, proxy endpoints or
  local paths. Keep `.env`, `.pem`, `.key`, `.pat`, local SSH configs and
  `.vicekit-data/` out of version control.
- **Report vulnerabilities responsibly:** do not publish exploit details or
  token material in public issues; report privately to the maintainer with
  reproduction steps and impact. See `docs/security.md` for the threat model
  and residual risks.
