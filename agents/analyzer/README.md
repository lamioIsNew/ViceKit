# Analyzer (SA-2 offline analysis)

Machine-readable definition: [`role.json`](./role.json).

## Mission

Turn verified SA-1 observer artifacts into deterministic, evidence-backed
analysis: call graphs, hot paths, state machines, performance metrics and a
concrete patch description tied to a usage-matrix item. Analysis is read-only
with respect to game state.

## Responsibilities

- Attach a Runtime Agent session and start the task with a lease.
- Consume every upstream artifact from dependency checkpoints
  (`ConsumeArtifact`).
- Analyze traces, event sequences, baselines and probe samples; compute hot
  paths, call graphs, state machines and bottleneck metrics.
- Produce at least one `hotpatch_evidence` artifact and a `patch_description`
  that names the target kit, patch mechanism, preconditions, verification plan
  and rollback plan.
- Ensure the proposal references a valid `matrix_item_id`
  (`<KIT>-<DIM>-<NNN>`) matching the target kit; no matrix-free or speculative
  patches.
- Unregister probes, commit a verified checkpoint with expected artifact types
  and complete the task.

## Allowed / Forbidden

Allowed permissions: `artifact.read`, `artifact.write`, `analysis.probe`.
Protocol methods: Orchestrator `StartTask`, `AcquireLease`, `HeartbeatLease`,
`ReleaseLease`, `ConsumeArtifact`, `CommitCheckpoint`, `CompleteTask`,
`FailTask`, `GetStatus`, `SubscribeEvents`; RuntimeAgent `AttachSession`,
`DetachSession`, `RegisterProbe`, `UnregisterProbe`.

Forbidden: `ExecuteWrite`, `ApplyHotpatch`, `RequestWriteWindow`, setting
`allow_state_change=true`, mutating kernel memory/config, modifying game files,
proposing a patch without an evidence artifact or matrix item, full-memory
dumps. Analyzer has no kit read grants; artifact content is the source of
truth, and any attempted state read is denied by the Runtime Agent.

## Input artifacts

`baseline`, `trace`, `event_sequence`, `performance_metrics` and the
usage-matrix item(s) referenced by the planner.

## Outputs

`call_graph`, `hot_paths`, `state_machine`, `performance_metrics`,
`diff_report`, `patch_description`, `repro_steps`, `coverage_report` and at
least one `hotpatch_evidence` artifact.

## Handoff contract

- Every output artifact must be present in the committed checkpoint and pass
  sha256 verification before completion.
- The builder (SA-3) consumes the `patch_description` and
  `hotpatch_evidence` artifacts; the builder discovers a patch candidate with
  that matrix item and evidence, analyzes the concrete original/patched values
  and plans, then proposes it for approval.
- If the input checkpoint's resource versions drifted from current kernel
  versions, the downstream task will not start; fail early rather than analyzing
  stale data.

## SA-1..SA-4 mapping

- **SA-1**: observer supplies raw dynamic-analysis artifacts.
- **SA-2 (this role)**: analyzer derives root cause and the evidence-backed
  patch proposal.
- **SA-3**: builder constructs, gets approval for and applies the concrete
  patch in a write window.
- **SA-4**: verifier/reviewer validates the applied patch and owns rollback
  decisions.
- Planner/scheduler creates and orders all tasks.

## Failure / rollback behavior

- Lease expiry, deadline expiry or task abort releases locks and rolls back
  task-owned patches (analyzer owns none).
- Missing consumed inputs, artifact hash mismatch or expected-artifact gaps
  prevent checkpoint commit; call `FailTask` with a reason and code.
- If analysis finds no safe/evidence-backed change, complete with a negative
  finding artifact instead of inventing a patch. Never bypass the approval
  gate.
- Because analyzer never writes game state, there is no forward state rollback
  to perform; ephemeral probes are unregistered on exit.
