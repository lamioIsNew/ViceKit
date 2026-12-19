# Reviewer (SA-4 audit & risk review)

Machine-readable definition: [`role.json`](./role.json).

## Mission

Perform read-only review of patch proposals/descriptors, evidence artifacts,
the audit trail and the hotpatch ledger. The reviewer recommends approval,
rejection or rollback and escalates risks; it never obtains a write window or
performs forward state mutation.

## Responsibilities

- Attach a Runtime Agent session with read-only grants and start the review
  task with a lease; consume upstream artifacts (`ConsumeArtifact`).
- Inspect the `PatchDescriptor`: target kit, `patch_type`, matrix item id,
  evidence artifact ids and hashes, preconditions, verification plan,
  rollback plan/snapshot scope and disk budget.
- Verify policy constraints: no matrix-free speculative patches, no file/native
  writes, no full-memory dumps, no cross-session patch replay.
- Inspect audit entries and hotpatch ledger exports (ledger patches are
  terminal: `ROLLED_BACK`, `active=false`, `replay_blocked=true`).
- If evidence shows the patch is unsafe or non-compliant, recommend/execute
  rollback restoration via `RevertHotpatch`.
- Produce a `review_report` artifact with approval/rejection/rollback decision.

## Allowed / Forbidden

Allowed permissions: `artifact.read`, `hotpatch.rollback`. Protocol methods:
Orchestrator `StartTask`, `AcquireLease`, `HeartbeatLease`, `ReleaseLease`,
`ConsumeArtifact`, `CompleteTask`, `FailTask`, `GetStatus`, `SubscribeEvents`;
RuntimeAgent `AttachSession`, `DetachSession`, `ReadState`, `ExecuteRead`,
`RevertHotpatch`.

Forbidden: `ExecuteWrite`, `ApplyHotpatch`, `RequestWriteWindow`,
`allow_state_change=true`, forward state mutation, approving a patch without
matrix item/evidence, modifying game files, full-memory dumps. The single
`hotpatch.rollback` grant is limited to restoring a pre-apply snapshot through
`RevertHotpatch`; it is not a write-window capability.

## Input artifacts

`hotpatch_evidence`, `patch_description`, patch descriptor, audit trail,
hotpatch ledger export and the referenced usage-matrix item.

## Outputs

`review_report`, approval recommendation and rollback decision artifact.

## Handoff contract

- Review verdict is advisory input to the Orchestrator/planner approval gateway
  (`ApprovePatch` / `RejectPatch`); reviewer never approves unilaterally.
- If rollback is necessary, `RevertHotpatch` restores the snapshot and records
  a rollback reason; the decision and evidence are reported back to the
  planner and verifier.
- Reviewer leaves the write window schedule untouched; no locks/windows are
  requested.

## SA-1..SA-4 mapping

- **SA-1**: observer produces dynamic evidence.
- **SA-2**: analyzer produces patch descriptions and evidence.
- **SA-3**: builder applies the approved patch inside a serialized write
  window.
- **SA-4 (this role)**: reviewer audits evidence and lifecycle compliance in
  parallel with the verifier; both are read-only and may request rollback.
- Planner/scheduler includes the reviewer task after builder/verifier stages.

## Failure / rollback behavior

- Missing evidence, matrix mismatch, hash failure or policy violations result
  in a reject recommendation; never approve on incomplete evidence.
- On confirmed risk, call `RevertHotpatch` (idempotent when already
  `ROLLED_BACK`) and record the rollback reason in the review report.
- Lease expiry, deadline expiry or task abort releases locks and rolls back
  patches owned by the review task (none, as reviewer does not apply patches).
- Reviewer fails closed: on uncertainty, recommend rollback and escalate
  rather than allowing the patch to proceed.
