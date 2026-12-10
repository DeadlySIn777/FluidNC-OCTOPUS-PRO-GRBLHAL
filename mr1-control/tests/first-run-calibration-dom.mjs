// DOM-only interaction tests. No browser process, serial port, server or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountFirstRunCalibration } from '../src/first-run-calibration.js';
import { MACHINE_IDENTITY_STORAGE_KEY } from '../src/machine-identity.js';
import { parseGrblStatus } from '../src/telemetry/grbl-status.js';

const PROTOCOL = 'mr1-native-scale-calibration-v1';
const MACHINE = 'MR1-11111111-1111-4111-8111-111111111111';
const waitFor = async condition => {
  const end = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > end) throw new Error('DOM action did not settle.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

function setup(t) {
  const dom = new JSDOM('<main id="calibration"></main>', { url:'http://127.0.0.1:5174/start.html?native=1' });
  const storage = dom.window.localStorage;
  storage.setItem(MACHINE_IDENTITY_STORAGE_KEY, JSON.stringify({ machineId:MACHINE, label:'SYNTHETIC TEST ONLY' }));
  const root = dom.window.document.querySelector('#calibration'), requests = [];
  let sequence = 0, handler = null;
  const state = {
    protocol:'mr1-native-control-v1', connected:true, port:'COM7', armed:false, busy:false, journalReady:true,
    status:parseGrblStatus('<Alarm|MPos:-100,-100,-20|WCO:0,0,0|FS:0,0|H:0,0|A:|Pn:|P:0>', null, { receivedAt:new Date().toISOString() }),
    preflight:{ preflightPassed:true, simulated:false, boardIdentityPresent:true, configurationFingerprint:'B'.repeat(64),
      counts:{ warnings:0, blockers:0 }, settings:[{ id:100, actual:320, status:'PASS' }, { id:101, actual:320, status:'PASS' }, { id:102, actual:533.333333, status:'PASS' }] },
    commissioning:{ machineId:MACHINE, session:null, recovery:{ required:false } },
    calibration:{ protocol:PROTOCOL, busy:false, profile:null, proposal:null, bindingRequired:false, recovery:{ required:false, transactionId:null, error:null } },
  };
  const defaultResponse = (name, input) => {
    if (name === 'prepare') {
      const settingId = { x:100,y:101,z:102 }[input.axis], from = state.preflight.settings.find(setting => setting.id === settingId).actual;
      const to = Number((from * input.commandedDistance / input.measuredDistance).toFixed(5));
      state.calibration.proposal = { ...input, settingId, from, to, changePercent:(to / from - 1) * 100,
        operator:input.operator.trim(), instrument:input.instrument.trim(), proposalId:`review-${++sequence}`, expiresAt:Date.now() + 300000 };
      return structuredClone(state.calibration.proposal);
    }
    if (name === 'apply') {
      const chosen = state.calibration.proposal;
      assert.deepEqual(Object.keys(input).sort(), ['confirmed','proposalId']);
      assert.equal(input.proposalId, chosen.proposalId); assert.equal(input.confirmed, true);
      state.preflight.settings.find(setting => setting.id === chosen.settingId).actual = chosen.to;
      state.preflight.configurationFingerprint = 'C'.repeat(64);
      state.calibration.profile = { machineId:MACHINE, revision:1, controllerFingerprint:'C'.repeat(64), scales:{ 100:320,101:320,102:533.333333, [chosen.settingId]:chosen.to } };
      state.calibration.proposal = null;
      return { ...structuredClone(state.calibration), applied:true, requiresHome:true, requiresRemeasure:true };
    }
    if (name === 'bind') {
      state.calibration.bindingRequired = false;
      return structuredClone(state.calibration);
    }
    if (name === 'restore') {
      state.calibration.recovery = { required:false, transactionId:null, error:null };
      state.preflight.preflightPassed = true; state.preflight.counts = { blockers:0, warnings:0 };
      return { ...structuredClone(state.calibration), restored:true, requiresHome:true, requiresRemeasure:true };
    }
    throw new Error(`Unexpected test action ${name}`);
  };
  const controls = mountFirstRunCalibration({ root, storage, getSnapshot:() => state, request:async (name,input) => {
    requests.push({ name, input:structuredClone(input) });
    return handler ? handler(name,input,() => defaultResponse(name,input)) : defaultResponse(name,input);
  } });
  const $ = selector => root.querySelector(selector);
  const event = (selector, name = 'change') => $(selector).dispatchEvent(new dom.window.Event(name, { bubbles:true }));
  const field = (selector, value) => { $(selector).value = value; event(selector, selector === '#scale-axis' ? 'change' : 'input'); };
  const confirm = (selector, value = true) => { $(selector).checked = value; event(selector); };
  const click = selector => $(selector).click();
  const settle = () => waitFor(() => $('#scale-status').textContent !== 'Checking the controller…');
  const fill = () => {
    field('#scale-commanded','10'); field('#scale-measured','9.9');
    field('#scale-operator','SYNTHETIC TEST OPERATOR'); field('#scale-instrument','TEST ONLY INDICATOR');
    confirm('#scale-machine-confirm');
  };
  const review = async () => { fill(); click('#review-scale'); await settle(); };
  t.after(() => dom.window.close());
  return { dom, state, requests, controls, $, event, field, confirm, click, settle, fill, review,
    setHandler(value) { handler = value; }, fresh() { state.status.receivedAt = new Date().toISOString(); controls.render(); } };
}

test('startup and candidate calculation are local; explicit review sends measurement without a settings write', async t => {
  const f = setup(t);
  assert.deepEqual(f.requests, []);
  assert.equal(f.$('#review-scale').disabled, true);
  f.fill(); f.click('#calculate-scale');
  assert.match(f.$('#scale-result').textContent, /323\.232323/);
  assert.match(f.$('#scale-result').textContent, /No setting written/);
  assert.deepEqual(f.requests, []);
  f.click('#review-scale'); await f.settle();
  assert.deepEqual(f.requests.map(request => request.name), ['prepare']);
  assert.deepEqual(f.requests[0].input, { machineId:MACHINE, axis:'x', commandedDistance:10, measuredDistance:9.9,
    operator:'SYNTHETIC TEST OPERATOR', instrument:'TEST ONLY INDICATOR', confirmedMachine:true });
  assert.match(f.$('#scale-proposal').textContent, /\$100: 320 → 323\.23232/);
  assert.equal(f.$('#apply-scale').disabled, true);
  assert.equal(f.$('#scale-apply-confirm').checked, false);
});

test('apply submits only the reviewed immutable proposal and never substitutes edited measurement fields', async t => {
  const f = setup(t);
  await f.review();
  f.confirm('#scale-apply-confirm'); assert.equal(f.$('#apply-scale').disabled, false);
  f.field('#scale-measured','9.8');
  assert.equal(f.$('#scale-apply-confirm').checked, false);
  f.confirm('#scale-apply-confirm'); f.click('#apply-scale');
  assert.deepEqual(f.requests.map(request => request.name), ['prepare']);
  assert.match(f.$('#scale-proposal').textContent, /review again/);
  f.click('#review-scale'); await f.settle();
  const reviewedId = f.state.calibration.proposal.proposalId;
  f.confirm('#scale-apply-confirm'); f.click('#apply-scale'); await f.settle();
  assert.deepEqual(f.requests.at(-1), { name:'apply', input:{ proposalId:reviewedId, confirmed:true } });
  assert.match(f.$('#scale-status').textContent, /Scale saved and complete readback verified/);
  assert.equal(f.$('#scale-apply-confirm').checked, false);
  assert.equal(f.$('#scale-current').value, String(f.state.calibration.profile.scales[100]));
});

test('axis, operator, instrument, expiry and connection changes reset approval', async t => {
  const f = setup(t);
  for (const [selector,value] of [['#scale-axis','y'], ['#scale-operator','Another operator'], ['#scale-instrument','Another indicator']]) {
    await f.review(); f.confirm('#scale-apply-confirm'); f.field(selector,value);
    assert.equal(f.$('#scale-apply-confirm').checked, false);
    assert.equal(f.$('#apply-scale').disabled, true);
  }
  await f.review(); f.confirm('#scale-apply-confirm');
  f.state.calibration.proposal.expiresAt = Date.now() - 1; f.controls.render();
  assert.equal(f.$('#scale-apply-confirm').checked, false);
  assert.match(f.$('#scale-proposal').textContent, /expired/);
  assert.equal(f.$('#apply-scale').disabled, true);
  await f.review(); f.confirm('#scale-apply-confirm');
  f.state.preflight.configurationFingerprint = 'D'.repeat(64); f.controls.render();
  assert.equal(f.$('#scale-machine-confirm').checked, false);
  assert.equal(f.$('#scale-apply-confirm').checked, false);
  assert.equal(f.$('#apply-scale').disabled, true);
});

test('latest lost-link, stale sample and measured spindle activity block clicks', async t => {
  const f = setup(t);
  await f.review(); f.confirm('#scale-apply-confirm');
  const before = f.requests.length;
  f.state.linkLost = true; // Deliberately do not render first: click must recheck.
  f.click('#apply-scale');
  assert.equal(f.requests.length, before);
  assert.equal(f.$('#scale-apply-confirm').checked, false);
  f.state.linkLost = false; f.fresh(); f.fill();
  f.state.status.receivedAt = new Date(Date.now() - 2000).toISOString(); f.controls.render();
  f.click('#review-scale'); assert.equal(f.requests.length, before);
  f.fresh(); f.state.status.motion.spindleActual = 400; f.controls.render();
  assert.equal(f.$('#review-scale').disabled, true);
  f.click('#review-scale'); assert.equal(f.requests.length, before);
  f.state.status.motion.spindleActual = null; f.fresh();
  assert.equal(f.$('#review-scale').disabled, false);
});

test('pending recovery remains available when only scale preflight failed and requires each exact transaction review', async t => {
  const f = setup(t);
  f.state.preflight.preflightPassed = false; f.state.preflight.counts = { blockers:1, warnings:0 };
  f.state.calibration.recovery = { required:true, error:null, transactionId:'transaction-one' };
  f.controls.render();
  assert.equal(f.$('#scale-recovery').hidden, false);
  assert.equal(f.$('#review-scale').disabled, true);
  assert.equal(f.$('#restore-scale').disabled, true);
  f.confirm('#scale-restore-confirm'); assert.equal(f.$('#restore-scale').disabled, false);
  f.state.calibration.recovery.transactionId = 'transaction-two'; f.controls.render();
  assert.equal(f.$('#scale-restore-confirm').checked, false);
  assert.equal(f.$('#restore-scale').disabled, true);
  f.confirm('#scale-restore-confirm'); f.click('#restore-scale'); await f.settle();
  assert.deepEqual(f.requests, [{ name:'restore', input:{ transactionId:'transaction-two', machineId:MACHINE, confirmed:true, confirmedMachine:true } }]);
  assert.match(f.$('#scale-status').textContent, /Original scale restored and read back/);
  assert.equal(f.$('#scale-recovery').hidden, true);
  f.state.calibration.recovery = { required:true, error:'Integrity verification failed.', transactionId:'transaction-three' };
  f.controls.render(); f.confirm('#scale-restore-confirm');
  assert.equal(f.$('#restore-scale').disabled, true);
  assert.match(f.$('#scale-recovery-detail').textContent, /Integrity verification failed/);
});

test('machine connection review is explicit, clears on profile changes and does not approve another machine', async t => {
  const f = setup(t);
  f.state.calibration.profile = { machineId:MACHINE, revision:1, controllerFingerprint:'B'.repeat(64) };
  f.state.calibration.bindingRequired = true; f.controls.render();
  assert.equal(f.$('#scale-binding').hidden, false);
  f.confirm('#scale-bind-confirm');
  f.state.calibration.profile.revision = 2; f.controls.render();
  assert.equal(f.$('#scale-bind-confirm').checked, false);
  f.confirm('#scale-bind-confirm'); f.click('#bind-scale'); await f.settle();
  assert.deepEqual(f.requests, [{ name:'bind', input:{ machineId:MACHINE, confirmed:true } }]);
  assert.match(f.$('#scale-status').textContent, /connection is confirmed/);
  f.state.calibration.bindingRequired = true; f.state.calibration.profile.machineId = 'MR1-22222222-2222-4222-8222-222222222222';
  f.controls.render(); f.confirm('#scale-bind-confirm');
  assert.equal(f.$('#bind-scale').disabled, true);
});

test('rejected, missing and incomplete replies never fabricate a successful review or write', async t => {
  const f = setup(t);
  f.fill();
  for (const response of [undefined, {}, { error:'Synthetic server rejection.' }, { proposalId:'incomplete' }]) {
    f.setHandler(async () => response); f.click('#review-scale'); await f.settle();
    assert.doesNotMatch(f.$('#scale-status').textContent, /Settings read|Scale saved/);
    assert.match(f.$('#scale-status').textContent, /did not confirm|Synthetic server rejection/);
  }
  f.setHandler(null); await f.review(); f.confirm('#scale-apply-confirm');
  f.setHandler(async () => { throw new Error('Synthetic readback mismatch; recovery required.'); });
  f.click('#apply-scale'); await f.settle();
  assert.match(f.$('#scale-status').textContent, /Synthetic readback mismatch/);
  assert.doesNotMatch(f.$('#scale-status').textContent, /Scale saved/);
  assert.equal(f.$('#scale-apply-confirm').checked, false);
  f.confirm('#scale-apply-confirm');
  f.setHandler(async () => ({ protocol:PROTOCOL, applied:false, recovery:{ required:false } }));
  f.click('#apply-scale'); await f.settle();
  assert.match(f.$('#scale-status').textContent, /did not confirm/);
  assert.equal(f.state.calibration.profile, null);
});

test('an in-flight review freezes inputs, prevents duplicate requests and handles missing live state honestly', async t => {
  const f = setup(t);
  let release;
  f.setHandler(async (name,input,respond) => {
    await new Promise(resolve => { release = resolve; });
    const result = respond(); f.state.linkLost = true; return result;
  });
  f.fill(); f.click('#review-scale');
  assert.equal(f.$('#scale-axis').disabled, true);
  assert.equal(f.$('#scale-machine-confirm').disabled, true);
  f.click('#review-scale'); assert.equal(f.requests.length, 1);
  release(); await f.settle();
  assert.match(f.$('#scale-status').textContent, /live controller state is unavailable/);
  assert.doesNotMatch(f.$('#scale-status').textContent, /Settings read/);
  assert.equal(f.$('#apply-scale').disabled, true);
  assert.equal(f.$('#scale-axis').disabled, false);
});
