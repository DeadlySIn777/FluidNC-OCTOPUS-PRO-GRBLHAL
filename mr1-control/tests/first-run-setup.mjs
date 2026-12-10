import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { COMMISSIONING_ACCESS_STAGES, evaluateCommissioningAccess } from '../service/commissioning-policy.mjs';
import { COMMISSIONING_CHECKS, COMMISSIONING_HARDWARE_PROFILE, createCommissioningEvidence } from '../src/commissioning-record.js';
import { buildSetupPlan, mountFirstRunSetup } from '../src/first-run-setup.js';

const context = { machineId:'MR1-UI-TEST-ONLY', controllerFingerprint:'A'.repeat(64), firmwareSha256:'B'.repeat(64),
  controllerSimulated:false, connectionId:'TEST-ONLY:1' };
const ids = stage => COMMISSIONING_ACCESS_STAGES.find(item=>item.id===stage).prerequisites;
const trial = ids('cut-trial');
const all = plan => plan.groups.flatMap(group=>group.checks);
const one = (plan,id) => all(plan).find(check=>check.id===id);

// In-memory synthetic fixtures only; no bundle, storage, service or hardware calls.
function recordFor(checkIds) {
  const records = {};
  for (const check of COMMISSIONING_CHECKS.filter(check=>checkIds.includes(check.id))) {
    records[check.id] = createCommissioningEvidence(check.id, {
      source:check.acceptedSources[0], result:'pass', operator:'SYNTHETIC TEST ONLY', instrument:'TEST ONLY', instrumentId:'TEST-001',
      artifact:{name:'synthetic-only.txt',bytes:1,sha256:'D'.repeat(64)}
    },context);
  }
  return { machineId:context.machineId, hardwareProfile:COMMISSIONING_HARDWARE_PROFILE, records };
}
function snapshot(record = null) {
  return { protocol:'mr1-native-control-v1', connected:true, armed:false, busy:false,
    preflight:{ preflightPassed:true, simulated:false, counts:{warnings:0,blockers:0}, configurationFingerprint:context.controllerFingerprint },
    firmwareArtifact:{ verificationScope:'bundled-file-only', sha256:context.firmwareSha256.toLowerCase() },
    commissioning:{ machineId:record?.machineId, definitions:COMMISSIONING_ACCESS_STAGES, evidenceLoaded:!!record,
      access:record ? evaluateCommissioningAccess(record,context) : null } };
}

test('first seven groups exactly cover native trial prerequisites; release-only checks stay separate', () => {
  const plan = buildSetupPlan(snapshot(),null,context);
  const first = plan.groups.slice(0,7).flatMap(group=>group.checks.map(check=>check.id));
  assert.equal(plan.total,trial.length);
  assert.deepEqual(first.sort(),[...trial].sort());
  assert.deepEqual(all(plan).map(check=>check.id).sort(),COMMISSIONING_CHECKS.map(check=>check.id).sort());
  assert.ok(plan.groups.at(-1).checks.every(check=>!trial.includes(check.id)));
  for (const [n,stage] of [[1,'uncoupled'],[2,'homing'],[3,'motion']]) {
    const preceding = plan.groups.slice(0,n).flatMap(group=>group.checks.map(check=>check.id));
    assert.deepEqual(preceding.sort(),[...ids(stage)].sort());
  }
  assert.equal(one(plan,'stock_limit_harness').state,'pending');
  assert.equal(plan.recommendedGroup,'prepare');
});

test('missing records and offline views retain checks without inferring a single pass', () => {
  for (const state of [null,{},snapshot(),{commissioning:{definitions:[null,{}]}}]) {
    const plan = buildSetupPlan(state,null,null);
    assert.equal(plan.trialEligible,false);
    assert.equal(plan.accepted,0);
    assert.equal(all(plan).length,COMMISSIONING_CHECKS.length);
    assert.ok(all(plan).every(check=>check.state==='pending'));
  }
});

test('local valid, controller-accepted, stale and newly failed evidence stay distinct', () => {
  const record = recordFor(['source_release','x_scale']);
  const saved = buildSetupPlan(snapshot(),record,context);
  assert.equal(one(saved,'source_release').state,'saved');
  assert.equal(one(saved,'x_scale').state,'saved');
  assert.equal(saved.accepted,0);
  const stale = buildSetupPlan(snapshot(),record,{...context,controllerFingerprint:'F'.repeat(64)});
  assert.equal(one(stale,'x_scale').state,'stale');
  assert.equal(one(stale,'source_release').state,'saved');
  const loaded = snapshot(record);
  const accepted = buildSetupPlan(loaded,null,context);
  assert.equal(accepted.accepted,2);
  assert.equal(one(accepted,'x_scale').state,'accepted');
  assert.equal(accepted.groups[0].eligible,false);
  record.records.x_scale.result='fail';
  const changed = buildSetupPlan(loaded,record,context);
  assert.equal(one(changed,'x_scale').state,'failed');
  assert.equal(one(changed,'x_scale').nativeAccepted,true);
  assert.equal(changed.accepted,1);
});

test('next task follows actual service evaluation through motor, home, travel and first trial', () => {
  for (const [stage,next] of [['uncoupled','motors'],['homing','home'],['motion','travel'],['air-run','job'],['cut-trial','production']]) {
    const installed = snapshot(recordFor(ids(stage)));
    const plan = buildSetupPlan(installed,null,context);
    assert.equal(plan.recommendedGroup,next);
    assert.equal(plan.accepted,ids(stage).length);
    assert.equal(plan.trialEligible,stage==='cut-trial');
    assert.equal(installed.commissioning.access.productionEvidenceComplete,false);
    assert.equal(plan.groups.find(group=>group.id===next).eligible,true);
  }
});

test('missing native fields, mismatched machine or profile, broken stage reports and lost links never promote acceptance', () => {
  const original = snapshot(recordFor(trial));
  const missing = [
    'protocol','connected','preflight.preflightPassed','preflight.simulated','preflight.counts.warnings','preflight.counts.blockers',
    'preflight.configurationFingerprint','firmwareArtifact.verificationScope','firmwareArtifact.sha256',
    'commissioning.machineId','commissioning.evidenceLoaded','commissioning.definitions','commissioning.access.protocol',
    'commissioning.access.stages','commissioning.access.stages.0.missingChecks','commissioning.access.stages.0.issues',
    'commissioning.access.stages.0.eligible','commissioning.access.stages.0.prerequisites'
  ];
  for (const path of missing) {
    const state = structuredClone(original), keys = path.split('.'), key = keys.pop();
    delete keys.reduce((v,k)=>v[k],state)[key];
    const p = buildSetupPlan(state,null,context);
    assert.equal(p.accepted,0,path);
    assert.equal(p.trialEligible,false,path);
  }
  for (const mutate of [
    s=>s.linkLost=true, s=>s.serviceStopped=true, s=>s.fault='disconnected', s=>s.preflight.simulated=true,
    s=>s.preflight.counts.warnings=1, s=>s.commissioning.machineId='MR1-OTHER-TEST',
    s=>s.preflight.configurationFingerprint='C'.repeat(64), s=>s.firmwareArtifact.sha256='E'.repeat(64),
    s=>s.commissioning.access.stages[0].eligible=false, s=>s.commissioning.access.stages[0].prerequisites=[],
    s=>s.commissioning.access.stages[0].missingChecks=[{}], s=>s.commissioning.access.stages.pop(),
    s=>s.commissioning.access.stages[0]=null,
  ]) {
    const state = structuredClone(original); mutate(state);
    const p = buildSetupPlan(state,null,context);
    assert.equal(p.accepted,0,String(mutate));
    assert.equal(p.trialEligible,false,String(mutate));
  }
});

function mount(t) {
  const dom = new JSDOM('<section></section>');
  t.after(()=>dom.window.close());
  const document = dom.window.document, root = document.querySelector('section');
  const calls = [], state = {native:snapshot(),local:null};
  const ui = mountFirstRunSetup({root, getSnapshot:()=>state.native,getRecord:()=>state.local,getContext:()=>context,
    onCheck:id=>calls.push(['check',id]), onStage:id=>calls.push(['stage',id]),
    onTool:id=>calls.push(['tool',id]), onGroup:id=>calls.push(['group',id])});
  return {ui,calls,state,document,$:selector=>root.querySelector(selector)};
}

test('navigation explicitly chooses a record, opens the relevant controls only by request and finds the next required check', t => {
  const {ui,calls,state,$} = mount(t);
  assert.deepEqual(calls,[]);
  assert.equal(ui.recordDetails.open,false);
  assert.equal(ui.selectCheck('not-a-check'),false);
  assert.equal(ui.selectGroup('not-a-group'),false);
  $('[data-setup-group="home"]').click();
  assert.equal(ui.getSelectedGroup(),'home');
  assert.deepEqual(calls,[['check','x_home_limit'],['group','home']]);
  assert.equal(ui.recordDetails.open,false);
  $('[data-setup-check="y_mismatch_abort"]').click();
  assert.equal(ui.recordDetails.open,true);
  assert.equal($('[aria-pressed="true"]').dataset.setupCheck,'y_mismatch_abort');
  $('[data-setup-tool]').click();
  $('[data-setup-stage]').click();
  assert.deepEqual(calls.slice(-2),[['tool','inputs'],['stage','homing']]);
  state.native=snapshot(recordFor(ids('uncoupled')));
  ui.render();
  assert.equal(ui.getSelectedGroup(),'home');
  $('[data-setup-next]').click();
  assert.equal(ui.getSelectedGroup(),'motors');
  assert.equal(ui.recordDetails.open,true);
  assert.deepEqual(calls.slice(-2),[['check','cl57t_interface_scope'],['group','motors']]);
  assert.equal(ui.selectCheck('stock_limit_harness'),true);
  assert.equal(ui.getSelectedGroup(),'prepare');
  assert.equal($('[aria-pressed="true"]').dataset.setupCheck,'stock_limit_harness');
});

test('polling preserves exact focused nav and check controls; changed evidence restores keyboard focus without reselecting', t => {
  const {ui,calls,state,document,$} = mount(t);
  const nav = $('[data-setup-group="home"]'), check = $('[data-setup-check="source_release"]');
  for (const element of [nav,check]) {
    element.focus();
    state.native = {...snapshot(),status:{receivedAt:new Date().toISOString()}};
    ui.render();
    assert.equal(document.activeElement,element);
    assert.ok(element.isConnected);
  }
  state.local=recordFor(['source_release']);
  ui.render();
  assert.equal(document.activeElement.dataset.setupCheck,'source_release');
  assert.equal(document.activeElement.dataset.state,'saved');
  nav.focus();
  state.native=snapshot(state.local);
  ui.render();
  assert.equal(document.activeElement.dataset.setupGroup,'home');
  assert.equal($('[data-setup-check="source_release"]').dataset.state,'accepted');
  assert.deepEqual(calls,[]);
});
