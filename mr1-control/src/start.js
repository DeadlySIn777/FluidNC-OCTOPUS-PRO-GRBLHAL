import { mountNativeControlPanel } from './native-control-panel.js';
import { buildFirstRunGuide, getFirstRunHardware } from './first-run-guide.js';
import { mountFirstRunCalibration } from './first-run-calibration.js';
import { OCTOPUS_FIRMWARE_CANDIDATE, loadWiringEvidence } from './wiring-installation.js';
import { mountFirstRunEvidence, firstRunEvidenceContext } from './first-run-evidence.js';
import { loadMachineIdentity } from './machine-identity.js';
import { mountFirstRunInputs } from './first-run-inputs.js';
import { mountFirstRunSetup } from './first-run-setup.js';
import { mountFirstRunJob } from './first-run-job.js';
import './start.css';

const $ = selector => document.querySelector(selector);
const hardware = getFirstRunHardware();
let snapshot = null, currentView = 'wire', guide = buildFirstRunGuide();
let evidenceUI = null, calibrationUI = null, setupUI = null, inputsUI = null, jobUI = null;
let helpPending = false, serviceAvailable = false;
const currentSnapshot = () => serviceAvailable ? snapshot : snapshot ? { ...snapshot, linkLost:true } : null;
const fixed = value => Number.isFinite(value) ? value.toFixed(3) : '—';
const card = (className, regions, html) => {
  const element = document.createElement('section');
  element.className = `start-card ${className}`; element.dataset.nativeRegion = regions; element.innerHTML = html;
  return element;
};
$('#hardware-line').textContent = `${hardware.controller} · ${hardware.motorCount} ${hardware.driver} drives`;
const controls = mountNativeControlPanel({
  container: $('#controller'), connectTelemetry: () => {},
  getReviewedSource: () => jobUI?.getReviewedSource() ?? null,
  onFileSelected:() => jobUI?.invalidateFile(),
  loadPreview: (source, name) => jobUI.loadPreview(source, name, { airRun:panel.querySelector('#native-air-run').checked }),
  onState: state => { snapshot = state; serviceAvailable = !state.linkLost && !state.serviceStopped; update(); },
  onUnavailable: error => {
    serviceAvailable = false;
    snapshot = snapshot ? { ...snapshot, linkLost:true, serviceStopped:Boolean(error?.serviceStopped) } : null;
    $('#service-state').textContent = error?.serviceStopped ? 'Local service closed' : 'Local service unavailable';
    $('#service-error').hidden = false;
    $('#service-error').textContent = 'On the machine PC, start START-MR1-NATIVE.cmd. If the service stays unavailable, open DIAGNOSE-MR1.cmd for the local report. Source checkout: START-MR1-SOURCE.cmd.';
    update();
  },
});
const panel = controls.panel;
function foldControls(selector, className, title) {
  const element = panel.querySelector(selector), details = document.createElement('details');
  details.className = `control-drawer ${className}`;
  details.dataset.nativeRegion = element.dataset.nativeRegion;
  const summary = document.createElement('summary'); summary.textContent = title;
  element.before(details); details.append(summary, element); return details;
}
const motionDrawer = foldControls('.native-motion', 'motion-drawer', 'Move, home & set work zero');
const outputDrawer = foldControls('.native-outputs', 'output-drawer', 'Spindle & coolant controls');
const commissioningDrawer = panel.querySelector('[data-commissioning]');
commissioningDrawer.querySelector('summary').textContent = 'Test controls, recovery & saved records';
commissioningDrawer.open = false;
panel.querySelector('[data-native-wiring]').open = false;
const wire = card('wire-card', 'wire', `<p class="eyebrow">FINISH THE WIRING</p><h2>Four independent home inputs</h2>
  <p>For a verified bare mechanical NC switch, use the controller signal and GND through the specified input protection. Leave the header’s 5 V cavity unused.</p>
  <table><thead><tr><th>Home switch</th><th>Octopus signal</th><th>MCU pin</th></tr></thead><tbody id="endstop-map"></tbody></table>
  <p class="callout">Identify the switch before connecting it. Powered stock wiring must use the qualified isolated circuit. A shared Y-right / Z output must be separated into independent inputs.</p>
  <div class="link-row"><a href="/wiring/visual/index.html#octopus" target="_blank" rel="noopener">Open exact wiring guide ↗</a><button type="button" id="wire-to-setup">Continue to setup →</button></div>
  <details><summary>Controller firmware file</summary><p id="firmware-status"></p><div class="link-row"><a id="firmware-download" download="firmware.bin">Download the bundled firmware</a><a href="/firmware/octopus-pro-v1.1-f429-mr1/README.txt" target="_blank" rel="noopener">Board-only flash instructions ↗</a></div><p class="native-note">Use the exact V1.1 / F429 board and stock 32 KB SD bootloader. Read the board-only power instructions before flashing. A verified download does not prove what is installed on the board.</p></details>
  <details><summary>Existing hardware baseline</summary><p id="power-baseline"></p><p id="driver-baseline"></p><p id="direction-baseline"></p><p id="home-rule"></p><p id="logic-rule"></p></details>`);
panel.querySelector('.native-connection').after(wire);
$('#firmware-download').href = OCTOPUS_FIRMWARE_CANDIDATE.downloadPath;
$('#firmware-status').textContent = `${OCTOPUS_FIRMWARE_CANDIDATE.candidateId} · ${OCTOPUS_FIRMWARE_CANDIDATE.bytes.toLocaleString()} bytes · physical flash unverified`;
for (const input of hardware.endstops) {
  const row = document.createElement('tr');
  for (const text of [input.axis, `${input.connector} SIG`, input.gpio]) { const td = document.createElement('td'); td.textContent = text; row.append(td); }
  $('#endstop-map').append(row);
}
$('#power-baseline').textContent = `Octopus main supply: ${hardware.controllerVoltage} V. Drive power: ${hardware.driverSetup.power}.`;
$('#driver-baseline').textContent = `CL57T V4.1 baseline: S1 ${hardware.driverSetup.s1}; S3 ${hardware.driverSetup.s3}. S2 switches 1–8: ${hardware.driverSetup.switches.join(' / ')}.`;
$('#direction-baseline').textContent = hardware.driverSetup.direction;
$('#home-rule').textContent = hardware.homeRule; $('#logic-rule').textContent = hardware.logicRule;
const position = document.createElement('div'); position.className = 'position-readout';
position.innerHTML = `<div class="position-heading"><span>Work position · mm</span><small id="position-status">No live position</small></div><div class="position-axes">${['x','y','z'].map(axis => `<div><span>${axis.toUpperCase()}</span><output id="position-${axis}">—</output></div>`).join('')}</div>`;
panel.querySelector('.native-connection').append(position);
const inputs = card('inputs-card', 'wire', ''); wire.after(inputs);
const setup = card('setup-card', 'setup', ''); commissioningDrawer.before(setup);
const tune = card('tune-card', 'setup', ''); setup.after(tune);
calibrationUI = mountFirstRunCalibration({ root:tune, getSnapshot:currentSnapshot, request:controls.calibration });
setupUI = mountFirstRunSetup({ root:setup, getSnapshot:currentSnapshot,
  getRecord:() => loadWiringEvidence().commissioning,
  getContext:() => firstRunEvidenceContext(currentSnapshot(), loadMachineIdentity().machineId),
  onCheck:id => evidenceUI?.selectCheck(id), onStage:openStage, onTool:openTool,
  onGroup:() => applyFocusedLayout() });
const evidence = document.createElement('div'); evidence.id = 'first-run-evidence';
setupUI.evidenceSlot.append(evidence);
evidenceUI = mountFirstRunEvidence({ root:evidence, getSnapshot:currentSnapshot,
  onLoad:bundle => controls.loadEvidence(bundle), onChange:() => setupUI.render() });
// The task list owns the check selection in the simple workspace. Keep the
// native evidence form focused on one item instead of duplicating the list.
evidence.querySelector('[data-evidence-check]').closest('label').hidden = true;
const nextRecord = document.createElement('button');
nextRecord.type = 'button'; nextRecord.textContent = 'Find next unsaved check';
nextRecord.dataset.nextRecord = '';
nextRecord.addEventListener('click', setupUI.nextRecord);
evidence.append(nextRecord);
setupUI.selectGroup(setupUI.getSelectedGroup());
inputsUI = mountFirstRunInputs({ root:inputs, getSnapshot:currentSnapshot, onUseEvidence:async file => {
  if (!setupUI.selectCheck('stock_limit_harness')) throw new Error('Unable to locate the stock limit harness check.');
  showView('setup');
  await evidenceUI.useArtifact(file, { checkId:'stock_limit_harness',
    notes:'Operator-labelled raw input observations attached. Verify the full harness criterion separately; this log does not measure voltage or establish motion-stop performance.' });
  setupUI.recordDetails.open = true; evidence.scrollIntoView({ behavior:'smooth', block:'start' });
  return { attached:true };
} });
const preview = card('preview-card', 'cut', '');
panel.querySelector('.native-program-controls').after(preview);
jobUI = mountFirstRunJob({ root:preview, getSnapshot:currentSnapshot, onReviewChange:updateRunReview });
panel.querySelector('#native-air-run').addEventListener('change', () => jobUI.setMode(panel.querySelector('#native-air-run').checked));

function applyFocusedLayout() {
  if (!setupUI) return;
  const group = setupUI.getSelectedGroup();
  tune.hidden = currentView !== 'setup' || group !== 'travel';
  motionDrawer.hidden = currentView === 'wire' || (currentView === 'setup' && !['motors','home','travel','probe','job'].includes(group) && !snapshot?.commissioning?.session);
  outputDrawer.hidden = currentView === 'wire' || (currentView === 'setup' && group !== 'spindle' && !snapshot?.commissioning?.session?.capabilities?.includes('outputs'));
  const workflows = panel.querySelector('[data-native-workflows]');
  if (workflows) workflows.hidden = currentView !== 'cut' && !(currentView === 'setup' && ['probe','job'].includes(group));
  panel.dataset.currentView = currentView;
}
function scrollTo(element) { element?.scrollIntoView({ behavior:'smooth', block:'start' }); }
function openStage(id) {
  showView('setup'); controls.selectStage(id); commissioningDrawer.open = true; scrollTo(commissioningDrawer);
}
function openMotion() { motionDrawer.hidden = false; motionDrawer.open = true; scrollTo(motionDrawer); }
function openTool(tool) {
  if (tool === 'wire' || tool === 'inputs') { showView('wire'); scrollTo(tool === 'inputs' ? inputs : wire); return; }
  if (tool === 'cut') { showView('cut'); scrollTo(panel.querySelector('.native-program-controls')); return; }
  showView('setup');
  if (tool === 'calibration') { setupUI.selectGroup('travel'); scrollTo(tune); }
  else if (tool === 'outputs') { outputDrawer.hidden = false; outputDrawer.open = true; scrollTo(outputDrawer); }
  else openMotion();
}

function showView(view) {
  if (!['wire','setup','cut'].includes(view)) return;
  currentView = view; controls.showView(view); applyFocusedLayout();
  try { localStorage.setItem('mr1-first-run-view-v1', view); } catch { /* UI preference only. */ }
  for (const button of document.querySelectorAll('[data-view]')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'step'); else button.removeAttribute('aria-current');
  }
}
function updatePositions() {
  const status = snapshot?.status;
  const receivedAt = typeof status?.receivedAt === 'number' ? status.receivedAt : Date.parse(status?.receivedAt);
  const fresh = serviceAvailable && snapshot?.connected && Number.isFinite(receivedAt) && Date.now() - receivedAt >= 0 && Date.now() - receivedAt < 1500;
  const metric = snapshot?.preflight?.settings?.some(setting => setting.id === 13 && setting.actual === 0 && setting.status === 'PASS');
  for (const axis of ['x','y','z']) $(`#position-${axis}`).textContent = fresh && metric ? fixed(status.position?.work?.[axis]) : '—';
  $('#position-status').textContent = fresh && metric ? (status.homing?.complete ? 'Homed · live' : 'Not fully homed · live') : 'No verified live position';
  calibrationUI?.render();
  inputsUI?.render();
}
function updateRunReview() {
  const run = panel.querySelector('[data-command="run"]');
  const session = snapshot?.commissioning?.session;
  const permitted = snapshot?.motionQualified || (session?.active && session.capabilities?.includes('run'));
  run.disabled = !serviceAvailable || !snapshot?.armed || snapshot?.busy || !permitted || snapshot?.job?.state !== 'loaded' || !jobUI?.getReviewState().reviewed;
}
function update() {
  guide = buildFirstRunGuide(currentSnapshot());
  $('#next-title').textContent = guide.nextAction.label; $('#next-detail').textContent = guide.nextAction.detail;
  for (const step of guide.steps) $(`[data-step-state="${step.id}"]`).textContent = ({ unknown:'Awaiting checks', 'needs-evidence':'Record checks', pending:'Upcoming', available:'Available', active:'In progress', recorded:'Evidence recorded' })[step.state] ?? step.state;
  if (serviceAvailable) {
    $('#service-error').hidden = true;
    $('#service-state').textContent = snapshot?.connected ? (snapshot.armed ? 'Controller armed' : 'Controller connected · disarmed') : 'Local service ready · board disconnected';
  }
  $('#advanced-link').setAttribute('aria-disabled', snapshot?.armed || snapshot?.busy ? 'true' : 'false');
  evidenceUI?.render(); setupUI?.render(); jobUI?.render(currentSnapshot());
  applyFocusedLayout(); updatePositions(); updateRunReview(); updateHelpButton();
}
$('#wire-to-setup').addEventListener('click', () => showView('setup'));
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => showView(button.dataset.view));
$('#next-action').addEventListener('click', () => {
  if (guide.nextAction.checkId) {
    showView('setup'); setupUI.selectCheck(guide.nextAction.checkId);
    evidence.scrollIntoView({ behavior:'smooth', block:'start' }); return;
  }
  const target = guide.nextAction.target;
  if (target === 'native' && !guide.nextAction.stageId && guide.nextAction.id !== 'review-homing') {
    scrollTo(panel.querySelector('.native-connection')); return;
  }
  if (target === 'program') { openTool('cut'); return; }
  if (guide.nextAction.id === 'review-homing') { showView('cut'); openMotion(); return; }
  if (guide.nextAction.id === 'continue-stage' && ['air-run','cut-trial'].includes(guide.nextAction.stageId)) { openTool('cut'); return; }
  if (guide.nextAction.id === 'import-evidence') {
    showView('setup'); setupUI.nextRecord(); return;
  }
  if (guide.nextAction.stageId) { openStage(guide.nextAction.stageId); return; }
  if (target === 'calibration') { openTool('calibration'); return; }
  showView(target === 'wiring' ? 'wire' : target === 'program' ? 'cut' : 'setup');
  const selector = target === 'wiring' ? '.wire-card' : target === 'commissioning' || target === 'recovery' ? '[data-commissioning]' : '.native-connection';
  const element = panel.querySelector(selector); if (element?.tagName === 'DETAILS') element.open = true;
  element?.scrollIntoView({ behavior:'smooth', block:'start' });
});
$('#advanced-link').addEventListener('click', event => {
  if (snapshot?.armed || snapshot?.busy) { event.preventDefault(); $('#service-error').hidden = false; $('#service-error').textContent = 'Disarm and finish the current operation before switching workspaces.'; }
});

async function helpRequest(path, input) {
  const response = await fetch(path, { ...(input === undefined ? {} : { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(input) }), signal:AbortSignal.timeout(35000) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error ?? 'The local service rejected the request.'); return result;
}
function updateHelpButton() {
  $('#help-ask').disabled = helpPending || !$('#help-model').value || Boolean(snapshot?.armed || snapshot?.busy);
  $('#help-refresh').disabled = helpPending;
}
$('#open-help').addEventListener('click', () => { $('#help-panel').hidden = false; $('#help-question').focus(); });
$('#close-help').addEventListener('click', () => { $('#help-panel').hidden = true; $('#open-help').focus(); });
$('#help-model').addEventListener('change', updateHelpButton);
$('#help-refresh').addEventListener('click', async () => {
  helpPending = true; updateHelpButton(); $('#help-status').textContent = 'Checking this PC for downloaded local models…';
  $('#help-model').replaceChildren(new Option('Choose an installed model', ''));
  try {
    const result = await helpRequest('/api/help/models');
    for (const model of result.models ?? []) $('#help-model').add(new Option(`${model.name}${model.parameterSize ? ` · ${model.parameterSize}` : ''}`, model.name));
    $('#help-status').textContent = result.message;
  } catch { $('#help-status').textContent = 'Local AI unavailable. Start the local controller service and Ollama with a downloaded local model. Machine operation does not require AI.'; }
  finally { helpPending = false; updateHelpButton(); }
});
$('#help-form').addEventListener('submit', async event => {
  event.preventDefault(); if (helpPending || $('#help-ask').disabled) return;
  helpPending = true; updateHelpButton(); $('#help-status').textContent = 'Thinking on this PC…'; $('#help-answer').textContent = ''; $('#help-time').textContent = '';
  try {
    const result = await helpRequest('/api/help/ask', { model:$('#help-model').value, question:$('#help-question').value });
    $('#help-status').textContent = result.message;
    $('#help-answer').textContent = result.answer ?? '';
    if (result.capturedAt) $('#help-time').textContent = `Status captured ${new Date(result.capturedAt).toLocaleTimeString()} · explanation only`;
  } catch (error) { $('#help-status').textContent = `Local AI unavailable: ${error.message}`; }
  finally { helpPending = false; updateHelpButton(); }
});
let savedView = 'wire';
try { savedView = localStorage.getItem('mr1-first-run-view-v1') ?? 'wire'; } catch { /* Safe offline default. */ }
showView(['wire','setup','cut'].includes(savedView) ? savedView : 'wire'); updateRunReview();
const positionTimer = setInterval(updatePositions, 250);
window.addEventListener('beforeunload', () => { clearInterval(positionTimer); jobUI?.destroy(); });
