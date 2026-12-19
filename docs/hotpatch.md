# ViceKit In-Memory Hotpatch Orchestration

ViceKit hotpatches modify **in-memory RuntimeKernel state only**. They never
write to game files, launcher directories or config files on disk. Every patch
is evidence-gated, linked to a usage-matrix item, explicitly approved, applied
inside an active write window, snapshotted before apply, verified against a
declared plan, and deterministically rolled back on failure or hot-unload.

On a developer machine the default test target is the single instance created by
the Vodaka launcher; Larp-City is used only for compatibility smoke, never as a
second game copy. Automated examples apply and roll back against the
deterministic harness, which models the same lifecycle without touching a live
game process.

Implementation: `core/hotpatch/manager.js`, `core/hotpatch/snapshot-store.js`,
`core/orchestrator/orchestrator.js`, `core/runtime/runtime-agent.js`; wire
contract: `protocols/hotpatch.proto` and `sdk/schema/patch.schema.json`.

## 1. Closed loop and lifecycle states

Closed loop:

**Observe → Hypothesize → Probe → Collect → Baseline → Diff → Propose →
Approve → Window → Apply → Verify → Archive/Rollback**

Lifecycle states (`PATCH_STATES`, `PatchState` in the proto):

```text
DISCOVERED → ANALYZED → PROPOSED → APPROVED → SNAPSHOTTED → APPLIED → VERIFYING → SUCCEEDED
                                                                              ↘ ROLLED_BACK
                                                                              ↘ FAILED
```

Transitions:

| Method | From → To | Notes |
| --- | --- | --- |
| `discover(...)` | (none) → `DISCOVERED` | Requires target, writable type, matrix item, evidence artifacts |
| `analyze(patch_id, ...)` | `DISCOVERED` → `ANALYZED` | Stores original/patched/plans, computes descriptor hash |
| `propose(patch_id, ...)` | `ANALYZED` → `PROPOSED` | Records `proposed_by`/`proposed_at` |
| `approve_patch` / `approve` | `PROPOSED` → `APPROVED` | Orchestrator gateway requires owning task `RUNNING` |
| `reject_patch` / `reject` | `PROPOSED` → `FAILED` | Records rejection reason |
| `apply(patch_id, {windowId, taskId})` | `APPROVED` → `SNAPSHOTTED` → `APPLIED` | Requires active matching write window; snapshot first; idempotent for same hash while active |
| `verify(patch_id, ...)` | `APPLIED` → `VERIFYING` → `SUCCEEDED` or `ROLLED_BACK` | Failed verification triggers automatic rollback |
| `rollback(patch_id, reason)` / `revert_hotpatch` / `hotUnload` | `APPLIED`/`VERIFYING`/`SUCCEEDED` (or `FAILED` only when its automatic restore itself failed and a snapshot remains) → `ROLLED_BACK` | Restores pre-apply snapshot; idempotent if already rolled back |
| `recoverAfterCrash` / `endSession` | active → `ROLLED_BACK` | Rolls back active patches in reverse; never replays |

`apply` before approval fails `VK_E_PATCH_STATE`; a missing approval record fails
`VK_E_APPROVAL_REQUIRED`; preconditions failing on apply transition to `FAILED`
and throw `VK_E_PATCH_PRECONDITION`; apply/snapshot/verification failures are
recorded in `failure` and events.

## 2. Proposal and approval requirements

`discover` (HotpatchManager):

- `target` must be an object with non-empty `target.kit`.
- `patch_type` must be one of the writable types: `config_hot`,
  `function_hook`, `memory_bytes`, `vtable`, `api_intercept`, `script_inject`.
  `read_only_analysis` is accepted by tasks but rejected here.
- `matrix_item_id` is mandatory. If the manager is constructed with a
  `matrixRegistry` (as through `GameRuntime` in tests/tools when provided), the
  item must exist and its `kit` must equal `target.kit`. Missing/invalid item
  → `VK_E_PATCH_EVIDENCE`.
- `evidence_artifact_ids` must contain at least one ID that exists in the
  artifact store; missing/unknown evidence → `VK_E_PATCH_EVIDENCE`.
- Optional `patch_id`, `trace_id`, `permissions` (permissions used if
  `script_inject` creates its script VM session).

`analyze` requires:

- `verification_plan` non-empty array;
- `rollback_plan` object (typically `{ strategy: "snapshot_restore",
  snapshot_scope: ["phone"] }`);
- `preconditions` array;
- `original` and `patched` objects for the selected patch type;
- `description`, optional `disk_budget`, `idempotency_key` (defaults to
  `<kit>:<patch_type>:<matrix_item_id>`).

The descriptor `hash` is the SHA-256 of canonical JSON of
`{ task_id, target, patch_type, original, patched, preconditions,
verification_plan, rollback_plan, matrix_item_id, evidence_artifact_ids }`.
Re-proposing/changing those fields requires a new patch cycle.

Approval is an Orchestrator decision:

- `orchestrator.approve_patch(patch_id, { approver, note })` verifies that the
  owning task (if any) is `RUNNING`, then moves the patch to `APPROVED` and
  audits/emits `patch.approved`.
- `orchestrator.reject_patch(patch_id, { approver, reason })` calls reject and
  audits `patch.reject`.
- `approve`/`reject` directly on the manager also enforce the state machine;
  prefer the orchestrator gateway so task state is checked.

## 3. Descriptor format (real JSON example)

The example below is a `config_hot` descriptor for phone `renderBudgetMs`
8 → 4, linked to matrix item `PHONE-HOTPATCH-001` with one dynamic-analysis
evidence artifact. Hashes and IDs are illustrative; a real descriptor is
produced by `discover` → `analyze` → `propose` → `approve` (the `hash` is the
SHA-256 of the canonical descriptor core described above):

```json
{
  "patch_id": "pat_demo0001",
  "task_id": "DEMO-HP",
  "target": {
    "kit": "phone",
    "key": "renderBudgetMs"
  },
  "patch_type": "config_hot",
  "original": { "value": 8 },
  "patched": { "value": 4 },
  "preconditions": [
    { "config": "phone.renderBudgetMs", "op": "eq", "value": 8 }
  ],
  "verification_plan": [
    { "type": "metric_lte", "metric": "frame_ms", "value": 4.5 },
    { "type": "custom", "name": "ui_correct" }
  ],
  "rollback_plan": {
    "strategy": "snapshot_restore",
    "snapshot_scope": ["phone"]
  },
  "resource_versions": { "phone": 1 },
  "created_at": "2026-12-20T00:00:00.000Z",
  "updated_at": "2026-12-20T00:00:01.000Z",
  "hash": "0000000000000000000000000000000000000000000000000000000000000000",
  "matrix_item_id": "PHONE-HOTPATCH-001",
  "evidence_artifact_ids": ["art_demo0001"],
  "idempotency_key": "demo-phone-render-budget",
  "disk_budget": { "spill_snapshot": false, "max_snapshot_bytes": 131072 },
  "state": "APPROVED",
  "snapshot_id": null,
  "approved_by": "demo-approver",
  "approved_at": "2026-12-20T00:00:02.000Z",
  "proposed_by": "builder-demo",
  "proposed_at": "2026-12-20T00:00:01.500Z",
  "approval_note": "low risk config hotpatch with rollback",
  "applied_at": null,
  "applied_hash": null,
  "verified_at": null,
  "rolled_back_at": null,
  "rollback_reason": null,
  "failure": null,
  "verification": null,
  "trace_id": "trc_demo0001",
  "description": "Reduce PhoneKit render budget from 8ms to 4ms to lower frame cost.",
  "idempotent_replays": 0,
  "history": [
    { "state": "DISCOVERED", "at": "2026-12-20T00:00:00.000Z", "trace_id": "trc_demo0001" },
    { "state": "ANALYZED", "at": "2026-12-20T00:00:00.500Z", "hash": "0000000000000000000000000000000000000000000000000000000000000000" },
    { "state": "PROPOSED", "at": "2026-12-20T00:00:01.500Z", "proposed_by": "builder-demo" },
    { "state": "APPROVED", "at": "2026-12-20T00:00:02.000Z", "approver": "demo-approver" }
  ]
}
```

`PHONE-HOTPATCH-001` is the phone matrix item "config_hot renderBudgetMs 8 -> 4
clamps renderFrame to 4ms and rollback restores 8ms", requiring `phone.read`,
`phone.write`, `hotpatch.apply`, `hotpatch.verify`, `hotpatch.rollback`,
`runtime.snapshot`, `analysis.probe` and `artifact.write`. The evidence artifact
is a `trace` or `hotpatch_evidence` produced by dynamic analysis; patch discovery
rejects proposals without it.

Wire encoding/decoding (`core/protocol/codec.js` and
`sdk/schema/patch.schema.json`) requires `patch_id`, `task_id`, `target`,
`patch_type`, `original`, `patched`, `preconditions`, `verification_plan`,
`rollback_plan`, `resource_versions`, `created_at`, `hash`, `matrix_item_id`,
`evidence_artifact_ids` and `state`, and rejects unknown extra fields on
schema validation. `matrix_item_id` must match
`^(PHONE|CAMERA|VEHICLE|TEXTURE|CHARACTER|NPC)-[A-Z]+-[0-9]{3}$`.

## 4. Patch types and examples

All examples use `target.kit` as the owned resource. A write window covering
`target.kit` and belonging to the session task/AI is required for
`RuntimeAgent.apply_hotpatch`.

### `config_hot`

Changes a registered kit config key via `kernel.setConfigOverride` (never
writes a config file). `original.value` is checked against the current config
if provided.

```json
{
  "target": { "kit": "phone", "key": "renderBudgetMs" },
  "original": { "value": 8 },
  "patched": { "value": 4 }
}
```

Effect in harness: `phone.renderFrame({ frameMs: 12 })` returns `frame_ms: 4`,
`budget_ms: 4`, `throttled: true`; rollback restores 8 ms and removes the
override. Config keys per kit include `phone.renderBudgetMs` (8),
`camera.maxPitch` (80), `camera.maxFov` (120), `vehicle.maxSpeedKmh` (220),
`texture.streamChunkBytes` (1048576), `character.damageScale` (1),
`npc.pathSpeed` (1); see `api dump` for the full list.

### `function_hook`

Overrides an API handler with a registered hook function and params. `original`
is `{}`; `patched` supplies the hook id (or `target.hook`) and `params`. Hook
ids and targets:

| Kit | Hook id | Target method | Params / effect |
| --- | --- | --- | --- |
| phone | `phone.renderBudget` | `phone.renderFrame` | scales/throttles render work by `params.scale` (default 0.5) |
| camera | `camera.fovBias` | `camera.getState` | additive FOV `params.bias` (default 0) |
| vehicle | `vehicle.speedCap` | `vehicle.getTelemetry` | clamps speedKmh to `params.cap` (default 30) |
| texture | `texture.streamChunk` | `texture.streamTexture` | scales streaming progress by `params.scale` (default 0.5) |
| character | `character.damageScale` | `character.damage` | scales incoming damage by `params.scale` (default 0.5) |
| npc | `npc.speedScale` | `npc.advanceNpc` | scales advance `dtMs` by `params.scale` (default 0.5) |

```json
{
  "target": { "kit": "camera", "method": "camera.getState", "hook": "camera.fovBias" },
  "original": {},
  "patched": { "hook": "camera.fovBias", "params": { "bias": 10 } }
}
```

Unknown hook ids or a hook whose declared `target` differs from
`target.method` fail with `VK_E_PATCH_TARGET`. A handler already overridden by
another patch fails `VK_E_PATCH_PRECONDITION`; rollback removes only the
override created by this patch.

### `memory_bytes`

Writes bytes into a simulated kernel memory region. `original.hex` and
`patched.hex` must be equal, non-zero length; apply verifies the expected
original bytes before writing (`VK_E_PATCH_PRECONDITION` on mismatch).

```json
{
  "target": { "kit": "phone", "region": "phone.render.config", "offset": 0 },
  "original": { "hex": "08000000" },
  "patched": { "hex": "04000000" }
}
```

Registered regions: `phone.render.config` (budgetMs, updateHz, maxNotifications,
reserved), `camera.fov.config`, `vehicle.physics.config`,
`texture.stream.config`, `character.stats.config`, `npc.limits.config`.
Rollback restores the full region from the snapshot.

### `vtable`

Changes a simulated vtable slot pointer. If `original.pointer` is provided it
must match the current pointer; `patched.pointer` must be a number.

```json
{
  "target": { "kit": "camera", "slot": "camera.update.dispatch" },
  "original": { "pointer": 140694541832192 },
  "patched": { "pointer": 140694541832193 }
}
```

Registered slots: `phone.render.dispatch`, `camera.update.dispatch`,
`vehicle.physics.dispatch`, `texture.upload.dispatch`,
`character.anim.dispatch`, `npc.behavior.dispatch`. Rollback restores the
snapshot pointer.

### `api_intercept`

Adds a result interceptor for one method or `*` within a kit.

```json
{
  "target": { "kit": "phone", "method": "phone.getRenderMetrics" },
  "original": {},
  "patched": { "mode": "tag", "field": "intercepted", "value": true }
}
```

Modes:

- `set`/`tag`: for object results, sets `field` (if given) to `value`, or sets
  `intercepted: value ?? true` when no field is provided; non-object results are
  returned unchanged.
- `scale`: requires numeric `patched.scale`; multiplies `result[field]` (if
  numeric field) or scales numeric results directly.
- `override`: replaces the result with `patched.value`.

Unknown modes fail `VK_E_ARG`. Rollback removes interceptors by patch id.

### `script_inject` (trusted installer only)

Runs a Luau `on_tick` script in a dedicated sandboxed VM registered by the
hotpatch engine's trusted installer (`RuntimeAgent.install` via
`configureScriptVm({ vmFactory, sdkPrelude })`). It is not available to
untrusted callers; without a configured VM factory apply fails with
`VK_E_PATCH_TARGET`.

```json
{
  "target": { "kit": "phone" },
  "original": {},
  "patched": { "script": "function on_tick(ctx) return { tick = ctx.tick } end" }
}
```

Install creates a session (`ai_id: "hotpatch:<patchId>"`, role `script_inject`,
permissions from the descriptor `record.permissions`), loads the SDK prelude +
script, registers a kernel tick hook `patch:<patchId>` that calls `on_tick`
with a 5000-tick budget (failure raises `VK_E_PATCH_FAILED`), and rollback
destroys the VM, removes the tick hook and detaches the session. It requires
`patched.script` non-empty Luau source.

## 5. Preconditions

Preconditions are evaluated by `RuntimeKernel.evalPrecondition` on apply. Each
condition is an object with an optional `op` (default `eq`) and `value`:

- Sources:
  - `{ resource: "phone", path: "ui.state", op: "eq", value: "home" }` (state
    path, or `path: "version"` for resource version);
  - `{ config: "phone.renderBudgetMs", op: "eq", value: 8 }`;
  - `{ path: "kit:phone.state.locked", op: "eq", value: false }` or
    `{ path: "kit:phone.version", ... }`;
  - `{ path: "config:phone.renderBudgetMs", ... }`;
  - `{ actual: <anyValue>, op, value }` for literal comparison.
- Operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `truthy`, `falsy`, `exists`,
  `includes` (array/string), `deepEqual` (canonical JSON equality).

Any failure transitions the patch to `FAILED` with `failure.code =
VK_E_PATCH_PRECONDITION` and throws `VK_E_PATCH_PRECONDITION` with
`failures` (condition, actual/error) before anything is modified.

## 6. Verification plans and metrics

`verification_plan` is a non-empty array of check items evaluated by
`HotpatchManager._evalVerification` during `verify`:

| Item type | Shape | Pass condition |
| --- | --- | --- |
| `no_errors` | `{ "type": "no_errors" }` | `errors` array is empty |
| `custom` | `{ "type": "custom", "name": "ui_correct" }` | `checks["ui_correct"] === true` |
| `passed` | `{ "type": "passed" }` | caller passed `passed: true` |
| `metric_lte` | `{ "type": "metric_lte", "metric": "frame_ms", "value": 4.5 }` | numeric `metrics.frame_ms <= 4.5` |
| `metric_gte` | `{ "type": "metric_gte", "metric": "fps", "value": 58 }` | numeric `metrics.fps >= 58` |
| `metric_lt` | `{ "type": "metric_lt", "metric": "frame_ms", "value": 8 }` | numeric `< value` |
| `metric_gt` | `{ "type": "metric_gt", "metric": "fps", "value": 55 }` | numeric `> value` |
| `state_equals` | `{ "type": "state_equals", "resource": "phone", "path": "ui.state", "value": "home" }` | kernel resource state path equals value (canonical JSON) |
| `resource_version_gte` | `{ "type": "resource_version_gte", "resource": "phone", "value": 2 }` | resource version >= value |

Caller inputs to `RuntimeAgent.verify_hotpatch({ session_id, patch_id, passed,
metrics, checks, errors })`:

- `passed === false` adds failure `explicit_passed`;
- non-empty `errors` adds failure `errors`;
- missing numeric metric for a metric check is a failure (`metric missing`);
- an unknown verification item type is a failure.

On pass: state `SUCCEEDED`, `verified_at` set, returns `{ ok: true, state,
failures: [], patch }`. On failure: calls `rollback(patchId,
"verification_failed:<n>", { by: "verifier" })`, sets `failure` to
`VK_E_PATCH_VERIFY`, returns `{ ok: false, state: "ROLLED_BACK", rolledBack:
true, failures, patch }`. `verify` requires state `APPLIED` and (if supplied)
the same owning task; otherwise `VK_E_PATCH_STATE`.

## 7. Snapshot, rollback, crash recovery and ledger

### Pre-apply snapshot

Before applying, `HotpatchManager` captures:

- scoped kit resources (from `rollback_plan.snapshot_scope`, default
  `[target.kit]`): deep state copy and version;
- the current config override table;
- the single config override owned by a `config_hot` patch (if any);
- memory bytes for the target region when `patch_type === "memory_bytes"`;
- only the target vtable slot pointer/patch id for `vtable` patches;
- whether a handler override existed for `function_hook`;
- timestamp.

Only the target touched by the patch type is captured, so rolling back one
active patch never clears another active patch's config override or vtable slot.

`SnapshotStore.create` computes canonical JSON, SHA-256, size and stores the
payload in memory by default (max 256 snapshots; when full it rejects new
snapshots with `VK_E_SNAPSHOT_DENIED` instead of evicting snapshots that active
patches may still need). With `disk_budget.spill_snapshot === true`, it requires
a DiskGuard, caps the effective limit at
`min(disk_budget.max_snapshot_bytes, DiskGuard.maxSnapshotBytes)` (default
128 KiB), checks raw size <= that limit, writes gzip to the `snapshots` disk
category, checks compressed stored size <= the same limit, and records
`persisted: true` + `storage_uri: "snapshot://snapshots/..."`; otherwise it
throws `VK_E_SNAPSHOT_DENIED`. In-memory payloads are hard-capped at 8x that
limit; unbounded/full snapshots are forbidden.

### Rollback / hot-unload

`rollback(patchId, reason, { by })`:

- If already `ROLLED_BACK`, returns `{ ok: true, idempotent: true, ... }`.
- Requires a `snapshot_id`; otherwise `VK_E_PATCH_STATE`.
- Restores scoped resource states/versions exactly (without bumping versions);
  replaces the config override table with the snapshot copy; restores memory
  region bytes (size mismatch → `VK_E_ROLLBACK`); restores vtable pointers;
  removes interceptors by patch id; removes a handler override if it did not
  exist before the patch; calls the script installer `uninstall` and removes the
  `patch:<patchId>` tick hook.
- Transitions to `ROLLED_BACK`, records `rollback_reason`, `rolled_back_at`,
  `resource_versions_after`, audits/emits `hotpatch.rolled_back` with
  `restored_versions`.

`hotUnload(patchId, reason = "hot_unload")` is an alias for rollback. Manual
rollback is available through `RuntimeAgent.revert_hotpatch({ session_id,
patch_id, reason })` (requires `hotpatch.rollback`), `Orchestrator.rollback(id)`
(accepts a patch id or task id; for a task rolls back its applied patches in
reverse), and `HotpatchManager.rollback`.

### Crash recovery

`recoverAfterCrash(reason)` finds all records in `APPLIED`, `VERIFYING` or
`SUCCEEDED` with a snapshot and rolls them back in reverse application order.
`endSession(reason)` runs that recovery and rotates `sessionId`. Because
patches exist only in memory and snapshots live in the manager/store, a new
process has no active patch state to replay; if the kernel is still alive
within the process, recovery restores the snapshots. It never re-applies
patches.

### Ledger and no cross-session replay

`exportLedger()` returns `{ schema_version: "1.0", session_id, exported_at,
patches }` where every exported patch is forced to terminal
`state: "ROLLED_BACK"`, `active: false`, `replay_blocked: true`. No active
memory patch or snapshot payload is exported. `importLedger(ledger)` validates
the whole ledger first and rejects (`VK_E_CONFLICT`) any `patch_id` that already
exists in the manager, so a live/in-flight patch can never be overwritten or
orphaned; otherwise it imports records as terminal `ROLLED_BACK` with
`active: false`, `replay_blocked: true`,
`snapshot_id: null`, `applied_at: null`, `applied_hash: null`,
`imported_from_session`, `rollback_reason:
"imported_from_previous_session_no_replay"`, and returns
`{ imported, replayed: 0 }`. Applying an imported patch is impossible without a
new `discover → analyze → propose → approve` cycle with fresh evidence.

Retention bounds in the manager/store: max 500 patch records (only terminal
records are eligible for oldest-first eviction; live APPROVED/SNAPSHOTTED/
APPLIED/VERIFYING/SUCCEEDED records are never evicted — discovery fails with
`VK_E_LIMIT` if all slots are live), history max 64 entries per patch (oldest
shifted), max 256 snapshots (full store fails closed).

## 8. Disk budgets and patch disk usage

- Pre-apply snapshots are in-memory by default (`spillSnapshot: false`); only
  explicit `disk_budget.spill_snapshot: true` persists a compressed snapshot
  into the `snapshots` category, bounded by `max_snapshot_bytes`
  (default 128 KiB) and DiskGuard's 1 MiB snapshots category / 8 MiB total.
- Artifacts (`trace`, `hotpatch_evidence`, `performance_metrics`,
  `diff_report`, etc.) go through `ArtifactStore` and DiskGuard's `artifacts`
  category (3 MiB, 512 KiB per artifact, gzip).
- Full memory dumps are denied (`VK_E_FULL_DUMP_DENIED`); oversized snapshot
  payloads are denied (`VK_E_SNAPSHOT_DENIED`); disk exhaustion/rotation
  failures raise `VK_E_DISK_BUDGET`.
- Disk usage is measured/reclaimed with `vicekit disk status` and
  `vicekit disk cleanup` (see `docs/docs.md` §12).

## 9. Matrix linkage and CLI demo

Every patch must reference a real matrix item for its kit. The phone demo uses
`PHONE-HOTPATCH-001` from `docs/usage-matrix/phone.json` (description, expected
effect and failure modes are in `docs/usage-matrix/phone.md`). Other kits have
their own `*-HOTPATCH-*` items; `matrix validate` checks API traceability and
P0/P1 coverage rules.

Run the closed-loop demonstration:

```powershell
node tools/vicekit-cli/bin/vicekit.js hotpatch demo
```

Expected result shape (`scenario: "hotpatch-closed-loop"`): `task` (DEMO-HP
`SUCCEEDED` with checkpoint), `window` (active write window), `patch_states`
`["DISCOVERED","ANALYZED","PROPOSED","APPROVED","SNAPSHOTTED","APPLIED",
"VERIFYING","SUCCEEDED","ROLLED_BACK"]`, `applied` (`state: "APPLIED"`,
snapshot metadata, `idempotent_replay: true`), `baseline`/`candidate`/`diff`
(frame avg 8 → 4 ms), `verified` (`ok: true`, `state: "SUCCEEDED"`), `reverted`
(`state: "ROLLED_BACK"`), `after_rollback_frame` (frame_ms 8), `artifacts`,
`audit_entries`, `disk`. The whole demo runs on the deterministic harness, not
a live game.

## 10. Forbidden actions and invariants

- **No file writes / game edits:** hotpatches target RuntimeKernel memory/state
  only; nothing writes game files, launcher configs or install directories.
- **No patch without a matrix item or evidence:** `discover` refuses missing or
  mismatched `matrix_item_id` and missing evidence artifacts
  (`VK_E_PATCH_EVIDENCE`).
- **No patch without approval and a write window:** apply requires `APPROVED`,
  an active window matching task/AI and covering the target kit, a valid lease
  and passing preconditions.
- **No patch without a rollback plan/snapshot:** `analyze` requires a rollback
  plan object; apply always takes a minimal scoped snapshot before mutation.
- **No auto replay across sessions:** exported ledgers are terminal and
  blocked; imports never replay; crash/session recovery rolls back only.
- **No full memory dump:** full-memory snapshots are rejected; snapshots are
  minimal, scoped and bounded.
- **No cross-task misuse:** verification/apply check owning task where scoped;
  patch task approval requires the task to be `RUNNING`.
- **No unverified success:** `verify` evaluates every declared plan item;
  failures roll back automatically and are recorded as `VK_E_PATCH_VERIFY`/
  `ROLLED_BACK`.
