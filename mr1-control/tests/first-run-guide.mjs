import test from 'node:test';
import assert from 'node:assert/strict';
import ioManifest from '../../grblHAL-STM32F4/mr1/io-manifest.json' with { type: 'json' };
import { buildFirstRunGuide, getFirstRunHardware, calculateScaleCandidate } from '../src/first-run-guide.js';
import { COMMISSIONING_ACCESS_STAGES, evaluateCommissioningAccess } from '../service/commissioning-policy.mjs';
import { COMMISSIONING_CHECKS, COMMISSIONING_HARDWARE_PROFILE, createCommissioningEvidence } from '../src/commissioning-record.js';

// In-memory fixtures only. These are never exported as real machine evidence.
const context = { machineId: 'MR1-GUIDE-TEST-12345678', controllerFingerprint: 'A'.repeat(64),
  firmwareSha256: 'B'.repeat(64), controllerSimulated: false, connectionId: 'test-only-connection' };
const definition = id => COMMISSIONING_ACCESS_STAGES.find(stage => stage.id === id);
function recordFor(stageId) {
  return { hardwareProfile: COMMISSIONING_HARDWARE_PROFILE, machineId: context.machineId,
    records: Object.fromEntries(definition(stageId).prerequisites.map(id => {
      const check = COMMISSIONING_CHECKS.find(value => value.id === id);
      return [id, createCommissioningEvidence(id, { result: 'pass', source: check.acceptedSources[0],
        operator: 'TEST FIXTURE ONLY', instrument: 'TEST', instrumentId: 'TEST-ONLY',
        artifact: { name: 'synthetic-not-machine-evidence', bytes: 1, sha256: 'C'.repeat(64) } }, context)];
    })) };
}
function snapshot(stageId = null) {
  return { protocol: 'mr1-native-control-v1', connected: true, armed: false, busy: false, fault: null,
    status: { state: { name: 'Idle' }, homing: { complete: false } },
    preflight: { preflightPassed: true, simulated: false, counts: { warnings: 0, blockers: 0 }, issues: [] },
    motionQualified: false, journalReady: true, job: { state: 'empty' }, program: null,
    commissioning: { evidenceLoaded: Boolean(stageId), definitions: COMMISSIONING_ACCESS_STAGES,
      access: stageId ? evaluateCommissioningAccess(recordFor(stageId), context) : null,
      session: null, recovery: { required: false } } };
}

test('hardware view comes from the canonical profile and returns independent values', () => {
  const view = getFirstRunHardware();
  assert.equal(view.machine, ioManifest.machine.model);
  assert.equal(view.controller, ioManifest.board.model);
  assert.equal(view.driver, ioManifest.motion.cl57t_v41.driver);
  assert.deepEqual(view.endstops.map(value => value.gpio), ['PG6', 'PG9', 'PG10', 'PG11']);
  assert.deepEqual(view.endstops.map(value => value.axis), ['X', 'Y-left', 'Z', 'Y-right']);
  assert.match(view.homeRule, /shared Y2\/Z/);
  assert.match(view.homeRule, /verified bare NC contacts/);
  assert.match(view.baselineScalesNote, /readback/);
  view.driverSetup.switches[0] = 'CHANGED'; view.baselineScales.x = 999;
  assert.deepEqual(getFirstRunHardware().driverSetup.switches, ioManifest.motion.cl57t_v41.s2_sw1_to_sw8_initial);
  assert.equal(getFirstRunHardware().baselineScales.x, ioManifest.motion.steps_per_mm.x);
});

test('preview and local checkboxes do not create accepted evidence', () => {
  const preview = buildFirstRunGuide();
  assert.equal(preview.nextAction.id, 'open-wiring');
  assert.equal(preview.live.motionQualified, false);
  assert.equal(preview.steps[0].state, 'unknown');
  const local = { ...snapshot(), wiringComplete: true, setupComplete: true,
    checklist: { allPassed: true }, commissioned: true };
  const view = buildFirstRunGuide(local);
  assert.equal(view.nextAction.id, 'import-evidence');
  assert.equal(view.live.motionQualified, false);
  assert.ok(view.steps.every(step => step.state !== 'recorded'));
});

test('a disconnected or simulated response cannot retain apparently ready stages', () => {
  for (const change of [{ connected: false }, { linkLost: true },
    { protocol: 'some-preview-protocol' }, { preflight: { ...snapshot().preflight, simulated: true } }]) {
    const view = buildFirstRunGuide({ ...snapshot('cut-trial'), motionQualified: true, ...change });
    assert.equal(view.live.motionQualified, false);
    assert.ok(view.commissioning.stages.every(stage => stage.state === 'unknown'));
    assert.ok(view.steps.every(step => step.state !== 'recorded'));
  }
});

test('warnings and failed preflight remain visible before any stage recommendation', () => {
  const state = snapshot('cut-trial');
  state.preflight.counts.warnings = 1;
  state.preflight.issues = [{ message: 'Controller setting does not match the profile.' }];
  const view = buildFirstRunGuide(state);
  assert.equal(view.nextAction.id, 'review-preflight');
  assert.match(view.nextAction.detail, /does not match/);
  assert.equal(view.live.motionQualified, false);
});

test('next setup step follows real policy prerequisites without calling eligibility a pass', () => {
  const cases = [['uncoupled', 'uncoupled'], ['homing', 'homing'], ['motion', 'motion'], ['probing', 'probing']];
  for (const [evidenceStage, expectedTest] of cases) {
    const state = snapshot(evidenceStage), before = JSON.stringify(state);
    const view = buildFirstRunGuide(state);
    assert.equal(view.nextAction.id, 'review-stage', evidenceStage);
    assert.equal(view.nextAction.stageId, expectedTest, evidenceStage);
    assert.equal(view.live.motionQualified, false);
    assert.equal(view.steps.find(step => step.id === 'cut').state, 'pending');
    assert.ok(view.commissioning.missingChecks.length > 0);
    assert.equal(JSON.stringify(state), before, 'model must not mutate native snapshot');
  }
});

test('missing evidence uses the actual service result and existing check criterion', () => {
  const state = snapshot('uncoupled');
  const record = recordFor('uncoupled');
  delete record.records.stock_limit_harness;
  state.commissioning.access = evaluateCommissioningAccess(record, context);
  const view = buildFirstRunGuide(state);
  assert.equal(view.nextAction.id, 'record-check');
  assert.equal(view.nextAction.checkId, 'stock_limit_harness');
  assert.equal(view.nextAction.detail, COMMISSIONING_CHECKS.find(value => value.id === 'stock_limit_harness').criterion);
  assert.equal(view.steps[0].state, 'needs-evidence');
});

test('air-run and cut-trial require a reviewed file and remain trials', () => {
  const air = snapshot('air-run');
  let view = buildFirstRunGuide(air);
  assert.equal(view.nextAction.id, 'load-trial');
  assert.equal(view.nextAction.stageId, 'air-run');
  air.program = { name: 'cut.nc', airRun: false }; air.job.state = 'loaded';
  assert.equal(buildFirstRunGuide(air).nextAction.id, 'load-trial');
  air.program = { name: 'air.nc', airRun: true };
  assert.equal(buildFirstRunGuide(air).nextAction.id, 'review-trial');
  const cut = snapshot('cut-trial');
  cut.program = {name:'previous-air.nc', airRun:true}; cut.job.state = 'loaded';
  assert.equal(buildFirstRunGuide(cut).nextAction.id, 'load-trial');
  cut.program = { name: 'cut.nc', airRun: false }; cut.job.state = 'loaded';
  view = buildFirstRunGuide(cut);
  assert.equal(view.nextAction.stageId, 'cut-trial');
  assert.equal(view.steps.find(step => step.id === 'cut').state, 'available');
  assert.equal(view.live.motionQualified, false);
});

test('temporary-profile recovery takes precedence after an uncoupled session ends', () => {
  const state = snapshot('uncoupled');
  state.commissioning.recovery = { required: true, transactionId: 'test-only' };
  state.commissioning.temporaryProfileVerified = true;
  state.commissioning.session = { active: true, stage: 'uncoupled' };
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'continue-stage');
  state.commissioning.session.active = false;
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'restore-profile');
  state.connected = false;
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'restore-profile');
  state.journalReady = false;
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'review-journal');
});

test('current faults, active operations and accepted production status stay distinct', () => {
  const state = snapshot('cut-trial');
  state.fault = 'Drive fault input active.';
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'resolve-fault');
  state.fault = null; state.busy = true;
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'monitor-operation');
  state.busy = false; state.motionQualified = true;
  assert.equal(buildFirstRunGuide(state).nextAction.id, 'review-homing');
  state.status.homing.complete = true;
  const view = buildFirstRunGuide(state);
  assert.equal(view.nextAction.id, 'review-job');
  assert.equal(view.live.motionQualified, true);
  assert.equal(view.steps.find(step => step.id === 'cut').state, 'recorded');
});

test('complete staged evidence still requires native production qualification acceptance', () => {
  const state = snapshot('cut-trial');
  state.commissioning.access.productionEvidenceComplete = true;
  const view = buildFirstRunGuide(state);
  assert.equal(view.nextAction.id, 'import-qualification');
  assert.equal(view.live.motionQualified, false);
});

test('scale correction uses commanded divided by measured and writes nothing', () => {
  const result = calculateScaleCandidate({ currentScale: '320', commandedDistance: '100', measuredDistance: '99.5' });
  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.candidateScale - 321.608040201005) < 1e-9);
  assert.ok(result.changePercent > 0);
  assert.match(result.note, /Candidate only/);
  assert.match(result.note, /No settings are written/);
  const inches = calculateScaleCandidate({ currentScale: 320, commandedDistance: 100 / 25.4, measuredDistance: 99.5 / 25.4 });
  assert.ok(Math.abs(inches.candidateScale - result.candidateScale) < 1e-9);
  assert.equal(calculateScaleCandidate({ currentScale: 320, commandedDistance: 10, measuredDistance: 10 }).candidateScale, 320);
});

test('blank, zero, negative, nonfinite and coerced inputs never produce a scale candidate', () => {
  const valid = { currentScale: 320, commandedDistance: 10, measuredDistance: 9.9 };
  for (const key of Object.keys(valid)) {
    for (const invalid of ['', ' ', null, undefined, false, true, [], {}, 0, -1, '-1', NaN, Infinity, 'Infinity', '0x10', '10mm']) {
      const result = calculateScaleCandidate({ ...valid, [key]: invalid });
      assert.equal(result.ok, false, `${key}: ${String(invalid)}`);
      assert.equal(result.candidateScale, null);
      assert.ok(result.errors.length > 0);
    }
  }
  assert.equal(calculateScaleCandidate().ok, false);
});

test('overflow and underflow reject the candidate, while a large finite correction calls for investigation', () => {
  assert.equal(calculateScaleCandidate({ currentScale: Number.MAX_VALUE, commandedDistance: 2, measuredDistance: 1 }).ok, false);
  assert.equal(calculateScaleCandidate({ currentScale: Number.MIN_VALUE, commandedDistance: Number.MIN_VALUE, measuredDistance: 1 }).ok, false);
  const large = calculateScaleCandidate({ currentScale: 320, commandedDistance: 10, measuredDistance: 5 });
  assert.equal(large.ok, true);
  assert.equal(large.candidateScale, 640);
  assert.match(large.warnings[0], /microstep/);
});
