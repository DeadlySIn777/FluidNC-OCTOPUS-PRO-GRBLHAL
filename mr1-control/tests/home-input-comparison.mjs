import test from 'node:test';
import assert from 'node:assert/strict';
import { compareHomeObservations as compare } from '../src/home-input-comparison.js';
import { createHomeObservation } from '../src/first-run-inputs.js';
import { parseGrblStatus } from '../src/telemetry/grbl-status.js';

const released = 'All home switches released';
const held = ['X home switch held', 'Y-left home switch held', 'Z home switch held', 'Y-right home switch held'];
const origin = Date.parse('2026-12-10T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
function sample(i, label, mask, overrides = {}) {
  const tick = origin + i * 300;
  const snapshot = {
    protocol: 'mr1-native-control-v1', connected: true, armed: false, busy: false,
    port: 'COM7', connectionId: 'synthetic-session:3',
    preflight: { capturedAt: iso(origin - 1000), simulated: false, configurationFingerprint: 'A'.repeat(64) },
    firmwareArtifact: { verificationScope: 'bundled-file-only', sha256: 'B'.repeat(64) },
    status: parseGrblStatus(`<Alarm|MPos:0,0,0|FS:0,0|A:|Pn:Y|MR1H:1,${mask}>`, null, { receivedAt: iso(tick) }),
  };
  return { ...createHomeObservation(snapshot, label, tick + 10), ...overrides };
}
const reference = sample(0, released, 0);
const states = result => result.rows.map(row => row.state);

test('held samples before a released reference cannot supply a result, even retroactively', () => {
  for (const log of [[], [sample(0, held[0], 1)]]) {
    const result = compare(log);
    assert.match(result.summary, /release.*first/i);
    assert.deepEqual(states(result), Array(4).fill('missing'));
    assert.equal(result.complete, false);
  }
  assert.deepEqual(states(compare([sample(0, held[0], 1), sample(1, released, 0), sample(2, held[1], 2)])),
    ['missing', 'changed', 'missing', 'missing']);
});

test('a single released reference supports all four independent changes for every possible idle polarity', () => {
  for (let baseline = 0; baseline < 16; baseline++) {
    const log = [sample(0, released, baseline),
      ...held.map((label, i) => sample(i + 1, label, baseline ^ (1 << i)))];
    const copy = structuredClone(log);
    const result = compare(log);
    assert.deepEqual(log, copy);
    assert.deepEqual(result.rows.map(row => row.key), ['x', 'yl', 'z', 'yr']);
    assert.deepEqual(states(result), Array(4).fill('changed'));
    assert.equal(result.complete, true);
    assert.match(result.rows[0].detail, (baseline & 1) ? /HIGH → LOW/ : /LOW → HIGH/);
    assert.match(result.summary, /observation.*not a commissioning result/i);
    assert.deepEqual(Object.keys(result).sort(), ['complete', 'rows', 'summary']);
    assert.deepEqual(Object.keys(result.rows[0]).sort(), ['detail', 'key', 'label', 'state']);
  }
});

test('wrong connector names both the actual Y-right response and expected Z connector', () => {
  const result = compare([reference, sample(1, held[2], 8)]);
  assert.equal(result.rows[2].state, 'wrong');
  assert.match(result.rows[2].detail, /Y-right.*STOP3.*PG11.*Z.*STOP2.*PG10/);
  assert.equal(result.rows[3].state, 'missing');
  assert.equal(result.complete, false);
});

test('simultaneous changes and unchanged pins are distinct from a single correct response', () => {
  const result = compare([reference, sample(1, held[0], 0), sample(2, held[1], 2),
    sample(3, held[2], 12), sample(4, held[3], 3)]);
  assert.deepEqual(states(result), ['unchanged', 'changed', 'multiple', 'multiple']);
  assert.match(result.rows[0].detail, /no input changed/i);
  assert.match(result.rows[2].detail, /STOP2.*STOP3.*shared/i);
  assert.match(result.rows[3].detail, /STOP0.*STOP1/);
  assert.equal(result.complete, false);
});

test('contradictions persist until release and retest; matching repeats do not conflict', () => {
  const log = [reference, sample(1, held[0], 1), sample(2, held[0], 1),
    sample(3, held[1], 2), sample(4, held[1], 8), sample(5, held[1], 2)];
  const conflict = compare(log);
  assert.deepEqual(states(conflict), ['changed', 'conflict', 'missing', 'missing']);
  assert.match(conflict.summary, /release.*capture.*again/i);
  log.push(sample(6, released, 0));
  assert.deepEqual(states(compare(log)), ['changed', 'missing', 'missing', 'missing']);
  log.push(sample(7, held[1], 2));
  assert.deepEqual(states(compare(log)), ['changed', 'changed', 'missing', 'missing']);
});

test('a changed released reference discards earlier results and compares subsequent held levels to the new mask', () => {
  const result = compare([reference, sample(1, held[0], 1), sample(2, released, 15), sample(3, held[1], 13)]);
  assert.deepEqual(states(result), ['missing', 'changed', 'missing', 'missing']);
  assert.match(result.rows[1].detail, /HIGH → LOW/);
});

test('a consistent connection can compare raw readings during a fault without preflight or firmware evidence', () => {
  const unavailable = { configurationFingerprint: null, preflightCapturedAt: null, firmwareArtifactSha256: null,
    preflightPassed: false, controllerFault: 'Synthetic input fault' };
  const result = compare([{ ...reference, ...unavailable }, sample(1, held[2], 4, unavailable)]);
  assert.equal(result.rows[2].state, 'changed');
  assert.equal(result.complete, false);
});

test('changed port, same-port reconnect, configuration, preflight or package identity cannot mix observations', () => {
  for (const update of [{ connectionId: 'synthetic-session:4' }, { port: 'COM8' },
    { configurationFingerprint: 'C'.repeat(64) }, { preflightCapturedAt: iso(origin - 50) },
    { firmwareArtifactSha256: 'D'.repeat(64) }, { configurationFingerprint: null },
    { preflightCapturedAt: null }, { firmwareArtifactSha256: null }]) {
    const log = [reference, sample(1, held[0], 1), sample(2, held[1], 2, update)];
    const result = compare(log);
    assert.equal(result.complete, false);
    assert.deepEqual(states(result), Array(4).fill('conflict'));
    assert.match(result.summary, /connection or configuration changed/i);
    log.push(sample(3, released, 0, update), sample(4, held[1], 2, update));
    assert.deepEqual(states(compare(log)), ['missing', 'changed', 'missing', 'missing']);
  }
});

test('missing connection identity, stale, reused, future and reordered reports cannot be compared', () => {
  for (const update of [{ connectionId: null }, { connectionId: ' ' }, { port: null },
    { controllerReceivedAt: reference.controllerReceivedAt }, { controllerReceivedAt: iso(origin - 1) },
    { observedAt: iso(origin + 1800) }, { observedAt: iso(origin + 299) },
    { observedAt: 'bad' }, { controllerReceivedAt: null }]) {
    const result = compare([reference, sample(1, held[0], 1, update)]);
    assert.equal(result.complete, false);
    assert.equal(result.rows[0].state, 'conflict');
    assert.match(result.summary, /release.*capture/i);
  }
  assert.equal(compare([reference, sample(1, held[0], 1, { observedAt: iso(origin + 1799) })]).rows[0].state, 'changed');
});

test('a corrupt raw mask, conflicting level map or malformed MR1H report cannot produce a match', () => {
  for (const update of [{ rawHighMask: '1' }, { rawHighMask: -1 }, { rawHighMask: 17 }, { rawHighMask: 1.5 },
    { levels: reference.levels }, { rawStatus: '<Idle|MR1H:1,2>' }, { rawStatus: '<Idle|MR1H:1,1|MR1H:1,1>' },
    { rawStatus: '<Idle|Pn:X>' }, { label: '<script>unknown</script>' }]) {
    const result = compare([reference, sample(1, held[0], 1, update)]);
    assert.equal(result.rows[0].state, 'conflict');
    assert.doesNotMatch(JSON.stringify(result), /script|unknown/);
  }
  for (const invalid of [null, {}, [null], Array(101).fill(reference)]) {
    assert.equal(compare(invalid).complete, false);
  }
});
