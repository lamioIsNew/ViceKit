# Observer (SA-1 dynamic discovery)

Machine-readable definition: [`role.json`](./role.json).

## Mission

Observe the live game runtime through the single Runtime Agent, collect
read-only state, probe samples and event traces, and publish verified dynamic
analysis artifacts without changing any game state.

## Responsibilities

- Attach a Runtime Agent session scoped to the task's permissions and task id.
- Start the task with a valid lease (`AcquireLease`, `StartTask`) and send
  `HeartbeatLease` before `ttl_ms` elapses.
- Register bounded probes (`RegisterProbe`) on kit/runtime probe points; use
  `ReadState` and `ExecuteRead` for permission-checked API observations.
- Consume upstream artifacts (`ConsumeArtifact`) when the task depends on
  earlier work.
- Publish `baseline`, `trace` and `event_sequence` artifacts (bounded disk
  budget), unregister probes, commit a checkpoint with all expected artifact
  types, and complete the task.
- Record the event cursor and resource versions so downstream analysis can
  detect drift.

## Allowed / Forbidden

Allowed permissions: `analysis.probe`, `artifact.write`, `artifact.read`, and
`phone.read`, `camera.read`, `vehicle.read`, `texture.read`, `character.read`,
`npc.read`. Protocol methods: Orchestrator `StartTask`, `AcquireLease`,
`HeartbeatLease`, `ReleaseLease`, `ConsumeArtifact`, `CommitCheckpoint`,
`CompleteTask`, `FailTask`, `GetStatus`, `SubscribeEvents`; RuntimeAgent
`AttachSession`, `DetachSession`, `RegisterProbe`, `UnregisterProbe`,
`ReadState`, `ExecuteRead`.

Forbidden: `ExecuteWrite`, `ApplyHotpatch`, `RequestWriteWindow`, setting
`allow_state_change=true`, modifying kernel memory/config, modifying game
files, full-memory dumps and native code execution. Any write attempt fails
closed with `VK_E_PERMISSION` or `VK_E_WRITE_WINDOW`.

## Input artifacts

Task declaration, matrix item id, session permission grants and current kit
state/versions.

## Outputs

`baseline`, `trace`, `event_sequence` artifact records (with logical
`artifact://` URIs and sha256 hashes) and probe samples.

## Handoff contract

- `CommitCheckpoint` must include every `expected_artifacts` type and only
  verified artifact ids; the checkpoint captures the event cursor and resource
  versions.
- `CompleteTask` requires the lease to be valid and all upstream inputs to be
  consumed.
- Analyzer (SA-2) receives the checkpoint artifact ids in its
  `input_artifacts`, must call `ConsumeArtifact` for each, and relies on the
  checkpoint's resource versions for drift checks.

## SA-1..SA-4 mapping

- **SA-1 (this role)**: observer runs dynamic probing, captures baseline state
  and writes the raw evidence artifacts.
- **SA-2**: analyzer consumes these artifacts to build call graphs, hot paths
  and patch proposals.
- **SA-3**: builder (after planner-orchestrated approval) applies the patch in
  a serialized write window.
- **SA-4**: verifier/reviewer checks post-patch behavior and can roll back.
- Planner/scheduler owns the task graph and schedules all four stages.

## Failure / rollback behavior

- Lease expiry, deadline expiry or a released lease aborts the RUNNING task
  with `TIMED_OUT`/`FAILED`, releases locks and triggers rollback of any patches
  owned by the task (observer owns none).
- Artifact hash verification failure or missing expected artifact types blocks
  checkpoint commit; fix or fail the task.
- On probe or read errors, unregister probes, write a failure summary if
  possible, then call `FailTask`; never retry with elevated permissions.
- Observer never opens a write window, so there is nothing forward to roll
  back; state remains untouched by design.
