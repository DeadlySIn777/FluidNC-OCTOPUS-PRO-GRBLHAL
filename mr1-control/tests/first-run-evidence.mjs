import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { firstRunEvidenceContext, recordFirstRunEvidence, hashFirstRunEvidenceArtifact } from '../src/first-run-evidence.js';
import { normalizeCommissioningRecord, createCommissioningBundle, parseCommissioningBundle, evaluateCommissioningRecord } from '../src/commissioning-record.js';

const machineId = 'MR1-12345678-1234-4234-8234-123456789ABC';
const physicalSnapshot = () => ({ protocol: 'mr1-native-control-v1', connected: true,
  preflight: { preflightPassed: true, simulated: false, configurationFingerprint: 'A'.repeat(64), counts: { warnings: 0, blockers: 0 } },
  firmwareArtifact: { sha256: 'B'.repeat(64), verificationScope: 'bundled-file-only', onDeviceFlashVerified: false } });
const context = () => firstRunEvidenceContext(physicalSnapshot(), machineId);
const artifact = { name: 'synthetic-test-only.txt', bytes: 1, sha256: 'C'.repeat(64) };
const draft = (changes = {}) => ({ result: 'pass', source: 'physical', operator: 'TEST FIXTURE',
  instrument: 'Test instrument', instrumentId: 'TEST-ONLY', value: '1', unit: 'test', artifact, ...changes });

test('context binds the physical configuration and verified bundled file, not a guessed on-device hash', () => {
  const binding = context();
  assert.equal(binding.machineId, machineId);
  assert.equal(binding.controllerFingerprint, 'A'.repeat(64));
  assert.equal(binding.firmwareSha256, 'B'.repeat(64));
  assert.equal(binding.controllerSimulated, false);
  const temporary = physicalSnapshot();
  temporary.preflight.commissioningBaselineFingerprint = 'D'.repeat(64);
  assert.equal(firstRunEvidenceContext(temporary, machineId).controllerFingerprint, 'D'.repeat(64));
});

test('offline, simulated, stale-link and warned contexts cannot supply physical bindings', () => {
  for (const change of [{ connected: false }, { linkLost: true }, { fault: 'connection lost' },
    { protocol: 'preview' }, { preflight: { ...physicalSnapshot().preflight, simulated: true } },
    { preflight: { ...physicalSnapshot().preflight, counts: { warnings: 1, blockers: 0 } } }]) {
    const binding = firstRunEvidenceContext({ ...physicalSnapshot(), ...change }, machineId);
    assert.equal(binding.controllerFingerprint, null);
    assert.equal(binding.firmwareSha256, null);
    assert.equal(binding.controllerSimulated, true);
  }
  const missing = physicalSnapshot(); delete missing.firmwareArtifact;
  assert.equal(firstRunEvidenceContext(missing, machineId).firmwareSha256, null);
});

test('result, provenance, operator, artifact and instrument are explicit', () => {
  const record = normalizeCommissioningRecord();
  for (const change of [{ result: '' }, { result: undefined }, { source: '' }, { source: 'simulation' },
    { operator: '' }, { artifact: null }, { instrument: '' }, { instrumentId: '' }]) {
    assert.throws(() => recordFirstRunEvidence(record, 'stock_limit_harness', draft(change), context()));
  }
  assert.throws(() => recordFirstRunEvidence(record, 'nonexistent', draft(), context()), /existing commissioning check/);
  assert.equal(Object.keys(record.records).length, 0);
});

test('a failed physical test stays failed and a preview cannot pass a controller-bound test', () => {
  const failed = recordFirstRunEvidence(normalizeCommissioningRecord(), 'stock_limit_harness', draft({ result: 'fail' }), context());
  assert.equal(failed.result.complete, false);
  assert.equal(failed.record.records.stock_limit_harness.result, 'fail');
  assert.equal(failed.record.physicalMotionPermitted, false);
  assert.throws(() => recordFirstRunEvidence(normalizeCommissioningRecord(), 'x_scale', draft(),
    firstRunEvidenceContext(null, machineId)), /simulated|physical controller|firmware/i);
});

test('new records export and parse through the existing advanced/native protocol', async () => {
  const original = normalizeCommissioningRecord();
  const saved = recordFirstRunEvidence(original, 'stock_limit_harness', draft(), context());
  const bundle = await createCommissioningBundle(saved.record, context());
  const restored = await parseCommissioningBundle(JSON.stringify(bundle), { expectedMachineId: machineId });
  const evaluation = evaluateCommissioningRecord(restored.record, context());
  assert.equal(evaluation.checks.stock_limit_harness.complete, true);
  assert.equal(evaluation.allComplete, false);
  assert.equal(evaluation.physicalMotionPermitted, false);
  assert.equal(Object.keys(original.records).length, 0, 'input record is not mutated');
});

test('file metadata comes from the actual bytes and incorrect/oversized reads reject', async () => {
  const bytes = new TextEncoder().encode('synthetic test fixture only');
  const file = { name: 'measurement.txt', size: bytes.length, arrayBuffer: async () => bytes.buffer };
  const metadata = await hashFirstRunEvidenceArtifact(file);
  assert.equal(metadata.sha256, createHash('sha256').update(bytes).digest('hex').toUpperCase());
  assert.equal(metadata.bytes, bytes.length);
  assert.equal(metadata.name, 'measurement.txt');
  await assert.rejects(() => hashFirstRunEvidenceArtifact({ ...file, size: bytes.length + 1 }), /size changed/);
  await assert.rejects(() => hashFirstRunEvidenceArtifact({ ...file, size: 64 * 1024 * 1024 + 1 }), /64 MB/);
  await assert.rejects(() => hashFirstRunEvidenceArtifact(null), /Choose/);
});
