# Planner / Scheduler

Machine-readable definition: [`role.json`](./role.json).

## Mission

Turn a user or modding objective into a dependency-ordered task graph
(SA-1 observer -> SA-2 analyzer -> SA-3 builder -> SA-4 verifier/reviewer) and
keep the Orchestrator moving. The planner never touches game state.

## Responsibilities

- Decompose the objective into tasks with explicit `task_id`, `ai_id`, `role`,
  `priority`, `deadline`, `read_resources`, `write_resources`, `dependencies`,
  `permissions`, `patch_type`, `expected_artifacts`, `success_criteria`,
  `failure_criteria`, `rollback_strategy`, `snapshot_scope`,
  `allow_state_change` and `disk_budget`.
- Submit tasks through Orchestrator `SubmitTask`; monitor with `GetStatus` and
  `SubscribeEvents`.
- Reference a usage-matrix item (`matrix_item_id`, `<KIT>-<DIM>-<NNN>`) in the
  plan so patches are grounded in documented behavior.
- Decide when a proposed patch should be approved or rejected (via the
  Orchestrator patch gateway), based on analyzer evidence and reviewer advice.
- Cancel or fail stuck tasks to release leases/windows and trigger rollback.

## Allowed / Forbidden

Allowed permissions: `orchestrator.submit`, `orchestrator.control`,
`artifact.read`. Protocol methods: `Orchestrator.SubmitTask`, `StartTask`,
`GetStatus`, `SubscribeEvents`, `CancelTask`, `FailTask`.

Forbidden: any write call (`ExecuteWrite`), `ApplyHotpatch`,
`RequestWriteWindow`, kernel/memory/config mutation, file modification, full
memory dumps, patch submission without a matrix item or evidence, and replaying
patches across sessions.

## Input artifacts

User objective, usage-matrix items, runtime status/event stream, upstream
artifacts and audit trail.

## Outputs

Task declarations (queued through the Orchestrator), dependency graph,
write-window schedule and orchestration summary.

## Handoff contract

1. Submit observer task(s) with `allow_state_change=false`, expected artifacts
   (`trace`, `event_sequence`, `baseline`).
2. Submit analyzer task(s) depending on observer tasks, expecting
   `call_graph`, `hot_paths`, `patch_description`, `hotpatch_evidence`.
3. Submit builder task(s) depending on analyzer tasks. `allow_state_change`
   stays `false` until a patch is APPROVED; once approved, the builder task must
   declare the target kit in `write_resources`, set `snapshot_scope`, and keep
   `patch_type` equal to the patch mechanism.
4. Submit verifier/reviewer task(s) depending on builder tasks, expecting
   verification evidence and an explicit verdict.

A downstream task only becomes READY after every dependency SUCCEEDED with a
verified checkpoint, all checkpoint artifacts verify, and no upstream resource
version drift occurred.

## SA-1..SA-4 mapping

- **Planner/scheduler**: orchestrates the whole pipeline and owns the task DAG.
- **SA-1**: observer tasks (dynamic probing and baseline capture).
- **SA-2**: analyzer tasks (call graphs, hot paths, patch proposals).
- **SA-3**: builder tasks (proposal, approval gate, write window, apply).
- **SA-4**: verifier and reviewer tasks (verification, audit, rollback decision).

## Failure / rollback behavior

- Blocked task: keep it BLOCKED and surface `blocked_reasons`; do not force
  start. Cancel downstream tasks if an upstream dependency fails, is cancelled
  or times out.
- Lease expiry, deadline expiry, deadlock victim selection or explicit
  `CancelTask`/`FailTask` abort the task, release locks and any write window,
  and roll back its applied patches through the Orchestrator.
- A rejected patch moves to `FAILED`; never re-propose the same descriptor
  without new evidence.
- On any uncertainty, fail closed: stop scheduling writes and roll back to the
  last verified checkpoint.
