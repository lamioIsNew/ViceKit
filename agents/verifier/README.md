# Verifier (SA-4 post-patch verification)

Machine-readable definition: [`role.json`](./role.json).

## Mission

Independently check an applied patch against its declared verification plan,
confirm whether the patched behavior is correct and non-regressive, and trigger
deterministic rollback to the pre-apply snapshot when verification fails.

## Responsibilities

- Attach a Runtime Agent session, start the task with a lease, and consume
  upstream artifacts (`ConsumeArtifact`).
- Observe post-apply state with permission-checked reads (`ReadState`,
  `ExecuteRead`) and gather metrics/checks declared by `verification_plan`.
- Call `RuntimeAgent.VerifyHotpatch` with the observed `passed` flag, `metrics`,
  `checks` and `errors`. The patch must belong to the verifying task and be in
  `APPLIED`; the manager transitions `APPLIED -> VERIFYING -> SUCCEEDED` only if
  every declared check passes.
- On any failed check, the manager automatically rolls back to the pre-apply
  snapshot; confirm the patch state is `ROLLED_BACK`, record failure evidence,
  and never report success.
- Write verification evidence/checkpoint artifacts and complete or fail the
  task explicitly.

## Allowed / Forbidden

Allowed permissions: `hotpatch.verify`, `hotpatch.rollback`, `artifact.read`,
`artifact.write`. Protocol methods: Orchestrator `StartTask`, `AcquireLease`,
`HeartbeatLease`, `ReleaseLease`, `ConsumeArtifact`, `CommitCheckpoint`,
`CompleteTask`, `FailTask`, `GetStatus`, `SubscribeEvents`; RuntimeAgent
`AttachSession`, `DetachSession`, `ReadState`, `ExecuteRead`, `VerifyHotpatch`,
`RevertHotpatch`.

Forbidden: `ExecuteWrite`, `ApplyHotpatch`, `RequestWriteWindow`, setting
`allow_state_change=true`, forward state mutation, modifying game files,
attesting verification without executing the plan, full-memory dumps. The
verifier is not a writer: `hotpatch.rollback` is restoration-only and never
opens a write window.

## Input artifacts

Applied `PatchDescriptor`, `verification_plan`, `snapshot` metadata, baseline
metrics/traces and `hotpatch_evidence`.

## Outputs

Verification evidence artifacts (`hotpatch_evidence`, `performance_metrics`,
`diff_report`), checkpoint, and an explicit verdict/rollback decision.

## Handoff contract

- Verifier reports pass only when `VerifyHotpatch` returns `ok=true` with
  `state=SUCCEEDED` and empty failures; otherwise it records the rolled-back
  decision and evidence.
- Reviewer receives the applied descriptor, verification result, snapshot id
  and audit trail for final review.
- Orchestrator owns the patch snapshot and rollback ledger; verifier must not
  bypass the snapshot mechanism.

## SA-1..SA-4 mapping

- **SA-1**: observer captures post-patch and baseline traces.
- **SA-2**: analyzer provides expected effects and risks.
- **SA-3**: builder applies the approved patch in the serialized write window.
- **SA-4 (this role)**: verifier executes the verification plan, accepts or
  forces rollback; reviewer performs read-only audit and may also trigger
  rollback.
- Planner/scheduler creates the verifier task with a dependency on the builder
  task.

## Failure / rollback behavior

- Failed verification triggers automatic rollback via the pre-apply snapshot;
  the patch becomes `ROLLED_BACK` with a `rollback_reason`. Rollback is
  idempotent for an already `ROLLED_BACK` patch.
- If a patch has no snapshot it cannot be rolled back; report the failure and
  fail the task rather than mutating manually.
- Lease expiry, deadline expiry, deadlock victim or task abort rolls back the
  task's active patches automatically.
- If verification itself cannot complete, call `FailTask`; the Orchestrator
  rolls back patches owned by the task. Never leave a patch in `VERIFYING`.
