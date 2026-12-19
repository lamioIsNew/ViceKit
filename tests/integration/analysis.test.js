import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from '../helpers/harness.js';
import { summarize, percentile, compareMetrics, diffValues } from '../../core/analysis/statistics.js';
import { ERROR_CODES } from '../../core/errors.js';
import { validateSchema } from '../../core/schema/validator.js';

test('probe registry captures bounded samples with cursor and resource versions; hotpath summary aggregates metrics', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const s = h.session({ permissions: h.grantAll(), ai_id: 'observer', role: 'observer' });
    const probe = h.runtime.runtimeAgent.register_probe({ session_id: s.session_id, kit: 'phone', point: 'phone.frame', sample_limit: 5, filter: { hook: undefined } });
    const probe2 = h.runtime.runtimeAgent.register_probe({ session_id: s.session_id, kit: 'phone', point: 'phone.*', sample_limit: 50 });
    for (const frameMs of [3, 5, 7, 9, 11, 6, 8]) await h.read(s.session_id, 'phone.renderFrame', { frameMs });
    const samples = h.runtime.probeRegistry.getSamples(probe.probe_id);
    assert.equal(samples.length, 5, 'ring buffer keeps only sample_limit newest samples');
    assert.ok(samples.every((x) => x.cursor >= 0 && x.versions.phone === 1 && x.point === 'phone.frame'));
    const desc = h.runtime.probeRegistry.describe(probe.probe_id);
    assert.equal(desc.dropped, 2);
    const series = h.runtime.probeRegistry.series(probe.probe_id, 'frame_ms');
    assert.deepEqual(series, [7, 8, 8, 6, 8]);
    const summary = h.runtime.probeRegistry.summarizeTask(null);
    assert.ok(summary.probes.length >= 2);
    const pframe = summary.probes.find((p) => p.probe_id === probe.probe_id);
    assert.ok(pframe.metrics.frame_ms.avg > 0);
    // Unregister / missing probe errors.
    const un = h.runtime.runtimeAgent.unregister_probe({ session_id: s.session_id, probe_id: probe.probe_id });
    assert.equal(un.probe_id, probe.probe_id);
    assert.throws(() => h.runtime.probeRegistry.getSamples(probe.probe_id), (e) => e.code === ERROR_CODES.PROBE_NOT_FOUND);
    // Without analysis.probe permission, registering is denied.
    const ro = h.session({ permissions: ['phone.read'], ai_id: 'reader' });
    assert.throws(() => h.runtime.runtimeAgent.register_probe({ session_id: ro.session_id, point: 'phone.frame' }), (e) => e.code === ERROR_CODES.PERMISSION);
    h.runtime.runtimeAgent.unregister_probe({ session_id: s.session_id, probe_id: probe2.probe_id });
  } finally {
    await h.cleanup();
  }
});

test('artifact store writes compressed, hash-verified, bounded artifacts and rejects tampering and unknown types', async () => {
  const h = await createHarness({ kits: ['phone'] });
  try {
    const art = h.runtime.artifactStore.writeArtifact({ task_id: 'T1', type: 'trace', data: { frames: [8, 9, 10], nested: { ok: true } }, resource_versions: { phone: 1 } });
    assert.match(art.artifact_id, /^art_[a-z0-9]+$/);
    assert.match(art.storage_uri, /^artifact:\/\/artifacts\//);
    assert.equal(art.compression, 'gzip');
    assert.ok(art.stored_size < art.size, 'gzip should shrink repetitive JSON artifact');
    assert.equal(art.hash.length, 64);
    const read = h.runtime.artifactStore.readArtifact(art.artifact_id);
    assert.deepEqual(read.data, { frames: [8, 9, 10], nested: { ok: true } });
    assert.equal(h.runtime.artifactStore.verifyArtifact(art.artifact_id).valid, true);
    assert.equal(h.runtime.artifactStore.listArtifacts({ task_id: 'T1' }).length, 1);
    assert.throws(() => h.runtime.artifactStore.writeArtifact({ type: 'native_exe', data: {} }), (e) => e.code === ERROR_CODES.ARTIFACT);
    assert.throws(() => h.runtime.artifactStore.readArtifact('art_missing'), (e) => e.code === ERROR_CODES.ARTIFACT_NOT_FOUND);
    // Tamper with on-disk artifact -> hash mismatch error.
    const rec = [...h.runtime.artifactStore.artifacts.values()].find((a) => a.artifact_id === art.artifact_id);
    const file = `${h.tempDir}/data/artifacts/${rec.storedName}`;
    const fs = await import('node:fs');
    const zlib = await import('node:zlib');
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
    raw.data.frames.push(999);
    fs.writeFileSync(file, zlib.gzipSync(Buffer.from(JSON.stringify(raw))));
    assert.throws(() => h.runtime.artifactStore.readArtifact(art.artifact_id), (e) => e.code === ERROR_CODES.ARTIFACT_HASH);
    assert.equal(h.runtime.artifactStore.verifyArtifact(art.artifact_id).valid, false);
    // Artifact schema validation on valid metadata.
    const schema = JSON.parse(fs.readFileSync('sdk/schema/artifact.schema.json', 'utf8'));
    const res = validateSchema(schema, art);
    assert.equal(res.valid, true, JSON.stringify(res.errors));
  } finally {
    await h.cleanup();
  }
});

test('statistics: percentile, summarize, compareMetrics regression/improvement, diffValues', () => {
  assert.equal(percentile([10, 20, 30, 40], 50), 25);
  assert.equal(percentile([5], 95), 5);
  const s = summarize([8, 9, 10, 11, 100]);
  assert.equal(s.count, 5);
  assert.equal(s.avg, 27.6);
  assert.equal(s.min, 8);
  assert.equal(s.max, 100);
  assert.equal(s.p50, 10);
  const baseline = summarize([8, 8.5, 9, 8.2, 8.8]);
  const better = summarize([4, 4.1, 4.2, 4.0, 4.3]);
  const worse = summarize([15, 16, 17, 15.5, 16.5]);
  assert.equal(compareMetrics(baseline, better, { metric: 'frame_ms', regressionThresholdPct: 10 }).verdict, 'improved');
  assert.equal(compareMetrics(baseline, worse, { metric: 'frame_ms', regressionThresholdPct: 10 }).verdict, 'regressed');
  assert.equal(compareMetrics(baseline, summarize([8.1, 8.2, 8.3, 8.4, 8.5]), { metric: 'frame_ms', regressionThresholdPct: 10 }).verdict, 'neutral');
  assert.equal(compareMetrics(summarize([100]), summarize([102]), { metric: 'fps', regressionThresholdPct: 5, higherIsBetter: true }).verdict, 'neutral');
  assert.equal(compareMetrics(summarize([100]), summarize([110]), { metric: 'fps', regressionThresholdPct: 5, higherIsBetter: true }).verdict, 'improved');
  assert.equal(compareMetrics(summarize([100]), summarize([80]), { metric: 'fps', regressionThresholdPct: 5, higherIsBetter: true }).verdict, 'regressed');
  assert.throws(() => compareMetrics(summarize([]), summarize([1])), (e) => e.code === ERROR_CODES.METRIC);
  const d = diffValues({ a: 1, b: { c: 2 }, arr: [1, 2] }, { a: 1, b: { c: 3, d: 4 }, arr: [1, 5] });
  assert.ok(d.some((x) => x.path === 'b.c' && x.kind === 'changed'));
  assert.ok(d.some((x) => x.path === 'b.d' && x.kind === 'added'));
  assert.ok(d.some((x) => x.path === 'arr[1]'));
});
