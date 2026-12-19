# Builder (SA-3 patch construction & application)

Machine-readable definition: [`role.json`](./role.json).

## Mission

Convert an analyzed, evidence-backed patch candidate into a concrete
HotpatchDescriptor, pass the approval gate, open the single global write
window, apply the patch in-memory, and hand off an applied patch plus its
pre-apply snapshot for verification.

## Responsibilities

- Attach a Runtime Agent session, start the task with a lease, and consume all
  upstream analyzer artifacts (`ConsumeArtifact`).
- Discover a patch candidate (`DISCOVERED`) with target kit, writable
  `patch_type`, `matrix_item_id` and at least one evidence artifact; analyze it
  (`ANALYZED`) with original/patched values, preconditions, `verification_plan`
  (at least one check), `rollback_plan` (with `snapshot_scope`) and disk budget;
  propose it (`PROPOSED`).
- Wait for the Orchestrator approval gateway (`ApprovePatch`, which requires
  the owning task RUNNING) before requesting any write window. A rejected patch
  moves to `FAILED`.
- Request the write window (`RequestWriteWindow`) for the target kit(s); the
  task must be RUNNING, hold a valid lease, have `allow_state_change=true` and
  have an APPROVED/active patch; only one window may be open globally.
- Apply the patch through `RuntimeAgent.ApplyHotpatch` while the active window
  matches the session task/ai and covers `target.kit`; write game state only
  through `ExecuteWrite` inside the same window. Re-applying the identical
  descriptor hash is idempotent.
- Release the window, commit a checkpoint with expected artifacts, and complete
  the task.

## Allowed / Forbidden

Allowed permissions: `hotpatch.apply`, `artifact.read`, `artifact.write`. Protocol methods: Orchestrator `StartTask`, `AcquireLease`,
`HeartbeatLease`, `ReleaseLease`, `ConsumeArtifact`, `RequestWriteWindow`,
`ReleaseWriteWindow`, `CommitCheckpoint`, `CompleteTask`, `FailTask`,
`GetStatus`; RuntimeAgent `AttachSession`, `DetachSession`, `ReadState`,
`ExecuteRead`, `ExecuteWrite`, `ApplyHotpatch`. Task/session grants may add
kit read/write permissions needed for the approved resource set.

Forbidden: applying unapproved patches, writing without an active write window,
modifying game files or copying files into game/launcher directories,
full-memory dumps, replaying patches across sessions, patching without
`matrix_item_id` or evidence artifacts.

## Input artifacts

`patch_description`, `hotpatch_evidence`, `repro_steps`, `call_graph`,
`hot_paths` and a planner/orchestrator approval decision.

## Outputs

Applied `PatchDescriptor` (state `APPLIED`/`VERIFYING` with `snapshot_id`,
`applied_hash`, `original_bytes`/`patched_bytes` or pointer captures), pre-apply
`Snapshot` metadata, `patch_description`, `hotpatch_evidence` and checkpoint.

## Handoff contract

- The checkpoint lists the evidence/patch-description artifact ids and the
  applied patch id; verifier/reviewer (SA-4) receives the descriptor, snapshot
  and verification plan.
- Builder must leave the patch in `APPLIED` (never skip verification) and must
  close the write window before completing.
- If verification fails later, SA-4/Orchestrator rolls the patch back to the
  pre-apply snapshot.

## SA-1..SA-4 mapping

- **SA-1**: observer gathers runtime evidence.
- **SA-2**: analyzer produces the evidence-backed proposal.
- **SA-3 (this role)**: builder constructs the descriptor, proposes it, opens
  the serialized write window and applies the patch.
- **SA-4**: verifier/reviewer runs the verification plan and decides
  keep/rollback.
- Planner/scheduler submits and orders all tasks and drives the approval gate.

## Failure / rollback behavior

- Apply failures (precondition failure, snapshot denial, target error) leave no
  partial patch: the pre-apply snapshot is restored automatically and the patch
  transitions to `FAILED`. Snapshot failure aborts before any mutation.
- Timeout, lease expiry, deadline expiry, deadlock victim or `FailTask` releases
  the write window and locks and rolls back the task's applied patches in
  reverse order.
- Release the write window in every exit path; never manually clear locks,
  write game files, or replay a patch after a session ends. Exported ledgers are
  terminal (ROLLED_BACK, replay_blocked=true).
