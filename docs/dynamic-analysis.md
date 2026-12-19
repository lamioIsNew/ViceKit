# ViceKit Dynamic Analysis

Dynamic analysis in ViceKit is a bounded, read-only observation loop over the
in-process game/compat-layer runtime (and, when an authorized live bridge is
available, over the live runtime). It is implemented in `core/analysis/` and
wired through `RuntimeAgent`, `RuntimeKernel` probes and `ArtifactStore`.

It is deterministic harness tooling, not a claim of 100% coverage of a live
game. Probe/artifact data are bounded, compressed and verified by hash.

## 1. Probes and probe points

### Registering probes

`RuntimeAgent.register_probe({ session_id, probe_id?, task_id?, kit?, point,
filter?, sample_limit?, trace_id? })`:

- Requires an attached session and the `analysis.probe` permission (a call
  without a session is treated as a system probe).
- `point` is a non-empty string pattern matched against emitted probe points:
  - exact (`phone.frame`),
  - prefix wildcard (`phone.*` or `phone*`),
  - global wildcard `*`.
- `filter` is an optional equality map applied to sample `data` fields
  (`{ hook: "phone.renderThrottle" }`).
- `sample_limit` is clamped to `1..2000` (default 500). The registry keeps a
  bounded ring per probe and drops the oldest samples when over limit,
  recording `dropped`.
- At most 64 probes may be registered at once (`VK_E_LIMIT`); duplicate
  `probe_id` fails `VK_E_CONFLICT`.
- Registering records `cursor_at_register` (current event bus cursor) and
  `versions_at_register` (all resource versions). `describe(probe_id)` returns:
  `probe_id`, `task_id`, `kit`, `point`, `filter`, `sample_limit`, `trace_id`,
  `registered_by`, `cursor_at_register`, `versions_at_register`, `created_at`,
  `sample_count`, `dropped`.
- `unregister_probe({ session_id?, probe_id })` requires `analysis.probe` when
  a session is given and returns `{ probe_id, sample_count, dropped }`.
- `clearSamples(probe_id)` resets the ring and dropped counter (used between
  baseline and candidate runs).

### Trace sample shape

Every matched kernel `emitProbe` appends a sample:

```json
{
  "seq": 1,
  "point": "phone.frame",
  "tick": 0,
  "data": { "frame_ms": 8, "work_ms": 12, "budget_ms": 8, "_tick": 0, "_meta": { "method": "phone.renderFrame", "trace_id": "..." } },
  "timestamp": "2026-12-20T00:00:00.000Z",
  "cursor": 12,
  "versions": { "phone": 1 }
}
```

- `seq` is a per-probe monotonically increasing sequence number.
- `point` is the emitted point name; `tick` is the kernel tick at emission.
- `timestamp` is an ISO timestamp from the runtime clock.
- `cursor` is the event bus cursor at sample time; `versions` is a snapshot of
  all resource versions at sample time. These allow downstream analysis to prove
  whether state drifted between baseline and candidate/task boundaries.
- `getSamples(probe_id, { fromCursor? })` returns deep-cloned samples filtered
  to `cursor >= fromCursor` when given.
- `series(probe_id, extract?)` extracts numeric series: default
  `data.value`; `"_tick"` returns sample tick; otherwise a dotted path into
  `data` (e.g. `"frame_ms"`). Non-numeric/non-finite values are skipped.
- `listProbes({ task_id? })` returns descriptions filtered by task.

### Probe points per kit (from `api dump`)

| Kit | Probe points |
| --- | --- |
| `phone` | `phone.frame`, `phone.ui`, `phone.input`, `phone.power`, `phone.simulate`, `phone.resource` |
| `camera` | `camera.fov`, `camera.transition`, `camera.follow`, `camera.position`, `camera.frame` |
| `vehicle` | `vehicle.spawn`, `vehicle.despawn`, `vehicle.step`, `vehicle.control`, `vehicle.seat`, `vehicle.damage`, `vehicle.property`, `vehicle.door`, `vehicle.radio`, `vehicle.player`, `vehicle.reset` |
| `texture` | `texture.load`, `texture.replace`, `texture.stream`, `texture.unload`, `texture.handle`, `texture.gc`, `texture.budget` |
| `character` | `character.animation`, `character.health`, `character.damage`, `character.equipment`, `character.state`, `character.step`, `character.position` |
| `npc` | `npc.spawn`, `npc.despawn`, `npc.behavior`, `npc.relationship`, `npc.path`, `npc.event`, `npc.damage`, `npc.advance` |

Runtime-level probe points emitted by the kernel: `runtime.call` (per API method
call, includes `method`, `elapsedMs`) and `runtime.tick` (per tick, includes
`tick`, `timeMs`, `dtMs`). Launcher discovery reports the phone probe points via
`defaultProbePoints('phone')` because discovery is currently wired for the
phone kit's metadata; the full catalog is available through `api dump`.

## 2. Metrics and kernel call statistics

- `RuntimeKernel.recordMetric(name, value, tags)` stores bounded numeric metric
  samples (up to 4000) with `name`, `value`, `tags`, `tick`, `at`; non-finite
  values are ignored. `getMetricSamples(name?)` filters by name.
- `RuntimeKernel.call` records per-method call counts (`getCallStats()`, sorted
  descending), a bounded call history (up to 2000 entries with `method`, `at`,
  `elapsedMs`, `trace_id`) and emits a `runtime.call` probe.
- Kit handlers can call `ctx.metric(name, value, tags)` and `ctx.emit(point,
  data)`; emitted points become `<kit>.<point>` (e.g. `phone.frame`).

## 3. ArtifactStore

`core/analysis/artifact-store.js` persists bounded, compressed artifacts through
`DiskGuard` and keeps metadata in memory (metadata map max 500 entries, oldest
evicted).

### Artifact types

`call_graph`, `hot_paths`, `state_machine`, `event_sequence`,
`performance_metrics`, `diff_report`, `patch_description`, `repro_steps`,
`trace`, `baseline`, `checkpoint`, `hotpatch_evidence`, `coverage_report`,
`other`. Unknown types raise `VK_E_ARTIFACT`; missing `data` raises
`VK_E_ARTIFACT`.

### Write API and stored payload

`writeArtifact({ artifact_id?, task_id?, type, schema_version = "1.0",
resource_versions = {}, data, retention = "session", trace_id?, name?,
compress = "gzip" })`:

1. Generates `art_<hex>` ID if not supplied; duplicate IDs raise `VK_E_CONFLICT`.
2. Canonicalizes `{ artifact_id, task_id, type, schema_version,
   resource_versions, data }` with sorted keys and writes UTF-8 JSON + `\n`.
3. Computes `hash = sha256(raw bytes)` (uncompressed canonical payload).
4. Writes through `DiskGuard.write("artifacts", <type>-<id>.json, raw,
   { compress })`; gzip level 6 by default, stored name gets `.gz` when
   compressed.
5. Returns/records metadata matching `sdk/schema/artifact.schema.json`:
   `artifact_id`, `task_id`, `type`, `schema_version`, `resource_versions`,
   `created_at`, `hash`, `storage_uri` (`artifact://artifacts/<stored-name>`,
   never an absolute path), `size` (uncompressed), `stored_size` (on disk),
   `compression` (`gzip`/`none`), `retention`, `trace_id`.
6. Publishes `artifact.published` and appends an audit entry with
   `disk_bytes = stored_size`.

Budget constraints: `DiskGuard` default artifacts category 3 MiB total and
`maxArtifactBytes` 512 KiB per stored artifact; oversized/over-budget writes
fail `VK_E_DISK_BUDGET`. Rotation evicts oldest files if allowed and space is
available; otherwise the write fails. Full-memory dumps are forbidden.

### Read/verify/list/remove

- `getArtifact(id)` returns metadata; `listArtifacts({ task_id?, type? })`
  filters metadata.
- `readArtifact(id)` requires the stored file to exist (otherwise
  `VK_E_ARTIFACT_NOT_FOUND`), reads/decompresses it, recomputes SHA-256 and
  throws `VK_E_ARTIFACT_HASH` on mismatch, then returns metadata plus parsed
  `data`.
- `verifyArtifact(id)` returns `{ artifact_id, valid, expected, actual, size }`
  or `{ valid: false, reason: "missing_on_disk" }`; used by the orchestrator
  for checkpoint/artifact integrity before consuming/completing tasks and by
  `discover` evidence checks.
- `removeArtifact(id)` deletes the disk file and metadata.
- A rotated/removed payload makes `verifyArtifact` return `valid: false` and
  `readArtifact` fail `VK_E_ARTIFACT_NOT_FOUND`; checkpoints/ready checks then
  block downstream tasks.

## 4. Statistics

`core/analysis/statistics.js`:

- `percentile(values, p)`: sorts a copy and uses linear interpolation at rank
  `(p/100) * (n - 1)`; returns `null` for empty/non-array, the single value for
  length 1.
- `summarize(values)`: filters finite numbers; returns
  `{ count, sum, avg, min, max, p50, p90, p95, p99 }` (all numeric fields `0`/
  `null` when count is 0: `avg/min/max/p50/p90/p95/p99` are `null`).
- `compareMetrics(baseline, candidate, { metric = "frame_ms",
  regressionThresholdPct = 10, higherIsBetter = false })`:
  - Requires non-empty baseline/candidate summaries with numeric `avg` and
    `count > 0`; otherwise `VK_E_METRIC`.
  - Uses `p95 ?? avg` as the representative value for each side.
  - `delta = candidateP95 - baselineP95`; `delta_pct = delta /
    |baseline| * 100` (0 when both 0, `Infinity` when baseline 0 and candidate
    nonzero), rounded to 4 decimals when finite.
  - For lower-is-better (default): `regressed` if `delta_pct >
    regressionThresholdPct`, `improved` if `delta_pct <
    -regressionThresholdPct`. For `higherIsBetter: true`: `regressed` if
    `delta_pct < -threshold`, `improved` if `delta_pct > threshold`.
  - `verdict` is `"regressed" | "improved" | "neutral"`; result includes
    baseline, candidate, delta, delta_pct, threshold and flags.
  - A 0-threshold neutralizes any exact zero delta; a 10% threshold means a
    movement within ±10% is `neutral`.
- `diffValues(before, after, path = "")`: structural diff for JSON-compatible
  values. Object keys are unioned and diffed recursively (`added`, `removed`
  entries); arrays of equal length are compared element-by-element with
  `[i]` paths; otherwise emits `{ path, kind: "changed", before, after }`
  (root path `$`). Equal primitives/identical references return `[]`.
  Array length changes are reported as a single `changed` at that path.

## 5. Hotpath summarize

`ProbeRegistry.summarizeTask(taskId?)` aggregates probes (filtered by
`task_id` when given) for hot-path artifacts:

```json
{
  "task_id": "SA-1",
  "probes": [
    {
      "probe_id": "probe_...",
      "point": "phone.frame",
      "sample_count": 8,
      "dropped": 0,
      "metrics": {
        "frame_ms": { "count": 8, "avg": 12.125, "min": 8, "max": 12 },
        "work_ms": { "count": 8, "avg": 12.125, "min": 11, "max": 14 }
      }
    }
  ]
}
```

For each numeric field in sample `data` it computes `count`, `avg`, `min`,
`max`. The kernel's `getCallStats()` provides method call counts for
`hot_paths` artifacts (as in the SA-1 worked example and `analyze demo`'s
`hotpath.top`).

## 6. Closed-loop example via CLI

```powershell
node tools/vicekit-cli/bin/vicekit.js analyze demo
```

`examples/scenarios.js` `runAnalysisDemo()` does, in the deterministic harness
with only the `phone` kit:

1. Creates a harness instance (`instance_id: "demo-analysis"`), attaches an
   observer session with all harness permissions, registers a probe at
   `phone.frame` with `sample_limit: 128` under task `DEMO-ANALYSIS`.
2. Baseline: calls `phone.renderFrame({ frameMs: 12 })` six times. Each call
   emits `phone.frame`; samples carry `frame_ms: 8` under the default render
   budget 8.
3. Summarizes `series(probe.probe_id, "frame_ms")` → baseline `count: 6`,
   `avg: 8`, `p95: 8`.
4. Candidate run: temporarily sets config override `phone.renderBudgetMs = 4`
   via `kernel.setConfigOverride` (not a persisted patch), clears samples,
   calls `renderFrame` six times → candidate `avg: 4`.
5. Restores the override and runs `compareMetrics(baseline, candidate, {
   metric: "phone.frame_ms", regressionThresholdPct: 10 })` → `delta: -4`,
   `delta_pct: -50`, `improved: true`, `verdict: "improved"`.
6. Writes two artifacts via ArtifactStore: a `trace` (probe description,
   sample/count, baseline series, resource versions) and a `diff_report`
   (metric comparison), both gzip-compressed with SHA-256 and logical
   `artifact://` URIs.
7. Unregisters the probe, detaches the session, cleans up, and prints JSON
   containing `scenario: "dynamic-analysis"`, `mode: "harness"`, `probe`,
   `baseline`, `candidate`, `diff`, `artifacts`, `hotpath` (`top` call counts),
   `disk`, `audit_entries`, and `read_only_game_state: true`.

The same loop is the Observe/Probe/Collect/Baseline/Diff half of the hotpatch
closed loop; `docs/hotpatch.md` §9 shows how the evidence artifact and diff feed
`discover`/`analyze` and the later `hotpatch demo` / `orchestrate demo`.

## 7. Limits and honest boundaries

- **Harness, not live game:** probes and samples are emitted by the in-process
  simulated kits. Real Vodaka/Larp-City capture requires a running game and an
  authorized `VICEKIT_BRIDGE_ENDPOINT`; without it, live attach is
  SKIPPED/BLOCKED and analysis remains harness-only.
- **Bounded rings:** each probe keeps at most `sample_limit` (≤ 2000) samples;
  old samples are dropped and counted in `dropped`. Max 64 probes. Kernel metrics
  retain 4000 samples; call history retains 2000; event bus retains 5000 events.
- **Descriptive statistics only:** summaries/percentiles are computed over the
  collected bounded sample set; they do not represent full-game profiling,
  statistical significance or frame-accurate hardware measurement.
- **Compression and disk cap:** artifacts are gzip-compressed and capped by the
  DiskGuard artifacts category (3 MiB default, 512 KiB per artifact) and total
  8 MiB budget. Rotation can remove old artifact payloads, making a checkpoint
  artifact unavailable (`artifact_unavailable` blocks downstream tasks until
  replanning).
- **Not 100% coverage:** the usage matrices explicitly classify live/hardware
  behaviours as manual or uncovered; coverage figures are item counts, not proof
  of complete testing. See `coverage-report.md`, `docs/usage-matrix/*.md` and
  `docs/test-report.md` for real counts and residual risks.
- **No full-memory snapshot:** probes observe declared points/emitted metrics;
  arbitrary process memory dumps are forbidden (`VK_E_FULL_DUMP_DENIED`). Simulated
  memory regions can be read only by registered kernel APIs/snapshot scopes.
- **Integrity is hash-based:** artifact reads verify SHA-256 against metadata;
  there is no public-key signature or remote attestation.
