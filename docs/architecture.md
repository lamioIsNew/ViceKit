# ViceKit Architecture

ViceKit is a mod loader, embedded Luau sandbox, dynamic-analysis toolkit and
in-memory hotpatch orchestrator for GTA VI compatibility layers. The reference
implementation in this repository runs the full control plane in Node.js with a
deterministic in-process compatibility-layer harness and a native Luau 0.751
host process per mod.

This document records the design decisions, data flows, failure handling, threat
model and honest current status. It does not claim live in-game verification.

## Architecture at a glance

```
                       +-------------------------------------------+
  AI workers / roles   |  Orchestrator (tasks, DAG, leases, locks, |
  (planner, observer,  |  global write window, approvals, rollback)|
   analyzer, builder,  +---------------------+---------------------+
   verifier, reviewer)                       |
           |                                 v
           |                       +---------+----------+
           +---------------------> |   RuntimeAgent     | <--- LiveBridge client
                                   | single gateway per |      (authorized external
                                   | game instance      |       endpoint only)
                                   +----+----+----+-----+
                                        |    |    |
                     +------------------+    |    +-------------------+
                     v                       v                        v
             +--------------+        +--------------+        +------------------+
             |  CommandBus  |        | ProbeRegistry|        | HotpatchManager  |
             | perms, ver,  |        | ArtifactStore|        | SnapshotStore    |
             | idempotency, |        +------+-------+        +--------+---------+
             | write window |               |                         |
             +------+-------+               |                         |
                    v                       v                         v
             +--------------------------------------------------------------+
             | RuntimeKernel (in-process compat-layer semantic model)       |
             | resources+versions, handlers, config overrides, memory        |
             | regions, vtables, interceptors, tick hooks, probes, metrics   |
             +-------------------------------+------------------------------+
                                             ^
                                             | host calls (JSON lines)
                                   +---------+----------+
                                   | LuauProcessVm      |  one native process
                                   | vicekit-luau-host  |  per mod; SDK prelude
                                   +--------------------+
                                             ^
                                      .vckpkg via ModLoader
```

## Design decisions and trade-offs

### 1. Single game process + single Runtime Agent + many AI workers
- **Decision:** one game instance has one `RuntimeKernel` and one `RuntimeAgent`.
  All workers and mod VMs reach state only through that agent, then
  `CommandBus`. `GameRuntime` wires one agent per instance and refuses direct
  worker access to kernel internals.
- **Why:** one audited choke point makes permission checks, resource versions,
  idempotency, write-window validation and rollback enforceable. It matches the
  "one game, many cooperating agents" model of SA-1..SA-4.
- **Trade-off:** the agent and command bus are serialization points; write
  throughput is deliberately limited. Agents are trusted to encode policy
  correctly, so the agent/bus code is part of the trusted computing base.

### 2. In-process kernel harness as reference compatibility-layer semantic model
- **Decision:** `RuntimeKernel` implements the state, config, memory-region,
  vtable, handler-hook and probe semantics in memory. It backs the deterministic
  harness used by tests, demos and the usage matrix. The Vodaka and Larp-City
  profiles reuse the same kernel; profile labels gate compatibility behavior
  (for example, Larp-City PiP/split-screen unsupported) without copying any game
  files.
- **Why:** deterministic simulation allows exhaustive testing of permissions,
  versions, write windows, hotpatch lifecycles, rollback and edge cases without
  risking a real game or account. It is the semantic reference for a future
  live Runtime Agent.
- **Trade-off:** harness behavior is not proof of real engine behavior. Real
  renderer, GPU, input, audio, texture upload, physics, animation, navmesh and
  binary-layout drift stay manual/uncovered until a live authorized bridge is
  available.

### 3. Native Luau host process per mod (vs. WASM/in-process Lua)
- **Decision:** each mod VM is a separate `vicekit-luau-host.exe` process
  embedding official Luau 0.751 with:
  - a custom `lua_Alloc` heap ceiling (default 8 MiB from the loader; min
    512 KiB in the host),
  - `lua_Callbacks::interrupt` safepoint instruction budget per load/call,
  - stripped capability globals (`os`, `io`, `debug`, `dofile`, `loadfile`,
    `loadstring`, `getfenv`, `setfenv`, `newproxy`, `require`,
    `collectgarbage`, plus `load`, `gcinfo`, `package`, `warn`),
  - no filesystem, process or network APIs opened.
- **Why:** a separate process gives real allocator-limit enforcement, real
  instruction-budget interruption, crash/fault isolation and OS-level kill on
  timeout. It avoids a WASM toolchain and gives deterministic, testable memory
  and CPU bounds. It is built from vendored Luau source via
  `npm run build:native` (MSVC Build Tools required), with the binary at
  `core/vm/native/bin/vicekit-luau-host.exe` gitignored.
- **Trade-off:** more overhead than an in-process VM (budgeted at 2 MiB base +
  0.5 MiB per VM, capped at 10 MiB overhead), a Windows-native build dependency,
  and JSON serialization at the boundary. The parent process, native binary and
  SDK prelude remain trusted.

### 4. JSON-lines host bridge with an async parent
- **Decision:** the VM calls `__vicekit_host_call(method, argsJson)`; the native
  host writes a `host_call` JSON line to stdout and blocks reading
  `host_result` from stdin. `LuauProcessVm` handles `host_call` asynchronously
  and routes it through `RuntimeAgent.invokeFromVm`. The parent keeps one
  in-flight request per VM, enforces timeouts and kills the child on wall-clock
  timeout.
- **Why:** simple, debuggable, language-neutral protocol; the async parent lets
  the same `CommandBus`/orchestrator path service script calls while preserving
  permission, version, idempotency and write-window checks.
- **Trade-off:** JSON encoding overhead and a synchronous script call while the
  parent works (bounded by budget/timeout). Responses are capped in the parent
  (8 KiB stderr, 256 log lines/64 KiB in host, 4 MiB bridge response buffer for
  LiveBridge).

### 5. Dependency-ordered tasks with verified checkpoints
- **Decision:** orchestration follows SA-1 observer → SA-2 analyzer → SA-3
  builder → SA-4 verifier/reviewer. A task becomes READY only when every
  dependency `SUCCEEDED` with a committed checkpoint, every checkpoint artifact
  verifies on disk, and checkpoint `resource_versions` match current versions
  for kits the downstream task reads. Downstream tasks must call
  `consume_artifact` for every upstream input before `complete_task`.
  `expected_artifacts` types are enforced at checkpoint commit.
- **Why:** prevents analysis of stale state, lost artifacts or unverified
  work; creates an auditable evidence chain from observation to patch.
- **Trade-off:** tasks remain `BLOCKED` on any drift/missing artifact and must
  be fixed or failed; extra checkpoint/consumption calls add friction. Users
  must declare expected artifact types accurately.

### 6. Global single write window with fail-closed validation
- **Decision:** reads run concurrently under shared read locks. Writes require
  a RUNNING task with `allow_state_change=true`, valid lease, and an APPROVED/
  active patch for patch tasks. `Orchestrator.request_write_window` grants
  exclusive write locks and one global active window (FIFO by priority, then
  submission order), with pending timeout (`VK_E_LOCK_TIMEOUT`) and TTL expiry.
  `CommandBus` requires `write_intent=true` and an installed validator; without
  a validator writes fail closed with `VK_E_WRITE_WINDOW`. `RuntimeAgent`
  auto-binds a session/active window for `execute_write` and VM host calls.
- **Why:** avoids write interleaving and lost updates; matches game-state
  safety requirements; makes every write attributable to one task/ai/window.
- **Trade-off:** no parallel writes; wait queues can time out under contention.
  Writes are executable only after a lease/window dance, which is intentional.

### 7. Snapshot-first hotpatch with deterministic rollback
- **Decision:** every writable patch follows `DISCOVERED → ANALYZED → PROPOSED
  → APPROVED → SNAPSHOTTED → APPLIED → VERIFYING → SUCCEEDED` (or
  `ROLLED_BACK`/`FAILED`). Discovery requires a valid `matrix_item_id` and at
  least one existing evidence artifact. Analyze records original/patched
  values, preconditions, a non-empty verification plan, rollback plan and a
  canonical descriptor hash. Apply evaluates preconditions, captures a minimal
  scoped snapshot (in-memory by default; optional bounded compressed spill at
  128 KiB default), then mutates only `RuntimeKernel` state/memory/vtables/
  hooks/interceptors or starts a dedicated sandboxed script VM. Apply failures
  restore the snapshot immediately; verification failures auto-rollback;
  re-apply of the same descriptor hash is idempotent; rollback is idempotent
  when already rolled back. Ledger export/import is terminal and never replays
  patches across sessions.
- **Why:** reversible, evidence-backed changes; patch provenance tied to the
  usage matrix; no irrecoverable partial mutation.
- **Trade-off:** patches are in-memory only and disappear on process exit;
  snapshots are bounded and may spill only within DiskGuard limits; full-memory
  dumps are always denied. Real engine vtable/function patching is intentionally
  not performed by this repository.

### 8. Bounded DiskGuard as the only persistence layer
- **Decision:** `DiskGuard` defaults to an 8 MiB total budget split across
  artifacts (3 MiB), traces (2 MiB), snapshots (1 MiB), logs (1 MiB) and ledger
  (512 KiB), with per-item caps (artifact/trace 512 KiB, snapshot 128 KiB, log
  file 128 KiB, 3 log generations), 7-day retention, gzip compression by
  default, oldest-first rotation, path containment and explicit full-dump
  denial (`VK_E_FULL_DUMP_DENIED`). Artifacts store only logical
  `artifact://`/`snapshot://` URIs.
- **Why:** prevents unbounded disk use, accidental game/install writes and
  full-memory exfiltration/dumps; artifacts stay verifiable by sha256.
- **Trade-off:** rotation can remove older artifacts, causing verification/
  read failures (`missing_on_disk` / `VK_E_ARTIFACT_NOT_FOUND`); DiskGuard is
  not a durable long-term store. Category sum must not exceed total budget.

### 9. No native game injection and no install-directory writes
- **Decision:** ViceKit never injects into a game process, never launches the
  game, never modifies/copies game files or launcher install dirs. Discovery is
  read-only (Windows `Win32_Process` query via hidden PowerShell, bounded config/
  log reads). `InstallDirGuard` rejects writes inside install/game/data/cache
  roots and blocks copies from/to game-like paths. A live attach is possible
  only via an authorized external endpoint configured through
  `VICEKIT_BRIDGE_ENDPOINT` and detected running game process; `LiveBridge` is a
  TCP JSON-lines client (optional bearer token from `VICEKIT_BRIDGE_TOKEN` sent
  only in the attach handshake, never logged or included in errors).
- **Why:** safety, terms-of-service/anti-cheat caution, auditable read-only
  discovery and explicit user authorization for any live connection.
- **Trade-off:** without an external bridge endpoint, live attach is
  unavailable (SKIPPED/BLOCKED, smoke overall `PARTIAL`). Real game behavior is
  out of reach of the harness.

### 10. No proxy in the runtime
- **Decision:** ViceKit runtime, CLI and tests do not route through an HTTP
  proxy or require a local proxy endpoint; there are no hardcoded proxy
  addresses/ports. Network use is limited to the exact authorized TCP bridge
  endpoint and release tooling's explicit GitHub API calls when publishing/
  verifying.
- **Why:** removes an implicit dependency and avoids leaking traffic through
  a local proxy; keeps the trust boundary explicit.
- **Trade-off:** live operations require direct connectivity to the configured
  endpoint.

### 11. Language-neutral proto3 contracts + dependency-free JSON codec/schemas
- **Decision:** `protocols/*.proto` define canonical wire shapes; the Node
  reference implements matching snake_case JSON-lines codecs and validators in
  `core/protocol/codec.js`, plus a small dependency-free JSON Schema 2020-12
  subset validator in `core/schema/validator.js`.
- **Why:** no runtime dependencies, easy embedding in another language/
  transport, and field names are test-verified against `.proto` files.
- **Trade-off:** no gRPC server/transport is implemented in this repository;
  the protos are language-neutral contracts while Node uses JSON lines/in-process
  calls. The schema validator intentionally supports only the keywords used.

### 12. Governance: roles, approval gate, matrix traceability
- **Decision:** six role definitions (`agents/planner`, `observer`, `analyzer`,
  `builder`, `verifier`, `reviewer`) declare permissions, protocol methods,
  forbidden actions, state machines and SA mapping. Writable patches require a
  valid matrix item, evidence artifact, approval by the Orchestrator gateway
  while the owning task is RUNNING, and verification. Uncovered items must
  carry reasons; P0/P1 items cannot be uncovered; every public API must map to
  a matrix item.
- **Why:** produces evidence-backed, reviewable automation instead of
  speculative patching.
- **Trade-off:** more steps and artifacts per change; approval is a policy
  decision, not cryptographically authenticated by itself.

## Implementation phase map (Phase 1–9)

The repository is organized in nine implementation layers; this is a map of the
implemented modules to phases, not a claim of a separate project roadmap.

| Phase | Scope | Implemented by |
|---|---|---|
| 1 | Foundations: errors, utilities, schemas, protocol codecs | `core/errors.js`, `core/util.js`, `core/schema/validator.js`, `core/protocol/codec.js`, `sdk/schema/` |
| 2 | In-process runtime kernel and six simulated kits | `core/runtime/kernel.js`, `kits/{phone,camera,vehicle,texture,character,npc}/index.js` |
| 3 | Session observability and command gateway | `core/session/event-bus.js`, `audit-log.js`, `core/command-bus/command-bus.js` |
| 4 | Multi-worker orchestration | `core/orchestrator/orchestrator.js`, `core/runtime/runtime-agent.js` |
| 5 | Dynamic analysis and bounded disk output | `core/analysis/probe-registry.js`, `artifact-store.js`, `statistics.js`, `core/disk-guard/index.js` |
| 6 | Snapshot-first hotpatch engine | `core/hotpatch/manager.js`, `snapshot-store.js` |
| 7 | Sandboxed Luau execution, SDK and mod loader | `core/vm/luau-process-vm.js`, `core/vm/native/`, `core/sandbox/sdk-loader.js`, `core/loader/`, `sdk/luau/` |
| 8 | Compatibility-launcher discovery, bridge and smoke | `core/launcher-adapter/`, `core/bridge/index.js`, `core/platform/paths.js` |
| 9 | Tooling, usage matrix, examples, tests, docs and release | `tools/`, `examples/`, `tests/`, `docs/`, `agents/`, `protocols/` |

## Data flows

### Read flow

```
Worker / VM
  -> RuntimeAgent.execute_read (session lookup)
  -> CommandBus.envelope (session/task/ai/permissions/trace/read_version)
  -> handler lookup
  -> permission check against handler permission
  -> idempotency lookup (session:task:ai:key)
  -> read_version check (scalar or {kit:version})
  -> RuntimeKernel.call(method, args)
       -> kit handler with ctx (state/version/cfg/mutate/emit/metric)
       -> interceptors (api_intercept patches, kit/method)
  -> deepClone(result)
  -> output {ok, command_id, method, kit, kind, value,
             resource_version, read_version, trace_id}
  -> AuditLog.append + EventBus.publish('command.completed')
  -> return to worker
```

Reads never require a write window. They are shared-lock safe and can proceed
in parallel. A stale `read_version` fails with `VK_E_READ_VERSION`.

### Write flow

```
Orchestrator: task RUNNING + valid lease + allow_state_change=true
  (+ APPROVED/active patch for non-read-only patch_type tasks)
  -> request_write_window(task, resources, timeout, ttl)
       -> pending queue (priority, submission order)
       -> acquire exclusive write locks
       -> single global activeWindow (opened_at, expires_at)
  -> session write_window_id (or auto-bind matching task/ai)
Worker / VM
  -> RuntimeAgent.execute_write(write_intent=true)
  -> CommandBus envelope
  -> permission check
  -> idempotency check
  -> read_version check
  -> serialized write chain (one write at a time)
       -> require write_intent=true
       -> require installed write-window validator (fail-closed)
       -> Orchestrator._validateWriteWindow(active window, task, ai, kit,
                                             RUNNING task, valid lease)
       -> RuntimeKernel.call(method, args)
            -> handler ctx.mutate(state) -> version + 1
            -> EventBus resource.changed -> resource.updated
            -> probes/metrics emit
       -> deepClone(result)
       -> AuditLog command:<method> + EventBus resource.updated
  -> release_write_window(window_id)
       -> drop exclusive locks, clear active window
       -> pump next pending window
```

If the window expires, task/lease becomes invalid, or the task is aborted, the
window is swept/closed and its write locks are released. Audit records include
`rollback_point: write_window:<id>`.

### Hotpatch closed loop

```
SA-1 probes/artifacts (evidence)
  -> ArtifactStore.writeArtifact(evidence artifact(s))
  -> HotpatchManager.discover(
       target.kit, writable patch_type,
       matrix_item_id (valid for kit),
       evidence_artifact_ids (existing))
     [DISCOVERED]
  -> analyze(original, patched, preconditions, verification_plan >=1,
             rollback_plan, disk_budget, idempotency_key)
     [ANALYZED, descriptor hash computed]
  -> propose(proposed_by)                         [PROPOSED]
  -> Orchestrator.approve_patch / reject_patch    [APPROVED | FAILED]
  -> Orchestrator.request_write_window            [active global window]
  -> RuntimeAgent.apply_hotpatch
       -> active window matches task/ai and covers target.kit
       -> idempotent if active state and applied_hash == hash
       -> preconditions checked (kernel.evalPrecondition)
       -> SnapshotStore.create(minimal scoped snapshot, optional bounded spill)
                                                [SNAPSHOTTED]
       -> apply mechanism (config_hot / function_hook / memory_bytes /
                           vtable / api_intercept / script_inject)
            on failure: restore snapshot immediately -> [FAILED]
                                                [APPLIED]
  -> RuntimeAgent.verify_hotpatch(passed, metrics, checks, errors)
       -> evaluate verification_plan               [VERIFYING]
       -> pass                                      [SUCCEEDED]
       -> fail -> HotpatchManager.rollback          [ROLLED_BACK]
  -> RuntimeAgent.revert_hotpatch / hotUnload / Orchestrator.rollback
       -> restore snapshot, remove interceptors/handlers/hooks/script VM
       -> idempotent if already ROLLED_BACK        [ROLLED_BACK]
  -> recoverAfterCrash / endSession: roll back active patches in reverse order
  -> exportLedger (all ROLLED_BACK, active=false, replay_blocked=true)
     / importLedger (terminal, replayed=0)
```

### SA-1 to SA-4 orchestration flow

```
Planner submits DAG (submit_task):
  SA-1 observer  (read-only,  deps: none)
     expected: trace / hot_paths / baseline / event_sequence
       |
       v  READY when deps SUCCEEDED + checkpoint + artifacts verify
          + resource versions match read_resources
  SA-2 analyzer  (read-only,  deps: SA-1)
     consumes SA-1 artifacts; produces diff_report / patch_description /
     evidence; discovers/analyzes/proposes patch (targets SA-3 work)
       |
       v
  SA-3 builder   (write allowed, deps: SA-2, allow_state_change=true)
     consumes SA-2 artifacts; approval gate; write window; apply; verify;
     checkpoint; complete
       |
       v
  SA-4 verifier + reviewer (read-only, deps: SA-3)
     verifier: read post-patch state, VerifyHotpatch, regression artifact,
               rollback decision
     reviewer: audit descriptor/evidence/audit ledger, recommend/rollback
       |
       v
  Orchestrator.rollback(patch_id or task_id) / revert_hotpatch at end
```

Every transition emits events (`task.status`, `task.started`, `task.succeeded`,
`write_window.*`, `patch.*`, `hotpatch.*`, `checkpoint.committed`,
`artifact.consumed`, `orchestrator.deadlock`, etc.) and appends audit entries.

## Failure modes and recovery

| Failure | Detection | Recovery / behavior |
|---|---|---|
| Permission missing | CommandBus check before idempotency; RuntimeAgent check | `VK_E_PERMISSION`; audited `denied`, `command.denied` event; no mutation. |
| Stale read version | `read_version` scalar/map mismatch | `VK_E_READ_VERSION`; caller must re-read. |
| Write without window / no validator | `write_intent`/validator check | Fail closed `VK_E_WRITE_WINDOW`. |
| Duplicate command | Idempotency key lookup | Returns first result/promise (`replayed` audit); failed entries removed for retry. |
| Queued write timeout | Timeout timer cancels queued task | `VK_E_TIMEOUT`; later execution throws timeout without mutating. |
| Lease expiry / release / deadline | Sweep/tick or explicit call | Running task aborts (`TIMED_OUT`/`FAILED`), locks/window released, task patches rolled back in reverse, downstream handled per policy. |
| Deadlock in wait-for graph | DFS cycle detection in sweep/window pump | Lowest-priority (highest numeric, newest tiebreak) victim cancelled with `VK_E_DEADLOCK_VICTIM`; locks/window released. |
| Failed dependency / drift | `_recomputeTask` checks status/checkpoint/artifact/version | Downstream stays `BLOCKED` with reasons; no start. |
| Missing artifact consumption | `complete_task` compares inputs vs consumed | `VK_E_DEPENDENCY_CONSUME`; task cannot complete. |
| Checkpoint missing expected artifact / hash mismatch | `commit_checkpoint` verifies store/hash/types | `VK_E_CHECKPOINT`/`VK_E_ARTIFACT_HASH`; fix or fail. |
| Patch preconditions fail | `evalPrecondition` before snapshot | Patch `FAILED` with `VK_E_PATCH_PRECONDITION`; no mutation. |
| Snapshot denied/oversized | SnapshotStore checks spill cap/disk guard | Patch `FAILED`; no mutation; `VK_E_SNAPSHOT_DENIED`/`VK_E_FULL_DUMP_DENIED`. |
| Apply failure mid-way | try/catch around kernel mutation | `_restoreKernel` restores snapshot immediately, patch `FAILED`; best-effort restore failure recorded. |
| Verification failure | `_evalVerification` failures | Automatic rollback to pre-apply snapshot, returns `rolledBack:true`, patch `ROLLED_BACK`. |
| Rollback without snapshot | State/snapshot check | `VK_E_PATCH_STATE` / `VK_E_ROLLBACK`; must fail task rather than hand-edit. |
| Crash / session end | `recoverAfterCrash`/`endSession` | Active patches rolled back in reverse; ledger import never replays; stale memory patches vanish with process. |
| Artifact rotated/removed or tampered | `verifyArtifact`/`readArtifact` | `valid:false` / `VK_E_ARTIFACT_HASH` / `VK_E_ARTIFACT_NOT_FOUND`; downstream blocked. |
| Disk budget exhausted | DiskGuard eviction/write checks | Old files rotated; if nothing can rotate -> `VK_E_DISK_BUDGET`. |
| VM timeout / child exit / memory / budget | Parent timer, exit handler, host allocator/interrupt | `VK_E_VM_TIMEOUT`/`VK_E_VM_PROTOCOL`/`VK_E_VM_MEMORY`/`VK_E_VM_BUDGET`; child killed on timeout; loader destroys VM and detaches session on load failure. |
| Package traversal/symlink/native/CRC/bomb/size | Defensive ZIP/manifest/entry checks | `VK_E_PKG_*` before extraction or load; native magic/extensions denied. |
| Live bridge absent/timeout/bad response | Discovery `attachable` check, socket timers, JSON/protocol validation | `VK_E_BRIDGE_UNAVAILABLE`/`VK_E_TIMEOUT`/`VK_E_PROTOCOL`; smoke reports `SKIPPED`/`FAIL`; socket destroyed. |
| Full-memory dump request | RuntimeAgent + DiskGuard scope checks | Always `VK_E_FULL_DUMP_DENIED`; never serialized. |
| Docs/security regressions | `tools/docs/check.js` | Fails on missing docs/API names/forbidden patterns; release verifier also scans source zip. |

## Threat model

### Assets
- Integrity and availability of the game/runtime state and simulated kit state.
- Launcher/game install directories, saves, configs, and user files.
- Bounded host disk space (8 MiB default) and host CPU/memory.
- Audit/event evidence, artifact/snapshot integrity and patch provenance.
- Bridge endpoint/token credentials and privacy of environment configuration.
- Supply chain: vendored Luau, native host binary, schemas/protocols, release
  assets.

### Adversaries and abuse cases
- **Untrusted mod scripts:** attempt filesystem/process/network access, memory
  exhaustion, infinite loops, permission escalation, unauthorized writes,
  self-replicating packages or native payloads.
- **Compromised or buggy AI worker:** requests writes outside its task/window,
  replays commands, reads stale versions, manipulates artifacts/patches, tries
  to bypass approval or exceed disk budgets.
- **Malicious package:** path traversal, symlinks, zip bombs, duplicate/unlisted
  entries, native executables or magic-disguised binaries, oversized entries,
  invalid manifest permissions.
- **Hostile network/bridge peer:** spoofed/invalid responses, oversized
  responses, request injection/timeout abuse, token leakage.
- **Local environment threats:** untrusted local processes reading env/data,
  accidental writes into game/launcher directories, game updates/drift.

### Mitigations in code
- **Least privilege:** mod manifest permissions intersected with caller grants;
  session permissions fixed at attach; every command re-checks handler
  permission; admin permissions separated in `adminPermissions()`.
- **Fail-closed writes:** no validator/no window/no write intent => reject;
  single active global window; exclusive write locks; lease/heartbeat/expiry;
  RUNNING task and `allow_state_change=true` required; patch approval required
  for patch tasks.
- **Sandbox isolation:** one native process per VM, stripped capability globals,
  allow-listed libraries, custom allocator ceiling, interrupt instruction
  budget, wall-clock kill, bounded logs, parent-side host router enforcement.
- **Package defense in depth:** strict name/entry validation, symlink/special
  file rejection, CRC/size/ratio/bomb checks, native extension + magic
  denylist, manifest/schema validation, hash verification, guarded extraction
  with `InstallDirGuard`.
- **No game-file modification:** discovery is read-only; no injection/launch;
  `InstallDirGuard` blocks writes and copies to/from install/game roots;
  game-like copy destinations/sources rejected; `wroteToInstall:false` in smoke.
- **Bounded persistence:** 8 MiB DiskGuard budget, per-category/per-item caps,
  gzip, rotation, retention, path containment, full-memory/full-dump denial,
  logical `artifact://`/`snapshot://` URIs instead of host paths.
- **Integrity/audit:** canonical JSON + sha256 artifacts and patch descriptor
  hashes, audit ledger with who/when/resource/action/permission/result/rollback
  point/disk bytes, monotonic event cursors, optional `trace_id`.
- **Hotpatch safety:** matrix item + evidence artifact mandatory, preconditions,
  minimal scoped snapshot before apply, auto-restore on apply failure, auto-
  rollback on verification failure, idempotent apply/rollback, terminal ledger
  import with replay blocked.
- **Bridge hygiene:** endpoint from env only, `tcp://` only, optional bearer
  token sent only in attach params and never logged/errored, connection/request
  timeouts, max buffer 4 MiB, strict JSON-line matching by id.
- **Supply chain/release checks:** source release excludes native binaries/build
  outputs, scans for PE/ELF magic and forbidden text, verifies checksums;
  `docs/check.js` scans repository text for forbidden secrets/endpoints/paths.

### Residual risks / trust boundaries
- The Node parent, `RuntimeAgent`, `CommandBus`, `Orchestrator`, native host
  binary, SDK prelude and vendored Luau are trusted computing base. A memory-
  safety bug or supply-chain compromise there defeats sandbox guarantees.
- The external bridge server is trusted once authorized; ViceKit cannot verify
  game-side behavior or anti-cheat/DRM interactions. Live attach is BLOCKED/
  SKIPPED without a running game and authorized endpoint.
- Worker approval/role enforcement is policy-level (permissions/commands), not
  cryptographic identity; compromised host processes can read env vars/audit in
  memory. Token handling avoids logs/errors but local env compromise remains.
- In-memory audit/event/artifact metadata is bounded and lost on process exit;
  rotated artifacts can invalidate older checkpoints (fail-closed, not silent).
- Real game/launcher version drift, GPU driver defects, hardware/IME/audio edge
  cases and anti-cheat behavior are not simulated or covered.

## Current status and limitations

- **Implemented and exercised on the harness:** core runtime, six simulated
  kits, command bus, orchestrator, probes/artifacts, hotpatch manager/snapshot
  store, native Luau 0.751 host + SDK + mod loader, launcher discovery/guards,
  LiveBridge protocol client (unit-tested against fake local TCP fixtures),
  CLI/tooling, JSON schemas/proto codec and data-driven usage-matrix tests.
- **Real live attach was NOT executed on this machine:** no GTA VI game process
  is running and no authorized `VICEKIT_BRIDGE_ENDPOINT` is configured. Live
  in-game hotpatch application, real renderer/GPU/DPI/HDR, controller/IME/
  audio/texture upload, engine physics/animation/navmesh and anti-cheat checks
  are therefore **manual or uncovered**, and live tests are **SKIPPED/BLOCKED**,
  never reported as PASS.
- **Larp-City is NOT_INSTALLED on this machine:** real-instance tests are
  skipped (smoke overall is `PARTIAL` when discovery/guard pass but live attach
  is skipped). The harness supports `Larp-City`/`larp-series-s` profile labels
  for compatibility behavior tests without copying any game.
- **Coverage is not 100%:** current matrix totals (see `coverage-report.md`):
  675 items = 548 automated + 74 manual + 53 uncovered; P0=186, P1=357, P2=132;
  all 130 public kit APIs are mapped at least once. Passing/failing test counts
  are recorded in `docs/test-report.md` from the actual `node --test` run.
- **Tooling note:** `tools/docs/check.js` enforces required docs, API method
  presence, matrix links, forbidden-pattern scanning and `.gitignore` entries.
  Remaining failures (if any) are reported by that tool; see its output.
