# ViceKit Security Model

This document describes the threat model, security controls and residual risks
of ViceKit as implemented in this repository. It does not claim that ViceKit is
a general-purpose anti-cheat or a complete sandbox against every kernel/driver
attack; it documents the concrete boundaries and what remains trusted.

## 1. Threat model

### Assets to protect

- Game, launcher, data, save and cache directories on the developer machine.
- Game process integrity (no injection, no memory editing of a live game from
  untrusted mod code, no process launch/termination).
- User secrets: GitHub tokens, bridge tokens, proxy endpoints, SSH keys,
  `.env` files and local machine paths.
- Integrity of the analysis/audit trail: artifacts, checkpoints, patch
  descriptors, audit entries and release assets.
- Host stability (bounded CPU, memory and disk consumption; no runaway mods).

### Adversaries considered

- A malicious or buggy `.vckpkg` mod (untrusted Lua/Luau code and resources).
- A misbehaving or compromised AI worker session using a valid session but
  lacking permission for an operation.
- A confused-deputy attempt: valid `phone.write` permission used without an
  authorized write window, wrong task/AI, wrong kit, or read-only task.
- A malicious package archive: path traversal, symlinks, native binaries, zip
  bombs, unlisted files, duplicate entries, hash tampering, malformed manifest.
- A malicious or stale patch proposal: no evidence artifact, no matrix item,
  invalid target, failed preconditions, verification regression, replay attempt.
- Accidental disclosure through commits/docs/logs: token literals, proxy
  endpoint, machine absolute paths, private keys.
- Untrusted remote endpoints for the opt-in live bridge (malformed JSON,
  oversized responses, timeouts, protocol mismatch).

### Out of scope / trusted computing base

- Node.js and the OS: the parent process, `RuntimeAgent`, `CommandBus`,
  `Orchestrator`, `HotpatchManager`, `DiskGuard`, kits and the compatibility
  layer harness are trusted. A local attacker with Node/OS-level code execution
  is outside the sandbox boundary.
- The real game/launcher process and any bridge implementation behind
  `VICEKIT_BRIDGE_ENDPOINT` are external; ViceKit only constrains its own
  client behaviour.
- Anti-cheat, DRM, kernel drivers and GPU driver defects are not modelled.

## 2. Luau sandbox

Implemented in `core/vm/native/vicekit_luau_host.cpp` and
`core/vm/luau-process-vm.js`, with a second layer of checks in the parent.

- **Per-VM process:** each mod gets its own `vicekit-luau-host.exe` process over
  stdin/stdout JSON lines. One process hosts one VM; destruction/crash/timeout
  of one VM does not affect others. Requests are serialized per VM (`another
  request is already in flight` guard).
- **Official Luau 0.751:** the VM embeds the vendored Luau source; it does not
  load external bytecode/plugins.
- **Removed globals:** only base, coroutine, table, string, math, utf8, bit32,
  buffer and vector are opened. `os`, `io`, `debug`, `package`, `require`,
  `dofile`, `loadfile`, `load`, `loadstring`, `getfenv`, `setfenv`, `newproxy`,
  `gcinfo`, `collectgarbage` and `warn` are removed (set to `nil`). No file,
  process, network or native-handle API is linked into the globals.
- **Allocator ceiling:** a custom `lua_Alloc` enforces the per-VM memory limit
  (`memoryBytes`, default 8 MiB, valid 1..64 MiB). Over-limit allocations fail
  and surface as `VK_E_VM_MEMORY`; the host tracks `memory_used`, `memory_peak`
  and `alloc_failures` and refuses to create a state that cannot fit the limit.
- **Interrupt budget:** `lua_Callbacks::interrupt` counts safepoint ticks and
  raises `VK_E_BUDGET` deterministically once the armed budget is exceeded
  (`load`/`call`/`on_tick` budgets), interrupting infinite loops and deep
  recursion. Errors are contained to the call; the VM remains usable.
- **Captured output:** `print` is replaced by a bounded capture (256 entries,
  64 KiB per call); nothing is written to host stdout/stderr or disk. Stack
  traces on error are appended within the same bounds.
- **Host bridge JSON-only:** the only bridge function is
  `__vicekit_host_call(method, argsJson)`. The child sends a JSON line and
  blocks for one `host_result` line; the parent (`RuntimeAgent.invokeFromVm`)
  validates the method name against `^[a-z][a-z0-9_]*\.[A-Za-z0-9_]+$`, looks
  up a registered kernel handler, requires an object/table argument, and routes
  reads/writes through `CommandBus`. No arbitrary function names, file paths,
  shell commands or object references cross the boundary. JSON encode/decode
  depth and size are bounded; malformed responses become `VK_E_PROTOCOL`.
- **Parent-side aggregate budgets:** `ModLoader` enforces max 16 mods, 100 MiB
  aggregate mod RAM, and a 10 MiB virtualization-overhead budget (2 MiB base +
  0.5 MiB per VM); failures throw `VK_E_VM_BUDGET_RAM`/
  `VK_E_VM_BUDGET_OVERHEAD`.
- **Timeouts:** VM init 5 s, load/call 8 s by default; a timed-out request
  kills the host process and returns `VK_E_VM_TIMEOUT`.

## 3. Permission model

- **Explicit catalog:** 12 kit permissions (`phone.read`/`phone.write`, etc.),
  7 extra mod permissions (`analysis.probe`, `hotpatch.apply`,
  `hotpatch.verify`, `hotpatch.rollback`, `runtime.snapshot`, `artifact.read`,
  `artifact.write`) and orchestration/admin permissions
  (`orchestrator.submit/start/control/complete`, `checkpoint.commit`,
  `write.window`, `disk.admin`).
- **Package validation:** manifest permissions must be unique known catalog
  entries; kit-scoped permissions require that kit in `manifest.kits`; unknown
  or wildcard entries fail with `VK_E_PKG_PERMISSION`/`VK_E_PKG_MANIFEST`.
- **Manifest ∩ caller grants:** `ModLoader` grants only the intersection of
  manifest permissions and caller `grantedPermissions` (or all manifest
  permissions if no grant list is supplied). `requireAllGrants: true` rejects
  packages missing any requested grant; otherwise `denied_permissions` is
  recorded. A caller wildcard `*` matches all manifest permissions.
- **Session-scoped grants:** `RuntimeAgent.attach_session` fixes permissions at
  attach time; each read/write/probe/patch/snapshot operation re-checks the
  required permission and throws `VK_E_PERMISSION` on denial, auditing the
  denial.
- **Runtime wildcard matching:** `hasPermission` supports exact grants,
  `namespace.*`, trailing `*` and `*` for session/task permission arrays.
  Packages themselves cannot declare wildcards.
- **Least privilege by default:** `run --grant` passes explicit grants; tests
  and demos that need admin permissions use `grantAllPermissions()` only in the
  harness. No real device APIs exist: kits report `realDeviceApis: false` and
  `simulatedOnly: true`.
- **ID-map hardening:** every kit lookup keyed by a caller-supplied id
  (`appId`, `threadId`, `vehicleId`, `textureId`, `npcId`) uses own-property
  checks and rejects/ignores inherited keys; reserved names (`__proto__`,
  `constructor`, `prototype`) are rejected by id validators where they match
  the id pattern. A mod cannot pollute `Object.prototype` in the shared host
  through a kit dictionary lookup (covered by security regression tests).

## 4. CommandBus fail-closed behaviour

`core/command-bus/command-bus.js` is the only path from scripts/workers to
kernel state:

1. Unknown method → `VK_E_NOT_FOUND`.
2. Envelope normalization fills defaults (`command_id`, `idempotency_key`,
   `args`, `resource_set` always including `kit`, `read_version`, `write_intent`
   = `def.kind === 'write'`, `timeout_ms` 2000, `priority` 5, `permissions`,
   `trace_id`, `disk_budget`, `write_window`). The handler registration is
   authoritative for `kit`; a mismatched caller `kit` is rejected with
   `VK_E_ARG` so window/audit/resource checks cannot be spoofed.
3. Permission check happens **before** idempotency lookup (a cached result cannot
   leak across an unauthorized caller); denial is audited and emitted.
4. Idempotency key is scoped by `session_id:task_id:ai_id:idempotency_key`;
   duplicates return the original promise without re-executing; failed entries
   are removed so a caller can retry after fixing the cause; map is pruned to
   5000 entries. **Timeout safety:** callers receive `VK_E_TIMEOUT` after
   `timeout_ms`, but the map keeps the real in-flight promise; a timed-out write
   that later commits stays deduplicated so a retried key can never execute the
   logical command twice. Only genuinely failed executions are removed.
5. `read_version` mismatch (integer or per-kit map) fails with
   `VK_E_READ_VERSION` before execution.
6. Writes are serialised on a single promise chain; reads and writes both
   time out at the caller (`VK_E_TIMEOUT`; a queued write is cancelled before it
   starts). Every write requires `write_intent: true` and a configured
   write-window validator; if no validator is installed the bus fails closed
   with `VK_E_WRITE_WINDOW`. The validator must return `{ ok: true }` or the
   write is rejected with `VK_E_WRITE_WINDOW`. `runExclusive(fn)` lets trusted
   admin restores share the same single-writer chain.
7. Kernel results are deep-cloned before returning, detaching callers from live
   state.
8. Every success/failure/denial is audited and emitted as an event; audit
   failures never alter command semantics (best-effort audit sink).

## 5. Write window, leases and audit

- **Single active window:** `Orchestrator` allows exactly one globally active
  write window, granted only to a `RUNNING` task with `allow_state_change:
  true`, a valid lease, non-empty write resources, and (for non-read-only patch
  types) an `APPROVED`/later active patch. Requested resources must be a subset
  of the task's declared `write_resources`; a window can never expand task
  scope (`VK_E_WRITE_WINDOW`). Pending requests form a priority queue with
  per-request timeouts (`VK_E_LOCK_TIMEOUT`).
- **Locks:** shared read locks per resource (task set), exclusive write locks
  held only during the active window. Write grant requires no other writer and
  no other readers. Releasing/expiring a window drops write locks; task
  end/abort drops all locks.
- **Window validation:** `_validateWriteWindow` first sweeps window expiry, then
  re-checks active window, window id, task id, AI id, target kit inclusion, task
  `RUNNING`, and valid lease on every write and on `apply_hotpatch`.
  `Orchestrator` installs a `windowValidator` on `HotpatchManager`, so even a
  direct `HotpatchManager.apply()` call fails closed without a valid window
  (idempotent re-apply included). `apply_hotpatch` additionally requires
  `hotpatch.apply` permission, a session bound to the owning task, exact task
  ownership of the patch, and a window covering the patch target kit.
  `verify_hotpatch`/`revert_hotpatch` reject sessions whose task differs from a
  task-owned patch (`VK_E_PATCH_STATE`). A failed apply discards its snapshot
  handle so a FAILED patch cannot replay a stale snapshot over later state;
  ledger import rejects duplicate live `patch_id`s (`VK_E_CONFLICT`).
- **Leases and heartbeats:** leases have TTL (default 30 s), heartbeat extends
  them and rejects foreign/expired leases (`VK_E_LEASE_INVALID`/
  `VK_E_LEASE_EXPIRED`). Expiry/timeouts abort the task, release resources and
  roll back applied patches for that task. Deadlines time out tasks and roll
  back.
- **Deadlock handling:** wait-for graph cycle detection; the lowest-priority
  (tie: newest, then lexicographic id) victim is cancelled with
  `VK_E_DEADLOCK_VICTIM`, its patches rolled back and resources released.
- **Patch approval:** descriptors require a matrix item, evidence artifacts,
  preconditions, a non-empty verification plan and a rollback plan; approval is
  an orchestrator decision while the owning task is `RUNNING`; apply is
  idempotent by descriptor hash; any apply or verification failure restores
  the minimal pre-apply snapshot automatically.
- **Audit trail:** append-only `AuditLog` (in-memory up to 20000 entries)
  records who/role/ai/session/task/when/resource/action/permission/result/
  rollback_point/disk_bytes/trace_id/details for commands, sessions, probes,
  tasks, leases, windows, checkpoints, artifacts, hotpatch transitions and
  rollbacks. `EventBus` publishes matching events with a monotonic cursor
  (retained up to 5000 events). Audit/event sinks must not crash game-state
  execution.

## 6. Package security

`core/loader/zip.js` and `core/loader/package.js` validate packages entirely
in memory before use; extraction (if used) checks containment and optional
`InstallDirGuard`.

- **Manifest checks:** required fields and regexes, semver, `api_version`
  `"1.0"`, `entry` under `scripts/`/`src/` ending `.vck` and listed as kind
  `script`, non-empty `files`, unique paths, allowed kinds only (`script`,
  `resource`, `bytecode`, `manifest`), extension-to-kind rules, unknown
  permissions and undeclared kit permissions rejected. Schema cross-check runs
  against `sdk/schema/mod.schema.json`.
- **Path traversal:** `validateEntryName` rejects NUL, backslashes, absolute
  paths, drive letters, `//`, empty/`.`/`..` segments, trailing slash directory
  entries and overlong names (`VK_E_PKG_TRAVERSAL`/`VK_E_PKG_SIZE`/
  `VK_E_PKG_FORMAT`). Manifest paths use the same check with max length 180.
- **Symlinks/special files:** Unix mode type `0120000` rejected
  (`VK_E_PKG_SYMLINK`), directory mode `0040000` rejected, other non-regular
  file types rejected; `packDirectory` also rejects symlinks in mod source.
- **Native binaries:** forbidden by extension list (`.exe`, `.dll`, `.so`,
  `.dylib`, `.sys`, `.asi`, `.bat`, `.cmd`, `.ps1`, `.node`, `.jar`, `.py`,
  `.js`, `.wasm`, `.o`, `.obj`, `.lib`, etc.) **and** by magic bytes
  (`MZ`/PE, ELF, Mach-O/Universal); `script` files with NUL or non-UTF-8 are
  rejected (`VK_E_PKG_FORMAT`). Native/executable entries fail
  `VK_E_PKG_NATIVE` in both manifest and archive.
- **Unlisted/missing/duplicate/hash:** every archive entry except
  `manifest.json` must be listed (`VK_E_PKG_UNLISTED`); every listed file must
  exist; duplicate ZIP/manifest paths rejected (`VK_E_PKG_DUPLICATE`); declared
  SHA-256 must match bytes (`VK_E_PKG_HASH`); `packDirectory` computes hashes
  and re-validates the round-tripped package.
- **ZIP bomb/size limits:** max 256 entries, 4 MiB per entry, 16 MiB total
  uncompressed, 8 MiB package bytes, compression ratio > 200 for entries over
  1 MiB rejected, name length 240 (`VK_E_PKG_SIZE`). Deflate output is capped
  with `maxOutputLength` and checked against declared size; CRC32 is verified;
  encrypted/multi-disk entries and unsupported methods rejected.
- **Integrity:** `package_hash` is SHA-256 of ZIP bytes; `manifest_hash` of
  manifest bytes; per-file SHA-256 in manifest and artifacts. Package contents
  are not signed with a public-key signature; integrity is hash-based and
  release assets are listed in `SHA256SUMS` (with remote digest verification in
  `verify-release.js --remote` when GitHub exposes digests).
- **Extraction:** `extractZip` verifies each target resolves inside the
  destination root and calls `guard.assertWriteAllowed` when a guard is given;
  writes use a temp file + rename.

## 7. InstallDirGuard and no-copy policy

`core/launcher-adapter/base.js` implements `InstallDirGuard` and read-only
discovery:

- **Read-only discovery:** process list via PowerShell `Win32_Process` (8 s
  timeout, hidden) or injected provider; bounded config/log reads (`readJsonIfExists`
  max 4 MiB, `tailText` max 256 KiB, `readHeadText` max 64 KiB). Discovery
  never creates, modifies or launches anything.
- **Protected roots:** discovered launcher root, game directory, data directory
  and cache directory are recorded as `forbiddenRoots`. Path comparison is
  case-insensitive on Windows and containment-aware.
- **Writes denied:** `assertWriteAllowed` throws `VK_E_INSTALL_GUARD` for any
  target path equal to or inside a forbidden root. `smoke` only tests synthetic
  probe paths (`vicekit-smoke-probe-do-not-create.tmp`) with the guard and never
  writes a file.
- **Copies denied:** `assertNoCopy` refuses copying from/into protected roots
  (`VK_E_COPY_DENIED`) and also refuses paths that look like game copies
  (`game_scarlett_master.exe`, `gta6`/`gta vi` segments, etc.). ViceKit never
  copies the game for harness compatibility runs; the Larp-City cross-profile
  smoke reports `cross_profile_used_copy: false`.
- **No injection:** adapters never inject code, patch process memory, load
  DLLs, or modify launcher config/logs. `LiveBridge` is a client only.

## 8. LiveBridge authentication and no-injection

`core/launcher-adapter/live-bridge.js`:

- **Explicit opt-in:** `attachable` is true only when `VICEKIT_BRIDGE_ENDPOINT`
  is configured **and** a running game process is discovered. Otherwise
  `live.attach` is `SKIPPED`/`BLOCKED` and smoke reports `PARTIAL`, never `PASS`.
- **Endpoint restrictions:** only `tcp://host:port` (port 1..65535) is accepted;
  any other scheme or invalid endpoint throws `VK_E_BRIDGE_UNAVAILABLE`.
- **Auth:** optional `VICEKIT_BRIDGE_TOKEN` is placed only inside the
  `attach_session` handshake `params.token`; it is never logged, included in
  errors or written to docs/files. The client never stores it in `toJSON()`.
- **Transport safety:** one serialized TCP connection, newline-delimited JSON,
  3 s default connect/request timeout, response buffer capped at 4 MiB
  (`VK_E_PROTOCOL`), strict `id` matching, clean socket destruction on timeout/
  error/close. Malformed JSON fails pending requests with `VK_E_PROTOCOL`/
  `VK_E_BRIDGE_UNAVAILABLE`.
- **No injection:** the client only sends protocol operations (`attach_session`,
  `read_state`, `execute_read`, `execute_write`, `apply_hotpatch`,
  `revert_hotpatch`); it never spawns or attaches to processes with debug APIs
  and never touches install directories.

## 9. DiskGuard and no full dumps

`core/disk-guard/index.js` owns every persisted byte:

- **Default 8 MiB budget:** total 8 MiB; categories `artifacts` 3 MiB,
  `traces` 2 MiB, `snapshots` 1 MiB, `logs` 1 MiB, `ledger` 0.5 MiB; per-file
  limits `maxArtifactBytes` 512 KiB, `maxSnapshotBytes` 128 KiB,
  `maxTraceBytes` 512 KiB, `maxLogFileBytes` 128 KiB; `maxLogFiles` 3; retention
  7 days. Category sum is validated against total.
- **Names/paths:** normalized POSIX relative names only; absolute paths,
  backslashes, NUL, `..`, unsupported characters and length > 180 rejected;
  resolved target must remain inside the category directory.
- **Bounded writes:** gzip default; **raw and stored bytes** must both fit the
  per-file max (`VK_E_DISK_BUDGET`), so compression cannot smuggle an oversized
  payload; oldest files evicted in-category then globally; if nothing can be
  evicted the write fails. `read`/`has`/`delete` validate the kind (traversal
  kinds like `..` are rejected) and `read` bounds both the stored file and the
  `gunzip` output. `appendLog` rejects a line larger than `maxLogFileBytes`
  before rotating; log rotation enforces generations. `cleanupExpired` removes
  old files.
- **Full dumps forbidden:** `assertNotFullDump` rejects `fullDump: true` and
  scopes `all-memory`, `full-memory`, `process-dump`, and `entire-game`
  snapshots with `VK_E_FULL_DUMP_DENIED`. `RuntimeAgent.snapshot_memory`
  rejects `full_memory`/`full_dump` (`VK_E_FULL_DUMP_DENIED`), requires an
  attached session with `runtime.snapshot`, and requires an explicit minimal
  scope (at most 8 kits + 8 memory regions). Snapshot spill is off by default;
  when enabled it is compressed and capped at
  `min(max_snapshot_bytes, DiskGuard.maxSnapshotBytes)` (raw and stored) with
  `VK_E_SNAPSHOT_DENIED`; in-memory payloads are capped at 8x that limit and a
  full 256-entry snapshot store fails closed rather than evicting active
  snapshots. `restore_memory` requires an attached session, `hotpatch.rollback`,
  matching snapshot task ownership and runs serialised through
  `CommandBus.runExclusive`; patch-owned snapshots must use hotpatch rollback.
- **Logical URIs:** artifacts/snapshots expose `artifact://` / `snapshot://`
  URIs, never absolute host paths; tests assert no absolute paths in outputs.
- **Data locations:** CLI `disk` defaults to gitignored `.vicekit-data/`;
  `VICEKIT_DATA_DIR` is honored by `core/platform/paths.js`; tests/tools use OS
  temp outside the repository; `dist/`, `.vicekit-data/`, `.env` are
  gitignored. Artifact reads verify SHA-256 and fail `VK_E_ARTIFACT_HASH` on
  mismatch.

## 10. Supply chain

- **Vendored Luau 0.751:** official Luau source is committed under
  `third_party/luau` with license texts `third_party/luau/LICENSE.txt` and
  `third_party/luau/lua_LICENSE.txt`; the native host builds only from these
  local sources (`core/vm/native/build.ps1` does not download anything) with
  MSVC. The built binary `core/vm/native/bin/vicekit-luau-host.exe` is
  gitignored, excluded from source release assets, and checked by `doctor`
  (SHA-256 reported).
- **Vendored nlohmann json 3.11.3:** `third_party/json/json.hpp` contains the
  single-header library; its MIT license/third-party notices are embedded in
  the header commentary. No network fetch is required at build time.
- **Dependency-free Node runtime:** `package.json` declares no runtime npm
  dependencies; Node built-ins only (`node:fs`, `node:path`, `node:net`,
  `node:child_process`, `node:zlib`, `node:crypto`, `node:test`, etc.).
- **Release assets:** `tools/release/build-assets.js` builds a source zip that
  excludes native binaries/build outputs/`.git`/`dist` and re-parses it to
  reject native extensions, PE/ELF magic and forbidden paths; `SHA256SUMS`
  covers every other asset; `verify-release.js` re-validates local assets and
  remote digests (when exposed by GitHub). `publish.js` reads tokens from
  `GH_TOKEN`/`GITHUB_TOKEN`/git credential helper and never prints them.
- **Docs/security gate:** `tools/docs/check.js` scans repository text for
  hardcoded local proxy endpoints, wrong spellings, machine-specific absolute
  paths, GitHub token literals and private-key blocks; it also checks required
  docs, tutorial topics, matrix/coverage consistency and `.gitignore` entries.

## 11. Secret hygiene

- Never commit proxy endpoints, `HTTPS_PROXY`/`HTTP_PROXY` values containing
  local addresses, `VICEKIT_BRIDGE_TOKEN`, `GH_TOKEN`/`GITHUB_TOKEN`, private
  keys, `.env` files, `*.pem`, `*.key`, `*.pat` or local SSH config. `.gitignore`
  already excludes `.env`, `.env.*`, `*.pem`, `*.key`, `*.pat`, `*.log`,
  `*.tmp`, `.vicekit/`, `.vicekit-data/`, `core/vm/native/bin/`,
  `core/vm/native/build/`, `dist/`, `coverage/`, `test-results/`, editor and OS
  noise.
- Configure a proxy only in your own shell via standard `HTTPS_PROXY`/
  `HTTP_PROXY`; do not write its host/port into files or docs. Without a proxy,
  tools use direct connections and must surface concrete network errors.
- The release publisher/verifier use tokens in memory only; errors replace
  upload URLs with placeholders and do not include authorization headers.
  Before any GitHub API call, `publish.js` runs local release verification,
  strictly parses `SHA256SUMS` (safe basenames only, path confined to `dist/`),
  recomputes every digest, creates new releases as drafts, checks each upload
  response's name/size/digest, verifies the release asset list, and only then
  publishes the draft. A failed upload therefore cannot expose a partial
  release.
- Audit output and artifacts avoid absolute host paths (`artifact://` logical
  URIs).

## 12. Known residual risks

- **Trusted parent and kits:** a vulnerability in the Node runtime, the parent
  RuntimeAgent/kits, or the host OS could bypass the sandbox; the VM boundary
  protects against untrusted `.vck` logic, not against a compromised local
  machine.
- **Native host memory safety:** the Luau host is C++ code using MSVC; a
  memory-safety bug in the host, Luau 0.751 or nlohmann json could crash the
  host process (isolated per VM) or, in a worst case, affect the parent through
  compromised IPC. Inputs are JSON-bounded and validated, but no formal proof
  exists.
- **Live bridge endpoint trust:** the bridge is authorized by the operator;
  ViceKit does not authenticate the server beyond optional bearer token
  placement and does not encrypt the TCP transport. Exposing a bridge endpoint
  is an external decision (use loopback/private transport and access controls
  appropriate to your environment; do not commit endpoints/tokens).
- **No real-game validation:** live in-game hotpatch, GPU/HDR/DPI, real
  controllers/IME/audio, engine physics/animation/crowd streaming, texture
  upload, Larp-City real instance and version drift are not verified on this
  machine; they are manual or uncovered in the matrices and may reveal bugs not
  present in the deterministic harness.
- **Hash-based integrity only:** packages/releases are not public-key signed;
  SHA-256 hashes and `SHA256SUMS` protect against accidental corruption and
  mismatched uploads, not against an attacker who can replace both the artifact
  and the checksum source.
- **Denial of service within limits:** a permitted mod can still consume its
  memory/instruction/timeout budget and permitted disk budget up to limits,
  causing task timeouts or evictions; aggregate caps bound but do not eliminate
  resource pressure.
- **Version drift / anti-cheat:** future game or compatibility-layer updates,
  anti-cheat behavior and unknown launcher layouts may change semantics or
  break discovery; only the expected game version 1.0.2.1 and observed Vodaka
  0.7.7 behavior are modelled.
- **Coverage is bounded:** matrix coverage is item-count based and explicitly
  not 100%; uncovered/manual items list residual risk in
  `coverage-report.md` and `docs/usage-matrix/*.md`.

## Reporting vulnerabilities

Report suspected vulnerabilities privately to the maintainer with a minimal
reproduction, affected version (`v0.1.1`), impact and any suggested fix. Do not
include real tokens, proxy endpoints, machine paths or weaponized exploit code
in public issues or commits.
