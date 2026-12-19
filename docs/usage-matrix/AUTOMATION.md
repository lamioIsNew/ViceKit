# Usage-matrix automation DSL (internal contract)

Every kit owns `docs/usage-matrix/<kit>.json` (machine readable, validated by
`sdk/schema/usage-matrix.schema.json`) and `docs/usage-matrix/<kit>.md`
(human readable matrix, coverage border, uncovered items and residual risks).

An **automated** item MUST carry `test_ids: ["matrix:<ID>"]` and an
`automation` object. The shared data-driven runner
(`tests/usage-matrix/matrix-items.test.js` → `tests/helpers/matrix-cases.js`)
executes one real test per automated item and reports it under the name
`<ID> <scenario>`. P0/P1 items must be `automated` or `manual`; `manual` items
must include `manual_steps`. `uncovered` items must include
`uncovered_reason`. Never claim 100% coverage.

## IDs

`<KIT>-<DIM>-<NNN>` where `<KIT>` is `PHONE|CAMERA|VEHICLE|TEXTURE|CHARACTER|NPC`,
`<DIM>` is one of the uppercase dimension tags allowed by the schema
(`NORMAL`, `BOUNDARY`, `EXCEPTION`, `CONCURRENCY`, `TIMING`, `PERMISSION`,
`SANDBOX`, `HOTPATCH`, `ROLLBACK`, `PERFORMANCE`, `RESOURCE`, `DISK`, `COMPAT`,
`INPUT`, `RESOLUTION`, `LOCALIZATION`, `ACCESSIBILITY`, `VERSION`, `LIFECYCLE`,
`STATE`, `RENDERING`, `UI`, `PHYSICS`, `PATH`, `RELATION`, `STREAMING`,
`PLATFORM`, `API`, `SECURITY`, `RECOVERY`), and `<NNN>` is a zero-padded number.

## Automation case: `kit_sequence`

```json
{
  "case": "kit_sequence",
  "params": {
    "write": true,
    "launcher": "Harness",
    "profile": "vodaka-series-s",
    "grants": ["camera.read", "camera.write"],
    "extra_grants": ["analysis.probe"],
    "write_resources": ["camera"],
    "steps": [
      { "call": "camera.getState", "args": {}, "expect": { "ok": true, "path": { "position.x": 0 } } },
      { "call": "camera.setFov", "args": { "fov": 90 }, "expect": { "ok": true, "path": { "fov": 90 }, "statePath": { "fov": 90 }, "versionIncrement": 1 } },
      { "call": "camera.setFov", "args": { "fov": 500 }, "expect": { "ok": false, "error": "VK_E_CAMERA_ARG" } }
    ]
  }
}
```

Semantics:

- Fresh harness per item, only the item's kit(s) loaded (`kits` param, default `[item.kit]`).
- `write: true` opens a real orchestrator task + lease + write window for
  `write_resources` (default `[item.kit]`) with a session; otherwise a read-only
  session is created with `grants` (default `["<kit>.read", ...extra_grants]`).
  With `write: false` and `grants` containing `<kit>.write`, writes are still
  rejected by the command bus with `VK_E_WRITE_WINDOW` (no window).
- `launcher` / `profile` let compatibility items instantiate the Larp-City
  profile (`"launcher": "Larp-City", "profile": "larp-series-s"`) without
  copying any game or touching disk.
- Each step calls `session` read/write; `expect` defaults to `{ "ok": true }`.
- `expect.ok: false` requires error code `expect.error` (or any `VK_E_*` when
  omitted); `expect.error` may be a string or an array of acceptable codes.
- `expect.path` checks dotted paths against the call result (`result.value`);
  `expect.statePath` checks dotted paths directly against kernel state for
  `params.kit` (or `step.kit`); `expect.versionIncrement` asserts the resource
  version delta across that step.
- Step may set `"kit"` to inspect another kit's state and `"idempotency_key"`.

## Automation case: `sandbox_luau`

```json
{
  "case": "sandbox_luau",
  "params": {
    "grants": ["phone.read"],
    "source": "function on_load()\n  PhoneKit.powerOn()\nend",
    "export": "on_load",
    "args": [],
    "budget": 50000,
    "memory_bytes": 8388608,
    "expect": { "ok": false, "error": "VK_E_VM_SCRIPT", "messageIncludes": "VK_E_PERMISSION" }
  }
}
```

Loads a real Luau VM (native host + SDK prelude), calls `export`, and checks
the result. If `params.write: true`, the runner first opens a real write
window and binds the VM session to that task/window (useful to test permitted
writes from Luau). `expect.error` is one of `VK_E_VM_BUDGET`, `VK_E_VM_MEMORY`,
`VK_E_VM_COMPILE`, `VK_E_VM_SCRIPT`, `VK_E_VM_EXPORT`, `VK_E_VM_TIMEOUT`;
`messageIncludes` is checked against `error.message`.

## Automation case: `hotpatch_cycle`

```json
{
  "case": "hotpatch_cycle",
  "params": {
    "write": true,
    "patch_type": "config_hot",
    "target": { "kit": "camera", "key": "maxPitchDeg" },
    "original": { "value": 80 },
    "patched": { "value": 60 },
    "preconditions": [ { "config": "camera.maxPitchDeg", "op": "eq", "value": 80 } ],
    "verification_plan": [ { "type": "custom", "name": "effect_ok" } ],
    "verification": { "passed": true, "checks": { "effect_ok": true } },
    "after_apply": [ { "call": "camera.getState", "args": {}, "expect": { "ok": true, "statePath": { "maxPitchDeg": 60 } } } ],
    "after_rollback": [ { "call": "camera.getState", "args": {}, "expect": { "ok": true, "statePath": { "maxPitchDeg": 80 } } } ],
    "idempotent": true
  }
}
```

The runner creates an evidence artifact, discovers → analyzes → proposes →
approves the patch, opens a write window, applies, re-applies (asserts
idempotent when `idempotent: true`), runs `after_apply` assertions, verifies
(the verification object; if its `passed` is false or a check fails, the patch
auto-rolls back), runs `after_rollback` assertions when rolled back, and
records patch matrix_item_id = item ID. `after_apply`/`after_rollback` steps use
the same step format as `kit_sequence`. For `function_hook`, `original` is `{}`
and `patched` is `{ "hook": "<kit>.<hookName>", "params": {...} }` (or set
`target.hook`). `target.method` is the API method being hooked. For
`memory_bytes`, `target` is `{ "kit", "region", "offset" }`, `original`/`patched`
are `{ "hex": "..." }`. For `vtable`, `target` is `{ "kit", "slot" }`,
`original`/`patched` are `{ "pointer": 123 }`. For `api_intercept`, `target` is
`{ "kit", "method" }`, `patched` is `{ "mode": "tag", "field": "x", "value": 1 }`.
Extra `options` in params: `expect_verify_ok` (default true), `reapply` (default
true when idempotent), `rollback_after_success` (default true).

## Automation case: `concurrency`

```json
{ "case": "concurrency", "params": { "type": "parallel_reads", "count": 8, "method": "camera.getState", "args": {} } }
{ "case": "concurrency", "params": { "type": "serialized_writes", "count": 5, "method": "camera.setFov", "args": { "fov": 75 } } }
{ "case": "concurrency", "params": { "type": "idempotent_duplicate", "method": "camera.setFov", "args": { "fov": 75 }, "idempotency_key": "same-key" } }
{ "case": "concurrency", "params": { "type": "stale_read_version", "read_method": "camera.getState", "write_method": "camera.setFov", "args": { "fov": 75 } } }
```

- `parallel_reads`: `count` concurrent reads via the command bus, all succeed
  and return the same resource version.
- `serialized_writes`: `count` concurrent writes in one write window; all
  succeed, final resource version increased by `count`, and audit shows
  serialised execution.
- `idempotent_duplicate`: two concurrent writes with the same idempotency key;
  resource version increases by exactly 1.
- `stale_read_version`: read version v, perform a write (v+1), then attempt a
  read with `read_version: v`; must fail `VK_E_READ_VERSION`.

## Automation case: `disk_guard`

```json
{ "case": "disk_guard", "params": { "type": "artifact_budget" | "rotation" | "full_dump_denied" | "snapshot_spill_denied" | "cleanup_expired" } }
```

Generic disk-budget assertions (same result for every kit that requests them):
`artifact_budget` writes artifacts until rotation/budget rejection occurs and
asserts `VK_E_DISK_BUDGET` or rotation; `rotation` asserts oldest log files are
rotated under `maxLogFiles`; `full_dump_denied` asserts
`snapshot_memory({full_memory:true})` throws `VK_E_FULL_DUMP_DENIED`;
`snapshot_spill_denied` spills an oversized snapshot and expects
`VK_E_SNAPSHOT_DENIED`; `cleanup_expired` backdates a file and asserts
`cleanupExpired` removes it.

## Coverage boundaries

No kit may mark an item `automated` if the shared runner does not support its
`automation.case`. Live-game-only behaviours (real Vodaka/Larp-City attach,
GPU/DPI/HDR/audio hardware, real controller/IME, real anti-cheat or version
drift) must be `manual` (with explicit steps) or `uncovered` (with reason).
