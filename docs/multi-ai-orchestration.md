# ViceKit Multi-AI Orchestration

ViceKit's orchestration model is **one game process + one Runtime Agent + many
AI workers + one Orchestrator**. Workers never touch kernel memory or handlers
directly: reads/writes go through `CommandBus`, probes through `ProbeRegistry`,
patches through `HotpatchManager`, and scheduling/approval/checkpointing through
`Orchestrator`.

On a developer machine the primary live target is the single instance created by
the Vodaka launcher; Larp-City is reserved for compatibility smoke and never
gets a second copy of the game. The same orchestration model runs unchanged on
the deterministic harness used by the automated tests and demos.

Implementation: `core/orchestrator/orchestrator.js`,
`core/runtime/runtime-agent.js`, `core/command-bus/command-bus.js`,
`core/session/event-bus.js`, `core/session/audit-log.js`; wire contracts:
`protocols/orchestrator.proto`, `protocols/runtime-agent.proto`,
`protocols/hotpatch.proto`, `protocols/events.proto`; role definitions:
`agents/<role>/role.json` and `README.md`; JSON-lines codec:
`core/protocol/codec.js`.

## 1. Architecture invariants

- Exactly one game instance (`GameRuntime`) and one `RuntimeAgent` per process.
  All workers/scripts share that agent; there is no second kernel.
- Reads may run in parallel under shared read locks (multiple tasks can hold
  read locks on the same resource as long as no other task holds its write
  lock).
- Writes are globally serialised through one active write window and exclusive
  write locks on the window's resources.
- Dependency-ordered pipeline: `SA-1` observer → `SA-2` analyzer → `SA-3`
  builder → `SA-4` verifier/reviewer (generalised to any acyclic task DAG).
- Every command is permission-checked, version-checked when `read_version` is
  supplied, idempotent by `idempotency_key`, audited and emitted as an event.
- Leases expire unless heartbeated; expiry aborts the task, releases its
  locks/window and rolls back its applied patches.
- A task starts only when every dependency is `SUCCEEDED` with a verified
  checkpoint, valid artifacts and no upstream resource-version drift on its read
  resources.
- Downstream tasks must consume upstream artifacts before completion.
- Rollback restores task patches from their pre-apply snapshots; no patch is
  replayed across sessions.

## 2. Roles and permissions

Role definitions live in `agents/<role>/role.json` with companion `README.md`.
The permission array in `role.json` is the role's default least-privilege set;
task declarations supply the actual `permissions` attached to a worker session
(and the runtime enforces session permissions, `allow_state_change`, write
windows and leases independently). `can_write_game_state` indicates whether the
role is ever intended to apply forward state/patch changes.

| Role | Default permissions (`role.json`) | `can_write_game_state` | Mission / outputs |
| --- | --- | --- | --- |
| `planner` | `orchestrator.submit`, `orchestrator.control`, `artifact.read` | `false` | Decompose objectives into dependency-ordered tasks, declare resources/permissions/expected artifacts; never acquires leases/windows or touches game state |
| `observer` | `analysis.probe`, `artifact.write`, `artifact.read`, `phone.read`, `camera.read`, `vehicle.read`, `texture.read`, `character.read`, `npc.read` | `false` | SA-1 dynamic discovery: read-only state + bounded probes; publishes `baseline`, `trace`, `event_sequence` artifacts |
| `analyzer` | `artifact.read`, `artifact.write`, `analysis.probe` | `false` | SA-2 offline analysis: consumes SA-1 artifacts, builds call graphs/hot paths/state machines, writes `diff_report`, `patch_description`, evidence; never mutates runtime state |
| `builder` | `hotpatch.apply`, `artifact.read`, `artifact.write` | `true` | SA-3 patch construction: turns evidence-backed proposal into descriptor, obtains approval, opens write window, applies in-memory, commits checkpoint/hotpatch evidence |
| `verifier` | `hotpatch.verify`, `hotpatch.rollback`, `artifact.read`, `artifact.write` | `false` | SA-4 independent verification: runs declared verification plan with read-only observations/metrics, rolls back on failure; no forward writes |
| `reviewer` | `artifact.read`, `hotpatch.rollback` | `false` | SA-4 audit/risk review: read-only review of descriptors/evidence/audit/ledger, recommends approve/reject/rollback; rollback only restores snapshots |

Additional admin permissions used by orchestrator/runtime operations (not mod
manifest permissions): `orchestrator.submit`, `orchestrator.start`,
`orchestrator.control`, `orchestrator.complete`, `checkpoint.commit`,
`write.window`, `disk.admin`. When the orchestrator calls internal
`_validateWriteWindow` it does so directly; worker sessions still need the
relevant hotpatch/kit permissions for `RuntimeAgent` calls.

Role forbidden actions (from `role.json`) include forward writes/window requests
for planner/observer/analyzer/verifier/reviewer, applying unapproved patches or
writing without a window for builder, patches without matrix/evidence, full
memory dumps, modifying game files, copying into game directories and
cross-session replay.

## 3. Tasks, DAG, statuses, readiness, drift and artifact consumption

### Task declaration

`Orchestrator.submit_task(declaration)` validates and stores a task. Fields
(mirroring `sdk/schema/task.schema.json` and
`protocols/orchestrator.proto TaskDeclaration`):

- `task_id` (unique; generated if absent; self-dependency rejected
  `VK_E_DEPENDENCY`), `ai_id` (default `unassigned`), `role` (default
  `observer`), `priority` (1..10, default 5; lower number is higher priority),
  `deadline` (ISO/epoch ms/null; invalid -> `VK_E_ARG`).
- `read_resources`, `write_resources` (arrays, deduplicated; resources may be
  scoped like `camera:ui`; kit is the part before `:`).
- `dependencies` (upstream task ids).
- `permissions` (session grants), `patch_type` (default `read_only_analysis`),
  `expected_artifacts`, `success_criteria`, `failure_criteria`,
  `rollback_strategy` (default `"none"`), `snapshot_scope`,
  `allow_state_change` (default `false`), `disk_budget` (defaults
  `{ max_artifact_bytes: 524288, max_total_bytes: 2097152 }`), `trace_id`.
- Task statuses (`TASK_STATUS`): `BLOCKED`, `READY`, `RUNNING`, `SUCCEEDED`,
  `FAILED`, `CANCELLED`, `TIMED_OUT`.

### Readiness

- A task with no dependencies starts `BLOCKED` then immediately `READY`.
- A task with dependencies stays `BLOCKED` until **every** dependency is
  `SUCCEEDED` and has a committed checkpoint. Reasons are recorded in
  `blocked_reasons`/`status_reason`, for example `waiting_dependency:<id>`,
  `missing_dependency:<id>`, `missing_checkpoint:<id>`,
  `dependency_failed:<id>`, `dependency_cancelled:<id>`,
  `dependency_timed_out:<id>`, `artifact_unavailable:<id>`,
  `upstream_version_drift:<kit>:<old>-><new>`.
- **Version drift:** for each task read resource, if the upstream checkpoint
  captured that kit's resource version and the current kernel version differs,
  the downstream task becomes `BLOCKED` with `upstream_version_drift` until the
  planner replans (the active `tick()` sweep and `start_task` recompute
  readiness).
- `start_task(task_id, { ai_id?, lease_ttl_ms?, lease_id? })`:
  - refuses non-`READY` (`VK_E_TASK_STATE`) and `BLOCKED` (`VK_E_TASK_BLOCKED`
    with reasons);
  - checks assigned `ai_id` match (`unassigned` accepts any);
  - revalidates checkpoints/artifacts/versions;
  - checks read locks are not write-locked by another task
    (`VK_E_LOCK_TIMEOUT`);
  - acquires a lease (or validates a supplied `lease_id` for the task/AI), sets
    `status: RUNNING`, captures `started_at`, `context_cursor`
    (`eventBus.getCursor()`), binds `input_artifacts` from every dependency
    checkpoint (`{ artifact_id, from_task, type, hash }`),
    `upstream_checkpoint_ids`, `read_versions` (`resource -> kernel version`),
    takes shared read locks on `read_resources`, records `priority_order`, and
    audits/emits `task.started`. Returns the task view including
    `input_artifacts` and `checkpoint`.

### Artifacts and checkpoints

- `consume_artifact(task_id, artifact_id)`: task must be `RUNNING`; the
  artifact must be an upstream input of the task (`VK_E_DEPENDENCY_CONSUME`
  otherwise); it must verify (`VK_E_ARTIFACT_HASH` on mismatch) and be readable
  now (`VK_E_ARTIFACT_NOT_FOUND` if rotated/removed); appends to
  `consumed_artifacts`, audits and emits `artifact.consumed`.
- `commit_checkpoint(task_id, { artifact_ids, cursor?, resource_versions?,
  summary? })`: task must be `RUNNING`; every artifact id must exist
  (`VK_E_ARTIFACT_NOT_FOUND`), verify (`VK_E_ARTIFACT_HASH`) and include every
  type in `expected_artifacts` (missing -> `VK_E_CHECKPOINT`); task must still
  hold read locks; builds checkpoint with unique `checkpoint_id` (`cp_...`),
  `task_id`, `ai_id`, `artifact_ids`, `cursor` (current event cursor unless
  overridden), `resource_versions` (kernel versions unless overridden),
  `read_versions`, `summary`, `verified: false`, `created_at`; audits/emits
  `checkpoint.committed`.
- `complete_task(task_id, { artifact_ids?, verification?, summary? })`: sweeps
  timers; task must be `RUNNING` and lease valid (`VK_E_LEASE_EXPIRED`
  otherwise); **every** input artifact from upstream checkpoints must have been
  consumed (`VK_E_DEPENDENCY_CONSUME`); an explicit verification object with
  `passed === true` is required (no implicit pass; otherwise `VK_E_CHECKPOINT`);
  commits a checkpoint if none exists (recording the kernel's authoritative
  resource versions); marks it verified with verification/timestamp;
  releases task resources (pending windows rejected/removed, active window
  closed, locks and lease released); sets `SUCCEEDED`; audits/emits
  `task.succeeded`; recomputes downstream readiness and pumps queued windows.

## 4. CommandEnvelope

`CommandBus.normalizeEnvelope` fills and `core/protocol/codec.js`
`normalizeCommandEnvelope` validates the wire envelope
(`protocols/orchestrator.proto CommandEnvelope`). Fields:

| Field | Default / meaning |
| --- | --- |
| `session_id` | Session that originated the command (or null) |
| `task_id` | Owning task id (or null) |
| `ai_id` | Worker identity (`envelope.ai_id ?? envelope.who ?? "anonymous"`) |
| `role` | Worker role (default `"script"`) |
| `command_id` | Unique `cmd_...` id (generated if absent) |
| `idempotency_key` | Defaults to `command_id`; duplicate scoped key returns first result |
| `method` | Required API method, e.g. `phone.renderFrame` |
| `kit` | Resource kit namespace |
| `args` | Object argument table (default `{}`) |
| `resource_set` | Resources touched; always includes `kit` (default `[kit]`) |
| `read_version` | `null`, integer version, or `{ kit: version }` map for consistency checks |
| `write_intent` | Defaults to `true` when the method kind is `write`, else `false`; write methods require `true` |
| `patch_type` | Patch type or `"state_write"`; empty/null if none |
| `timeout_ms` | Positive timeout, default handler timeout or 2000 ms |
| `priority` | 1..10, default 5 (lower is higher) |
| `permissions` | Session grants checked against the method's required permission |
| `trace_id` | Correlation id (`trc_...` generated if absent) |
| `disk_budget` | Optional bounded-output budget object |
| `write_window` | Active `window_id` for write commands (null for reads) |

Dispatch order: lookup method (`VK_E_NOT_FOUND`) → normalize → permission check
(`VK_E_PERMISSION`; audited/emitted `command.denied`) → idempotency lookup
(scoped `session:task:ai:key`; replay audited; failed entries removed) →
`read_version` check (`VK_E_READ_VERSION`) → for writes, serialise on the
single write chain with timeout (`VK_E_TIMEOUT`, queued work cancelled), require
`write_intent`, require an installed write-window validator and an `{ ok: true }`
verdict (`VK_E_WRITE_WINDOW`) → kernel call → deep-cloned result → audit + event
(`resource.updated` for writes, `command.completed` for reads; failures emit
`command.failed`). Output: `{ ok, command_id, method, kit, kind, value,
resource_version, read_version, trace_id }`.

## 5. Leases, heartbeats and expiry

- `acquire_lease(ai_id, task_id, { ttl_ms = 30000 })` requires a non-terminal
  task in `READY`/`RUNNING` (`VK_E_TASK_STATE`/`VK_E_TASK_BLOCKED`); sweeps
  expired leases first; if the task has a valid lease held by another AI it
  throws `VK_E_CONFLICT`, if same AI returns the existing lease. Creates a lease
  with `acquired_at`, `expires_at = now + ttl_ms`, `last_heartbeat_at`,
  `heartbeats: 1`, `released_at: null`.
- `heartbeat(lease_id, { ai_id?, ttl_ms? })`: unknown lease ->
  `VK_E_LEASE_INVALID`; released -> `VK_E_LEASE_EXPIRED`; already expired
  `expires_at <= now` sweeps and throws `VK_E_LEASE_EXPIRED`; foreign `ai_id` ->
  `VK_E_LEASE_INVALID`; otherwise extends TTL/expiry, updates heartbeat count,
  audits `lease.heartbeat`.
- `release_lease(lease_id, { reason })`: releases; if it was the lease of a
  `RUNNING` task with that `lease_id`, that is an abort — the task is marked
  `FAILED` with `VK_E_LEASE_EXPIRED` and its patches are rolled back.
- Expiry sweep: leases with `expires_at <= now` are deleted, counted
  (`counters.leasesExpired`), audited `lease.expired`, emitted
  `lease.expired`; if attached to a `RUNNING` task, the task is aborted as
  `TIMED_OUT` with reason `lease_expired`, all its patches rolled back (in
  reverse) and its resources released. Sweeps run at the start of
  `start_task`/`request_write_window`, in `tick()`/`_sweep`, and on
  complete/abort paths. Task deadlines also cause `TIMED_OUT` with
  `deadline_exceeded` and rollback.

## 6. Resource locks, write window and queue

- **Read locks:** `readLocks: resource -> Set<task_id>`. `_canReadLock` fails
  if another task holds the resource's write lock; `start_task` takes shared
  read locks after readiness checks. Tasks hold read locks until completion or
  abort. A task may read without a lock only for resources it does not declare
  (normally tasks declare `read_resources`).
- **Write locks:** `writeLocks: resource -> task_id`. `_canWriteLocks` requires
  no other writer and no readers other than the requester. Write locks are
  acquired only when a write window is granted and released on window
  release/expiry/task end.
- **Requesting a window:**
  `request_write_window(task_id, resources?, { timeout_ms = 2000, lease_id?,
  ttl_ms = 5000 })`:
  - task must be `RUNNING`; `allow_state_change` must be `true`
    (`VK_E_APPROVAL_REQUIRED`); optional `lease_id` must match the task lease
    (`VK_E_LEASE_INVALID`); task lease must be valid (`VK_E_LEASE_EXPIRED`);
  - for non-`read_only_analysis` tasks, at least one patch for the task must be
    `APPROVED`/`SNAPSHOTTED`/`APPLIED`/`VERIFYING`/`SUCCEEDED`
    (`VK_E_APPROVAL_REQUIRED`);
  - resources default to `task.write_resources`; empty -> `VK_E_ARG`;
  - creates a pending request with generated `request_id`, a timer that rejects
    with `VK_E_LOCK_TIMEOUT` after `timeout_ms`, and queues by task priority
    then submission order (`priority_order`);
  - `_pumpWindows` sweeps expired windows, then grants to the first eligible
    request if no active window exists: task still `RUNNING`, lease valid, write
    locks available (else deadlock check/arbitration), takes write locks,
    creates `window_id`, sets `activeWindow` and `task.write_window_id`,
    records `windowsGranted`, audits/emits `write_window.granted`, resolves the
    request. Only one window is active globally.
- **Window lifetime/expiry:** active window has `expires_at = opened_at +
  ttl_ms`; sweep expires it if `now >= expires_at` or task not `RUNNING` or
  lease invalid, releasing write locks, clearing `activeWindow`, auditing
  `write_window.expire` and emitting `write_window.expired`.
- **Release:** `release_write_window(window_id, { reason })` releases write
  locks (read locks remain), clears active/task window, audits/emits
  `write_window.release`/`released`, and pumps the next request. If a task ends
  or aborts, its pending requests are rejected, its active window is closed
  (`write_window.closed`), its locks and lease are released.
- **Validation:** `_validateWriteWindow` returns `{ ok: false, reason }` unless
  an active window exists, `windowId` matches, `taskId`/`aiId` match the
  window, `kit` is in `window.resources`, task is `RUNNING` and the lease is
  valid. `RuntimeAgent.execute_write` auto-binds `session.write_window_id` or
  the active window matching the session `task_id`/`ai_id` when none is bound.
- **Status query:** `get_status()` (no args) returns `tasks`, `counts`,
  `counters` (`submitted`, `succeeded`, `failed`, `cancelled`, `timedOut`,
  `deadlocks`, `windowsGranted`, `leasesExpired`), `active_window`,
  `pending_windows`, `locks` (`read`/`write`), `leases`, `checkpoints`,
  `wait_graph`, `cursor`. `get_status(task_id)` returns `{ task, checkpoint,
  patches, lease, write_window }`.

## 7. Deadlock detection and victim selection

`get_wait_graph()` builds directed task-to-task edges:

- For every unsettled pending window request: edge from requester to the
  current writer of each requested resource, and to every other reader holding
  a read lock on those resources.
- For every task holding a read lock on a resource that currently has a writer:
  edge from reader to writer.

`detect_deadlock()` runs colour-marked DFS (0 unvisited, 1 visiting, 2 done)
with a stack; encountering a visiting node returns the cycle slice closed with
the repeated node, otherwise `null`.

`_resolveDeadlock(cycle)`:

1. Deduplicate cycle tasks.
2. Sort by lowest priority = highest numeric `priority`, tie-break newest
   submission (`priority_order` descending), tie-break lexicographic task id
   descending.
3. Select the first as victim; increment `counters.deadlocks`; publish
   `orchestrator.deadlock` with `{ cycle, victim }`; audit `deadlock.detected`
   (`result: victim_selected`).
4. Abort victim as `CANCELLED` with `failure.code = VK_E_DEADLOCK_VICTIM` and
   reason `deadlock_victim:<cycle>`, rolling back its patches and releasing its
   resources/window/pending requests; `cancelDownstream` is not set for
   deadlock arbitration.
5. `_sweep` repeats detection/arbitration up to 32 times, then pumps windows
   and recomputes readiness.

## 8. Failure handling and cascade

- `_abortTask(task, { status, code, reason, rollbackPatches, cancelDownstream
  })`: skips if already terminal; rolls back patches for the task in reverse
  order via `HotpatchManager.rollback` when they are `APPLIED`/`VERIFYING`/
  `SUCCEEDED`/`FAILED` with a snapshot; releases pending windows, active
  window, locks, and lease; sets terminal status/`finished_at`/`failure` and
  increments counters; audits (`task.fail`/`task.cancel`/`task.timeout`) and
  publishes `task.failed`/`task.cancelled`/`task.timed_out`; if
  `cancelDownstream` is true, recursively cancels non-terminal, non-`RUNNING`
  dependent tasks (`CANCELLED`, code `VK_E_DEPENDENCY`,
  `upstream_<status>:<id>`) and rolls back their patches; recomputes all
  readiness and pumps windows.
- `fail_task(task_id, { reason, code = VK_E_TASK_STATE, cancel_downstream =
  false })` awaits rollback completion and returns the task view;
  `cancel_task(task_id, { reason, cancel_downstream = true, code =
  VK_E_TASK_STATE })` defaults to cascading cancellation.
- A failed/cancelled/timed-out dependency keeps dependents `BLOCKED` with
  `dependency_*` reasons (unless cancelled via cascade).
- Patch failure paths roll back automatically: apply failure restores the
  pre-apply snapshot immediately (`FAILED`); verification failure calls
  rollback (`ROLLED_BACK`, `rolledBack: true`); lease expiry/deadline/abort
  rolls back patches owned by the task.
- `Orchestrator.rollback(id, { reason })`: if `id` is a patch id, rolls back
  that patch (`target: "patch"`); otherwise treats `id` as a task id and rolls
  back all its applied patches (`target: "task"`, per-patch results).
- Approval gateway: `approve_patch(patch_id, { approver, note })` requires the
  patch's owning task (if any) to be `RUNNING` (`VK_E_TASK_STATE`); both
  approve/reject are audited and published.

## 9. Audit trail and events

### AuditLog

Append-only entries (frozen objects, in-memory max 20000, optional sink). Shape:

```json
{
  "audit_id": "aud_...",
  "who": "builder-3",
  "role": "builder",
  "ai_id": "builder-3",
  "session_id": "sess_...",
  "task_id": "SA-3",
  "when": "2026-12-20T00:00:00.000Z",
  "resource": "phone",
  "action": "command:phone.renderFrame",
  "permission": "phone.read",
  "result": "ok",
  "rollback_point": "write_window:win_...",
  "disk_bytes": 0,
  "trace_id": "trc_...",
  "details": {}
}
```

Actions cover session attach/detach, commands (ok/denied/replayed/error),
probes, state reads, hotpatch transitions/apply/verify/rollback, snapshots,
artifacts, task submit/start/complete/fail/cancel/timeout, checkpoint commit,
artifact consume, lease heartbeat/expiry, write window grant/release/expire,
deadlock detected, patch approve/reject, orchestrator rollback. `query(filter)`
matches exact fields; `tail(n)` returns last entries; `count()` is total.
Audit sink failures never break execution.

### EventBus

Events have `{ event_id, topic, resource, version, payload, timestamp,
trace_id, cursor }` with a monotonically increasing `cursor` (retained max
5000). `publish(topic, { resource, version, payload, trace_id })`;
`subscribe(fn)` / `subscribe(topicPattern, fn, { fromCursor })` supports exact,
`prefix*` and `*` topics and replays retained events after `fromCursor`;
`eventsSince(cursor, { topic })`; `waitFor(topic|predicate, { timeoutMs,
fromCursor })`; `snapshot()`. Topics include `task.submitted`, `task.status`,
`task.started`, `task.succeeded`, `task.failed`, `task.cancelled`,
`task.timed_out`, `resource.updated`, `resource.changed`, `command.completed`,
`command.denied`, `command.failed`, `session.attached`/`detached`,
`probe.registered`/`unregistered`, `artifact.published`/`consumed`,
`checkpoint.committed`, `lease.expired`, `write_window.granted`/`released`/
`expired`/`closed`, `hotpatch.discovered`/`analyzed`/`proposed`/`approved`/
`rejected`/`applied`/`apply_idempotent`/`succeeded`/`failed`/`rolled_back`,
`patch.approved`/`rejected`, `snapshot.created`/`restored`,
`orchestrator.deadlock`, `orchestrator.rollback`, `mod.loaded`/`unloaded`.

Checkpoints capture the event `cursor` and resource versions so downstream
consumers can replay/inspect events since the checkpoint and detect drift.

## 10. Worked example: SA-1 → SA-2 → SA-3 → SA-4

Run it in the harness:

```powershell
node tools/vicekit-cli/bin/vicekit.js orchestrate demo
```

It mirrors `examples/scenarios.js` `runOrchestrationDemo()` against the
deterministic harness with the `phone` kit and instance `demo-orchestrator`.
All four tasks are submitted up front with `permissions: grantAllPermissions()`,
`allow_state_change` false for SA-1/SA-2/SA-4 and true for SA-3:

| Task | Role / AI | Dependencies | Read / write resources | patch_type | expected_artifacts | allow_state_change |
| --- | --- | --- | --- | --- | --- | --- |
| `SA-1` | observer / `observer-1` | none | read `phone` / write `[]` | `read_only_analysis` | `trace`, `hot_paths` | `false` |
| `SA-2` | analyzer / `analyzer-2` | `SA-1` | read `phone` / write `[]` | `read_only_analysis` | `diff_report`, `patch_description` | `false` |
| `SA-3` | builder / `builder-3` | `SA-2` | read `phone` / write `phone` | `config_hot` | `hotpatch_evidence`, `performance_metrics` | `true` |
| `SA-4` | verifier / `verifier-4` | `SA-3` | read `phone` / write `[]` | `read_only_analysis` | `diff_report` | `false` |

After submit: `SA-1` is `READY`, `SA-2`/`SA-3`/`SA-4` are `BLOCKED` (the demo
asserts `SA-2` is `BLOCKED`).

**SA-1 — observer capture (read-only).**

- `start_task('SA-1', { ai_id: 'observer-1', lease_ttl_ms: 30000 })`; attach
  session `s1` (`observer-1`, role observer, task SA-1, all grants).
- Register probe `phone.frame`, `sample_limit: 256`, task `SA-1`; set config
  override `phone.renderBudgetMs = 8` (baseline budget).
- Call `phone.renderFrame` with work `[12, 13, 11, 12, 14, 12, 12, 13]`; each
  sample captures `frame_ms: 8` (budget clamps), metric series `frame_ms` has 8
  values; `summarize` yields `count: 8, avg: 8, p95: 8`; `summarizeTask('SA-1')`
  yields probe hotpath metrics.
- Write `trace` artifact (probe id/point, samples, `frame_series`, resource
  versions `{phone: 1}`) and `hot_paths` artifact (hotpath summary, baseline,
  kernel `getCallStats()`).
- Unregister probe, `commit_checkpoint('SA-1', { artifact_ids: [trace, hot],
  summary: 'probe trace + hot paths' })`, `complete_task('SA-1', { verification:
  { passed: true, checks: { trace_published: true } } })`, detach `s1`.
  SA-2 becomes `READY`.

**SA-2 — analyzer proposals (read-only task, produces the patch candidate for
SA-3).**

- `start_task('SA-2', { ai_id: 'analyzer-2', lease_ttl_ms: 30000 })` returns
  `input_artifacts` (SA-1's trace + hot_paths). For each input call
  `consume_artifact('SA-2', artifact_id)`.
- Read the upstream trace artifact (`artifactStore.readArtifact`) and
  reconstruct baseline from `data.frame_series` (`summarize`).
- `hotpatchManager.discover({ task_id: 'SA-3', target: { kit: 'phone', key:
  'renderBudgetMs' }, patch_type: 'config_hot', matrix_item_id:
  'PHONE-HOTPATCH-001', evidence_artifact_ids: [traceArt, hotArt] })` — the
  proposal is owned by SA-3 (the builder task) but grounded in SA-1 evidence.
- `analyze(patch_id, { original: { value: 8 }, patched: { value: 4 },
  preconditions: [{ config: 'phone.renderBudgetMs', op: 'eq', value: 8 }],
  verification_plan: [{ type: 'metric_lte', metric: 'frame_ms', value: 4.5 },
  { type: 'custom', name: 'ui_correct' }], rollback_plan: { strategy:
  'snapshot_restore', snapshot_scope: ['phone'] }, description: 'SA-2 proposal:
  lower PhoneKit render budget 8ms -> 4ms based on SA-1 trace.',
  idempotency_key: 'sa2-phone-render-budget', disk_budget: { spill_snapshot:
  false, max_snapshot_bytes: 131072 } })`; then `propose(patch_id, { proposed_by:
  'analyzer-2' })` (state `PROPOSED`).
- Write `diff_report` artifact (baseline from upstream, expected frame 4,
  expected delta -50%, consumed inputs, proposal descriptor) and
  `patch_description` artifact (descriptor); commit checkpoint; complete with
  `checks: { evidence_linked: true }`; detach `s2`. SA-3 becomes `READY`.

**SA-3 — builder approves, opens window, applies and verifies.**

- `start_task('SA-3', { ai_id: 'builder-3', lease_ttl_ms: 30000 })`; attach
  session `s3` (`builder-3`, role builder, task SA-3, all grants); consume all
  input artifacts from SA-2.
- `orchestrator.approve_patch(patch_id, { approver: 'orchestrator-approver',
  note: 'SA-3 write window request' })` moves `PROPOSED` → `APPROVED`
  (SA-3 is `RUNNING`).
- `request_write_window('SA-3', ['phone'], { timeout_ms: 1000, ttl_ms: 10000
  })` grants the single active window; task lease is valid.
- `runtimeAgent.apply_hotpatch({ session_id: s3, patch_id })` takes the minimal
  snapshot (config overrides, phone resource, vtables, memory) → `SNAPSHOTTED`
  → applies config override → `APPLIED`. Calling `apply_hotpatch` a second time
  with the same descriptor hash returns `idempotent: true` without re-applying.
- Read `phone.renderFrame({ frameMs: 12 })` → `frame_ms: 4` (budget 4);
  candidate summary `{ count: 3, avg: 4, p95: 4 }` (from three repeated values).
- `verify_hotpatch({ session_id: s3, patch_id, passed: true, metrics: {
  frame_ms: 4 }, checks: { ui_correct: true } })` evaluates `metric_lte` (4 <=
  4.5) and `custom ui_correct` → `SUCCEEDED`.
- Write `hotpatch_evidence` artifact (patch id, window, applied patch summary,
  idempotent replay, verification state) and `performance_metrics` artifact
  (frame, baseline, candidate); commit checkpoint; complete with `checks: {
  patch_verified: true, idempotent: true }`; detach `s3`. SA-4 becomes `READY`.

**SA-4 — verifier regression and Larp-City profile compatibility smoke.**

- `start_task('SA-4', { ai_id: 'verifier-4', lease_ttl_ms: 30000 })`; attach
  session `s4` (`verifier-4`, role verifier, task SA-4, all grants); consume
  all SA-3 input artifacts.
- Read `hotpatch_evidence` to confirm the patch/evidence chain; read
  `phone.renderFrame({ frameMs: 20 })` (patched budget 4 → `frame_ms: 4`) and
  `phone.getState()` (`ui.state`).
- Cross-profile compatibility smoke: create a separate harness with
  `kits: ['phone'], launcher: 'Larp-City', profile: 'larp-series-s',
  instance_id: 'demo-larp-cross'`; attach a verifier session; read
  `phone.getState` (`profile: 'larp-series-s'`, `power: 'off'`) and
  `phone.renderFrame({ frameMs: 12 })` (`frame_ms: 8`) → `render_ok: true`.
  **No game copy is made** (`cross_profile_used_copy: false`).
- Write `diff_report` artifact (`patched_frame`, `state_ui`, `larp_compat`,
  `evidence_seen: patch_id`, `regressions: liveFrame.frame_ms <= 8 ? 0 : 1`,
  consumed inputs); commit checkpoint; complete with `checks: { no_regression:
  true, compat_smoke: true }`; detach `s4`.

**Hot-unload and cleanup.** After all four tasks succeed, the demo calls
`orchestrator.rollback(patch_id, { reason: 'demo_end_of_session_hot_unload' })`
→ patch state `ROLLED_BACK`, restores the pre-apply snapshot
(`restored_versions: { phone: 1 }`), config override restored to 8; a reviewer
session reads `phone.renderFrame({ frameMs: 12 })` → `frame_ms: 8`.

**Expected output summary** (JSON):

```text
scenario: "SA-1->SA-2->SA-3->SA-4"
mode: "harness"
single_game_process: true
trace: [
  { step: "submit", states: { SA-1: "READY", SA-2: "BLOCKED", SA-3: "BLOCKED", SA-4: "BLOCKED" } },
  { step: "SA-1 complete", SA2: "READY" },
  { step: "SA-2 complete", SA3: "READY", patch_id: "pat_..." },
  { step: "SA-3 complete", SA4: "READY" }
]
final_states: { SA-1: "SUCCEEDED", SA-2: "SUCCEEDED", SA-3: "SUCCEEDED", SA-4: "SUCCEEDED" }
patch_history: ["DISCOVERED","ANALYZED","PROPOSED","APPROVED","SNAPSHOTTED","APPLIED","VERIFYING","SUCCEEDED","ROLLED_BACK"]
rollback: { state: "ROLLED_BACK", restored_versions: { phone: 1 }, frame_after_rollback: { frame_ms: 8, ... } }
larp_city_compat_smoke: { profile: "larp-series-s", power: "off", render_ok: true }
checkpoints: ["SA-1","SA-2","SA-3","SA-4"]
artifact_count: 7
audit_entries: 78 (actual count may vary by run)
event_cursor: 67 (actual count may vary by run)
disk: { usedBytes: ..., freeBytes: ..., categories: {...} }
cross_profile_used_copy: false
```

## 11. Protocol references

- `protocols/orchestrator.proto` — `Orchestrator` service RPCs
  (`SubmitTask`, `CancelTask`, `GetStatus`, `SubscribeEvents`, `AcquireLease`,
  `ReleaseLease`, `HeartbeatLease`, `RequestWriteWindow`,
  `ReleaseWriteWindow`, `CommitCheckpoint`, `Rollback`, `ApprovePatch`,
  `RejectPatch`, `ConsumeArtifact`, `StartTask`, `CompleteTask`, `FailTask`)
  and messages `TaskDeclaration`, `TaskView`, `TaskStatus`, `CommandEnvelope`,
  `Lease`, `WriteWindow`, `Checkpoint`, `Artifact`, `StatusResponse`, etc.
- `protocols/hotpatch.proto` — `PatchState`, `PatchType`, `PatchDescriptor`,
  `Snapshot`, discover/analyze/propose/apply/verify/rollback/ledger messages.
- `protocols/runtime-agent.proto` — session attach/detach, `ReadState`,
  `ExecuteRead`, `ExecuteWrite`, `RegisterProbe`/`UnregisterProbe`,
  `ApplyHotpatch`, `VerifyHotpatch`, `RevertHotpatch`, snapshot/restore, host
  call request/result contracts.
- `protocols/events.proto` — `Event`, `TaskEvent`, `ResourceUpdated`,
  `HotpatchEvent`, `ProbeSample`, `ArtifactEvent`, audit entry shape, event
  cursor semantics.
- `sdk/schema/task.schema.json`, `sdk/schema/patch.schema.json`,
  `sdk/schema/artifact.schema.json` — JSON schemas aligned with the manager
  and orchestrator fields.
- `core/protocol/codec.js` — dependency-free JSON-lines codec and validators
  (`normalizeCommandEnvelope`, `encodePatchDescriptor`/`decodePatchDescriptor`,
  artifact/event helpers) matching the snake_case wire names.
- Agent role definitions: `agents/planner/role.json`, `agents/observer/role.json`,
  `agents/analyzer/role.json`, `agents/builder/role.json`,
  `agents/verifier/role.json`, `agents/reviewer/role.json` (each with README).
