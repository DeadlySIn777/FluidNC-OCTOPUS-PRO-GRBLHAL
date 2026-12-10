import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, basename } from 'node:path';
import { NativeController, REALTIME } from '../service/native-controller.mjs';
import { createNativeCalibration, CALIBRATION_PROPOSAL_MS } from '../service/native-calibration.mjs';
import { createNativeCommissioning } from '../service/native-commissioning.mjs';
import { COMMISSIONING_ACCESS_STAGES } from '../service/commissioning-policy.mjs';
import { COMMISSIONING_CHECKS, COMMISSIONING_HARDWARE_PROFILE, createCommissioningBundle, createCommissioningEvidence } from '../src/commissioning-record.js';
import { verifyControllerSettingsSnapshot } from '../src/controller-settings.js';
import { WireController, profile } from './fixtures/native-wire.mjs';

const FIRMWARE = 'E'.repeat(64);
const MACHINE = 'MR1-11111111-1111-4111-8111-111111111111';
const OTHER_MACHINE = 'MR1-22222222-2222-4222-8222-222222222222';
const sourceLines = port => port.writes.filter(value => typeof value === 'string');
const settingWrites = port => sourceLines(port).filter(value => /^\$\d+=/.test(value));
const changeRequest = changes => ({ machineId: MACHINE, axis: 'x', commandedDistance: 10, measuredDistance: 9.9,
  operator: 'SYNTHETIC TEST OPERATOR', instrument: 'TEST ONLY INDICATOR', confirmedMachine: true, ...changes });

// This in-memory transport never enumerates or opens a real COM device.
class CalibrationWire extends WireController {
  write(data, callback) {
    const command = Buffer.isBuffer(data) ? null : String(data).trim();
    const change = command?.match(/^\$(100|101|102)=([-\d.]+)$/);
    if (change) {
      this.writes.push(command);
      if (this.debtPath) {
        this.debtAtWrite = JSON.parse(readFileSync(this.debtPath, 'utf8'));
        this.backupAtWrite = JSON.parse(readFileSync(resolve(dirname(this.debtPath), 'native-calibration-backups', this.debtAtWrite.value.pending.backupFile), 'utf8'));
      }
      this.settingOverrides = { ...this.settingOverrides, [Number(change[1])]: Number(change[2]), ...(this.alterAfterScale ?? {}) };
      if (this.failAfterScaleAccepted) {
        this.failAfterScaleAccepted = false;
        queueMicrotask(() => callback?.(new Error('USB failed after NVS may have accepted the scale.')));
      } else {
        callback?.(); queueMicrotask(() => this.send('ok\r\n'));
      }
      return;
    }
    if (command === '$I+' && (this.deviceUid || this.wrongBoard)) {
      this.writes.push(command); callback?.();
      queueMicrotask(() => this.send(`[BOARD:${this.wrongBoard ? 'OTHER BOARD' : profile.boardIdentityContains}]\r\n[OPT:VN${(this.settingOverrides?.[22] ?? 7) & 4 ? '' : 'L'},35,1024]\r\n${this.deviceUid ? `[UID:${this.deviceUid}]\r\n` : ''}ok\r\n`));
      return;
    }
    super.write(data, callback);
    if (Buffer.isBuffer(data) && data[0] === REALTIME.reset) queueMicrotask(() => {
      this.homed = false; this.homedMask = 0; this.state = 'Alarm'; this.send('GrblHAL 1.1f\r\n');
    });
    if (command === '$$' && this.extraSetting !== undefined) queueMicrotask(() => this.send(`$999=${this.extraSetting}\r\n`));
  }
}

async function setup(t, { scaleSeverity, deviceUid, auditHook } = {}) {
  const prefix = resolve(tmpdir(), 'mr1-scale-tests-');
  const directory = await mkdtemp(prefix);
  const base = structuredClone(profile);
  if (scaleSeverity) for (const setting of base.settings) if ([100, 101, 102].includes(setting.id)) setting.severity = scaleSeverity;
  const port = new CalibrationWire();
  port.homed = false; port.homedMask = 0; port.state = 'Alarm'; port.deviceUid = deviceUid;
  port.debtPath = resolve(directory, 'native-calibration-profile.json');
  const controller = new NativeController({ profile: structuredClone(base), portFactory: async () => port, ackTimeout: 150 });
  const events = [], invalidations = [];
  let manager, journalReady = true, lease = true, clock = Date.now();
  let commissioningState = () => ({ machineId: null, session: null, recovery: { required: false }, temporaryProfileVerified: false });
  const audit = async (kind, payload) => { events.push({ kind, payload: structuredClone(payload) }); await auditHook?.(kind, payload); };
  const authority = { check() { if (!lease) throw new Error('Test lease expired.'); } };
  const newManager = async () => {
    manager = await createNativeCalibration({ controller, directory, baseProfile: base, firmwareSha256: FIRMWARE, audit,
      journalReady: () => journalReady, getCommissioningState: () => commissioningState(), now: () => clock,
      invalidateQualification: reason => invalidations.push(reason) });
    controller.profile = manager.effectiveProfile();
    return manager;
  };
  await newManager();
  controller.beforeWrite = event => audit('native.command', event);
  await controller.connect('COM7');
  t.after(async () => {
    await controller.disconnect();
    assert.equal(dirname(directory), resolve(tmpdir()));
    assert.ok(directory.startsWith(prefix) && basename(directory).startsWith('mr1-scale-tests-') && directory.length > prefix.length);
    await rm(directory, { recursive: true, force: true });
  });
  return { controller, port, base, directory, events, invalidations, audit, authority, newManager,
    get manager() { return manager; }, setLease(value) { lease = value; }, setJournalReady(value) { journalReady = value; },
    advanceClock(ms) { clock += ms; }, setCommissioning(provider) { commissioningState = provider; } };
}
const reconnect = async fixture => { await fixture.controller.disconnect(); await fixture.controller.connect('COM7'); };
async function prepare(fixture, values) { return fixture.manager.prepare(changeRequest(values), fixture.authority); }
async function apply(fixture, values) {
  const proposal = await prepare(fixture, values);
  return fixture.manager.apply({ proposalId: proposal.proposalId, confirmed: true }, fixture.authority);
}
const restore = fixture => fixture.manager.restore({ transactionId: fixture.manager.snapshot().recovery.transactionId,
  machineId: MACHINE, confirmed: true, confirmedMachine: true }, fixture.authority);

test('measurement review derives the current scale from a complete controller capture without writing settings', async t => {
  const f = await setup(t);
  const candidate = await prepare(f);
  assert.equal(candidate.settingId, 100);
  assert.equal(candidate.from, 320);
  assert.equal(candidate.to, 323.23232);
  assert.ok(candidate.expiresAt > Date.now());
  assert.equal(candidate.transcript, undefined);
  assert.equal(candidate.port, undefined);
  assert.deepEqual(settingWrites(f.port), []);
  assert.equal(f.manager.snapshot().profile, null);
  assert.deepEqual(f.manager.effectiveProfile(), f.base);
  await assert.rejects(readFile(f.port.debtPath), { code: 'ENOENT' });
  await assert.rejects(f.manager.prepare(changeRequest({ currentScale: 400 }), f.authority), /Unsupported/);
  await assert.rejects(f.manager.apply({ proposalId: candidate.proposalId, confirmed: false }, f.authority), /explicitly approve/);
  assert.deepEqual(settingWrites(f.port), []);
});

test('invalid, tiny, oversized, identical and mechanically implausible measurements never write', async t => {
  const f = await setup(t);
  for (const value of [0, -1, NaN, Infinity, true, '', '9.9', [], 0.099, 20.01]) {
    await assert.rejects(prepare(f, { measuredDistance: value }), /0.1–20/);
  }
  await assert.rejects(prepare(f, { commandedDistance: 0 }), /0.1–20/);
  await assert.rejects(prepare(f, { measuredDistance: 10 }), /no setting change/);
  await assert.rejects(prepare(f, { measuredDistance: 9 }), /limited to 5%/);
  assert.deepEqual(settingWrites(f.port), []);
});

test('calibration requires the lease, stopped unhomed state, current machine identity and restored commissioning profile', async t => {
  const f = await setup(t);
  await assert.rejects(f.manager.prepare(changeRequest()), /live native controller lease/);
  f.setLease(false); await assert.rejects(prepare(f), /lease expired/); f.setLease(true);
  f.setJournalReady(false); await assert.rejects(prepare(f), /journal recovery/); f.setJournalReady(true);
  f.controller.armed = true; await assert.rejects(prepare(f), /stopped, disarmed/); f.controller.armed = false;
  f.port.homed = true; f.port.homedMask = 7; f.port.send(f.port.status());
  await assert.rejects(prepare(f), /fully unhomed/);
  f.port.homed = false; f.port.homedMask = 0; f.port.send(f.port.status());
  f.setCommissioning(() => ({ machineId: OTHER_MACHINE }));
  await assert.rejects(prepare(f), /same saved machine identity/);
  f.setCommissioning(() => ({ machineId: MACHINE, session: { active: true } }));
  await assert.rejects(prepare(f), /End commissioning/);
  f.setCommissioning(() => ({ machineId: MACHINE, recovery: { required: true } }));
  await assert.rejects(prepare(f), /End commissioning/);
  assert.deepEqual(settingWrites(f.port), []);
});

test('explicit apply durably backs up first, writes one scale, verifies all settings and invalidates authority', async t => {
  const f = await setup(t);
  f.controller.motionQualified = true;
  const result = await apply(f);
  assert.equal(result.applied, true);
  assert.equal(result.requiresHome, true);
  assert.equal(result.requiresRemeasure, true);
  assert.equal(result.busy, false);
  assert.equal(result.profile.revision, 1);
  assert.deepEqual(settingWrites(f.port), ['$100=323.23232']);
  assert.equal(f.port.debtAtWrite.value.pending.from, 320);
  assert.equal(f.port.debtAtWrite.value.current, null);
  assert.equal(await verifyControllerSettingsSnapshot(f.port.backupAtWrite.value.settingsSnapshot), true);
  assert.ok(f.port.backupAtWrite.value.transcript.includes('$100=320'));
  assert.equal(f.controller.motionQualified, false);
  assert.ok(f.invalidations.length > 0);
  assert.equal(f.controller.profile.settings.find(setting => setting.id === 100).expected, 323.23232);
  assert.deepEqual(f.controller.profile.settings.filter(setting => setting.id !== 100), f.base.settings.filter(setting => setting.id !== 100));
  assert.equal(f.controller.preflight.counts.warnings, 0);
  assert.equal(f.controller.status.homing.complete, false);
  assert.equal(JSON.parse(await readFile(f.port.debtPath, 'utf8')).value.pending, null);
  assert.doesNotThrow(() => f.manager.assertReady());
  assert.equal(f.events.some(event => event.kind === 'native.calibration.readback-verified'), true);
  assert.ok(!sourceLines(f.port).some(line => /^\$(?:J|H|X)|^G|^M/.test(line)));
});

test('saved profile reload performs no device writes and a model-only board needs explicit connection review', async t => {
  const f = await setup(t);
  await apply(f);
  const before = [...f.port.writes];
  await f.newManager();
  assert.deepEqual(f.port.writes, before);
  assert.equal(f.manager.snapshot().bindingRequired, true);
  assert.throws(() => f.manager.assertReady(), /confirm the physical machine/);
  await assert.rejects(f.manager.bind({ machineId: OTHER_MACHINE, confirmed: true }, f.authority), /same saved machine identity/);
  await f.manager.bind({ machineId: MACHINE, confirmed: true }, f.authority);
  assert.doesNotThrow(() => f.manager.assertReady());
  await reconnect(f);
  assert.throws(() => f.manager.assertReady(), /confirm the physical machine/);
  assert.deepEqual(settingWrites(f.port), ['$100=323.23232']);
});

test('a reported unit identity must match; the same COM path and model cannot substitute another board', async t => {
  const f = await setup(t, { deviceUid: '1234567890ABCDEF11223344' });
  await apply(f); await f.newManager();
  assert.equal(f.manager.snapshot().bindingRequired, false);
  assert.doesNotThrow(() => f.manager.assertReady());
  f.port.deviceUid = 'FFFFFFFFFFFFFFFFFFFFFFFF';
  await reconnect(f);
  assert.equal(f.controller.preflight.preflightPassed, true);
  assert.throws(() => f.manager.assertReady(), /does not match/);
  await assert.rejects(f.manager.bind({ machineId: MACHINE, confirmed: true }, f.authority), /does not match/);
  assert.deepEqual(settingWrites(f.port), ['$100=323.23232']);
});

test('several small corrections cannot exceed the immutable baseline bound', async t => {
  const f = await setup(t);
  await apply(f, { measuredDistance: 10 / 1.04 });
  await assert.rejects(prepare(f, { measuredDistance: 10 / 1.04 }), /limited to 5%/);
  assert.equal(settingWrites(f.port).length, 1);
});

test('expired proposals and a changed non-profile setting cannot apply', async t => {
  const f = await setup(t);
  let proposal = await prepare(f);
  f.advanceClock(CALIBRATION_PROPOSAL_MS + 1);
  await assert.rejects(f.manager.apply({ proposalId: proposal.proposalId, confirmed: true }, f.authority), /fresh measurement/);
  proposal = await prepare(f);
  f.port.extraSetting = 123;
  await assert.rejects(f.manager.apply({ proposalId: proposal.proposalId, confirmed: true }, f.authority), /proposal is stale/);
  assert.deepEqual(settingWrites(f.port), []);
});

test('lease loss after durable debt prevents the scale write and leaves explicit recoverable debt', async t => {
  let f;
  f = await setup(t, { auditHook: kind => { if (kind === 'native.calibration.pending') f.setLease(false); } });
  await assert.rejects(apply(f), /lease expired/);
  assert.deepEqual(settingWrites(f.port), []);
  assert.equal(f.manager.snapshot().recovery.required, true);
  assert.throws(() => f.manager.assertReady(), /pending scale/);
  f.setLease(true); await reconnect(f);
  const result = await restore(f);
  assert.equal(result.restored, true);
  assert.equal(result.recovery.required, false);
  assert.deepEqual(settingWrites(f.port), []);
});

test('an ambiguously accepted scale survives restart and restores even when that scale is a preflight blocker', async t => {
  const f = await setup(t, { scaleSeverity: 'blocker' });
  f.port.failAfterScaleAccepted = true;
  await assert.rejects(apply(f), /USB failed/);
  assert.equal(f.port.settingOverrides[100], 323.23232);
  assert.equal(f.manager.snapshot().recovery.required, true);
  const before = [...f.port.writes]; await f.newManager();
  assert.deepEqual(f.port.writes, before);
  await reconnect(f);
  assert.equal(f.controller.preflight.preflightPassed, false);
  assert.equal(f.controller.preflight.counts.blockers, 1);
  await assert.rejects(f.manager.restore({ transactionId: f.manager.snapshot().recovery.transactionId, machineId: MACHINE, confirmed: true }, f.authority), /explicitly confirm/);
  const result = await restore(f);
  assert.equal(result.restored, true);
  assert.equal(result.recovery.required, false);
  assert.equal(f.controller.preflight.preflightPassed, true);
  assert.equal(f.controller.profile.settings.find(setting => setting.id === 100).expected, 320);
  assert.deepEqual(settingWrites(f.port), ['$100=323.23232', '$100=320']);
});

test('restore refuses a changed non-scale setting or another board before transmitting a restore write', async t => {
  const f = await setup(t);
  f.port.failAfterScaleAccepted = true;
  await assert.rejects(apply(f), /USB failed/);
  f.port.settingOverrides[5] = 1;
  await reconnect(f);
  await assert.rejects(restore(f), /known-board profile/);
  assert.equal(settingWrites(f.port).length, 1);
  f.port.settingOverrides[5] = 0; f.port.wrongBoard = true;
  await reconnect(f);
  await assert.rejects(restore(f), /known-board profile/);
  assert.equal(settingWrites(f.port).length, 1);
  f.port.wrongBoard = false;
  await reconnect(f); await restore(f);
  assert.equal(settingWrites(f.port).length, 2);
});

test('a readback changing another setting remains pending and never commits a permissive profile', async t => {
  const f = await setup(t);
  f.port.alterAfterScale = { 110: 2600 };
  await assert.rejects(apply(f), /known-board profile/);
  assert.equal(f.manager.snapshot().recovery.required, true);
  assert.deepEqual(f.manager.effectiveProfile(), f.base);
  assert.equal(JSON.parse(await readFile(f.port.debtPath, 'utf8')).value.current, null);
  assert.equal(settingWrites(f.port).length, 1);
});

test('cancellation after verified readback keeps durable recovery rather than silently committing', async t => {
  let f;
  f = await setup(t, { auditHook: kind => { if (kind === 'native.calibration.readback-verified') f.setLease(false); } });
  await assert.rejects(apply(f), /lease expired/);
  assert.equal(f.manager.snapshot().recovery.required, true);
  assert.equal(f.manager.snapshot().profile, null);
  assert.equal(f.port.settingOverrides[100], 323.23232);
  f.setLease(true); await reconnect(f); await restore(f);
  assert.equal(f.port.settingOverrides[100], 320);
});

test('corrupt profile and missing recovery backup fail closed on startup without touching the device', async t => {
  const f = await setup(t);
  f.port.failAfterScaleAccepted = true;
  await assert.rejects(apply(f), /USB failed/);
  const saved = await readFile(f.port.debtPath, 'utf8');
  const backupFile = f.manager.snapshot().recovery.backupFile;
  await writeFile(f.port.debtPath, saved.replace('323.23232', '333.23232'));
  const before = [...f.port.writes];
  await f.newManager();
  assert.match(f.manager.snapshot().recovery.error, /integrity/);
  assert.throws(() => f.manager.assertReady(), /integrity/);
  await writeFile(f.port.debtPath, saved); await rm(backupFile);
  await f.newManager();
  assert.equal(f.manager.snapshot().recovery.required, true);
  assert.throws(() => f.manager.assertReady());
  assert.deepEqual(f.port.writes, before);
});

test('a calibrated machine retains the real verified temporary uncoupled commissioning path only', async t => {
  const f = await setup(t);
  await apply(f);
  const commissioning = await createNativeCommissioning({ controller: f.controller, directory: f.directory,
    firmwareSha256: FIRMWARE, audit: f.audit, journalReady: () => true });
  f.setCommissioning(() => commissioning.snapshot());
  const definition = COMMISSIONING_ACCESS_STAGES.find(stage => stage.id === 'uncoupled');
  const context = { machineId: MACHINE, controllerFingerprint: f.controller.preflight.configurationFingerprint,
    firmwareSha256: FIRMWARE, controllerSimulated: false };
  // Synthetic test evidence is never exported or installed as machine evidence.
  const record = { hardwareProfile: COMMISSIONING_HARDWARE_PROFILE, machineId: MACHINE,
    records: Object.fromEntries(definition.prerequisites.map(id => {
      const check = COMMISSIONING_CHECKS.find(value => value.id === id);
      return [id, createCommissioningEvidence(id, { result: 'pass', source: check.acceptedSources[0],
        operator: 'SYNTHETIC TEST ONLY', instrument: 'TEST ONLY', instrumentId: 'TEST-001',
        artifact: { name: 'synthetic-only.txt', bytes: 1, sha256: 'D'.repeat(64) } }, context)];
    })) };
  await commissioning.loadEvidence(await createCommissioningBundle(record, context));
  assert.doesNotThrow(() => f.manager.assertReady());
  await commissioning.begin({ stage: 'uncoupled', operator: 'SYNTHETIC TEST ONLY', axes: ['x'], confirmTemporaryHoming: true,
    attestations: Object.fromEntries(definition.attestations.map(key => [key, true])) });
  assert.equal(commissioning.snapshot().temporaryProfileVerified, true);
  assert.equal(f.controller.preflight.settings.find(setting => setting.id === 22).actual, 3);
  assert.doesNotThrow(() => f.manager.assertReady());
  f.setCommissioning(() => ({ ...commissioning.snapshot(), temporaryProfileVerified: false }));
  assert.throws(() => f.manager.assertReady(), /does not match/);
  f.setCommissioning(() => commissioning.snapshot());
  f.controller.preflight.commissioningBaselineFingerprint = 'B'.repeat(64);
  assert.throws(() => f.manager.assertReady(), /does not match/);
});
