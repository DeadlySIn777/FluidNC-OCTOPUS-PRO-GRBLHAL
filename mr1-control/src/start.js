import { mountNativeControlPanel } from './native-control-panel.js';
import { buildFirstRunGuide, getFirstRunHardware, calculateScaleCandidate } from './first-run-guide.js';
import { mountFirstRunEvidence } from './first-run-evidence.js';
import { parseGcodeProgramAsync } from './gcode-parser-client.js';
import './start.css';

const $ = selector => document.querySelector(selector);
const hardware = getFirstRunHardware();
let snapshot = null, currentView = 'wire', reviewedSource = null, guide = buildFirstRunGuide();
let evidenceUI = null, helpPending = false, serviceAvailable = false;
let scaleBinding = null;
const fixed = value => Number.isFinite(value) ? value.toFixed(3) : '—';
const card = (className, regions, html) => {
  const element = document.createElement('section');
  element.className = `start-card ${className}`; element.dataset.nativeRegion = regions; element.innerHTML = html;
  return element;
};
$('#hardware-line').textContent = `${hardware.controller} · ${hardware.motorCount} ${hardware.driver} drives`;
const controls = mountNativeControlPanel({
  container: $('#controller'), connectTelemetry: () => {},
  getReviewedSource: () => $('#preview-reviewed')?.checked ? reviewedSource : null,
  loadPreview: async (source, name) => {
    reviewedSource = null; $('#preview-reviewed').checked = false;
    $('#preview-reviewed').disabled = true; $('#preview-stats').textContent = `Reading ${name}…`;
    $('#program-source').textContent = ''; $('#path-preview').replaceChildren();
    try {
      const job = await parseGcodeProgramAsync(source, { name });
      renderPreview(job, source); reviewedSource = source;
      $('#preview-reviewed').disabled = false;
      return source;
    } catch (error) {
      $('#preview-stats').textContent = `Preview unavailable: ${error.message}`;
      throw error;
    }
  },
  onState: state => { snapshot = state; serviceAvailable = !state.linkLost && !state.serviceStopped; update(); },
  onUnavailable: error => {
    serviceAvailable = false;
    $('#service-state').textContent = error?.serviceStopped ? 'Local service closed' : 'Local service unavailable';
    $('#service-error').hidden = false;
    $('#service-error').textContent = 'The local controller is unavailable. On the machine PC, start START-MR1-NATIVE.cmd (installed package) or START-MR1-SOURCE.cmd (source checkout). The startup check shows any missing installation files.';
    scaleBinding = null;
    if ($('#scale-current')) { $('#scale-current').value = ''; $('#scale-result').textContent = 'Readback unavailable. Reconnect before using a scale candidate.'; }
    updatePositions();
  },
});
const panel = controls.panel;
const wire = card('wire-card', 'wire', `<p class="eyebrow">FINISH THE WIRING</p><h2>Four independent home inputs</h2>
  <p>For a verified bare mechanical NC switch, use the controller signal and GND through the specified input protection. Leave the header’s 5 V cavity unused.</p>
  <table><thead><tr><th>Home switch</th><th>Octopus signal</th><th>MCU pin</th></tr></thead><tbody id="endstop-map"></tbody></table>
  <p class="callout">Identify the switch before connecting it. Powered stock wiring must use the qualified isolated circuit. A shared Y-right / Z output must be separated into independent inputs.</p>
  <div class="link-row"><a href="/wiring/visual/index.html#octopus" target="_blank" rel="noopener">Open exact wiring guide ↗</a><button type="button" id="wire-to-setup">Continue to setup →</button></div>
  <details><summary>Existing hardware baseline</summary><p id="power-baseline"></p><p id="driver-baseline"></p><p id="direction-baseline"></p><p id="home-rule"></p><p id="logic-rule"></p></details>`);
panel.querySelector('.native-connection').after(wire);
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
const tune = card('tune-card', 'setup', `<p class="eyebrow">CHECK MEASURED TRAVEL</p><h2>Verify the distance before increasing speed</h2>
  <p>Use the bounded jog for your current test stage, measure actual travel, then calculate a scale candidate. This form never moves the axis or writes a setting.</p>
  <div class="native-row"><label>Axis<select id="scale-axis"><option value="x">X · $100</option><option value="y">Y · $101</option><option value="z">Z · $102</option></select></label><label>Current scale, steps/mm<input id="scale-current" type="number" min="0.000001" step="any" placeholder="Controller readback"></label></div>
  <p id="scale-baseline" class="native-note"></p><div class="native-row"><label>Commanded travel, mm<input id="scale-commanded" type="number" min="0.000001" step="any" placeholder="Actual jog command"></label><label>Measured travel, mm<input id="scale-measured" type="number" min="0.000001" step="any" placeholder="Your measurement"></label></div>
  <button type="button" id="calculate-scale">Calculate candidate</button><p id="scale-result" role="status">No measurement entered.</p>
  <p class="native-note">A correction changes the controller profile and invalidates earlier calibration evidence. Record the candidate for a reviewed controller-profile update, then reconnect, read back and remeasure. Applying that profile change is not available on this page. Matching travel needs no scale change.</p>`);
panel.querySelector('[data-commissioning]').after(tune);
const evidence = card('evidence-card', 'setup', '<p class="eyebrow">RECORD THE ACTUAL CHECK</p><h2>Setup evidence</h2><div id="first-run-evidence"></div>');
tune.after(evidence);
evidenceUI = mountFirstRunEvidence({ root: $('#first-run-evidence'), getSnapshot: () => snapshot, onLoad: bundle => controls.loadEvidence(bundle) });
const preview = card('preview-card', 'cut', `<p class="eyebrow">REVIEW THE JOB</p><h2>Toolpath preview</h2><p id="preview-stats">Load an NC file using the program controls.</p>
  <svg id="path-preview" viewBox="0 0 800 360" role="img" aria-label="Program XY toolpath preview"></svg><p class="native-note">XY projection in program coordinates. Blue: cutting moves. Gray: rapids. This preview does not verify stock, clamps or machine clearance.</p>
  <ul id="preview-warnings"></ul><details><summary>Exact loaded program</summary><pre id="program-source">No file loaded.</pre></details>
  <label class="native-confirm"><input id="preview-reviewed" type="checkbox" disabled> I reviewed this program, tool, work zero, stock and clamps</label>`);
panel.querySelector('.native-program-controls').after(preview);

function showView(view) {
  if (!['wire','setup','cut'].includes(view)) return;
  currentView = view; controls.showView(view);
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
}
function updateRunReview() {
  const run = panel.querySelector('[data-command="run"]');
  const session = snapshot?.commissioning?.session;
  const permitted = snapshot?.motionQualified || (session?.active && session.capabilities?.includes('run'));
  run.disabled = !snapshot?.armed || snapshot?.busy || !permitted || snapshot?.job?.state !== 'loaded' || !$('#preview-reviewed')?.checked || !reviewedSource;
}
function update() {
  guide = buildFirstRunGuide(snapshot);
  $('#next-title').textContent = guide.nextAction.label; $('#next-detail').textContent = guide.nextAction.detail;
  for (const step of guide.steps) $(`[data-step-state="${step.id}"]`).textContent = ({ unknown:'Awaiting checks', 'needs-evidence':'Record checks', pending:'Upcoming', available:'Available', active:'In progress', recorded:'Evidence recorded' })[step.state] ?? step.state;
  if (serviceAvailable) {
    $('#service-error').hidden = true;
    $('#service-state').textContent = snapshot?.connected ? (snapshot.armed ? 'Controller armed' : 'Controller connected · disarmed') : 'Local service ready · board disconnected';
  }
  $('#advanced-link').setAttribute('aria-disabled', snapshot?.armed || snapshot?.busy ? 'true' : 'false');
  const binding = serviceAvailable && snapshot?.connected && snapshot?.preflight?.preflightPassed && !snapshot?.fault ? `${snapshot.port}:${snapshot.preflight?.configurationFingerprint}` : null;
  if (binding !== scaleBinding) { scaleBinding = binding; scaleBaseline(); }
  evidenceUI?.render(); updatePositions(); updateRunReview(); updateHelpButton();
}
function scaleBaseline() {
  const axis = $('#scale-axis').value;
  $('#scale-baseline').textContent = `Configured baseline: ${hardware.baselineScales[axis]} steps/mm. This is not a measured calibration.`;
  const value = snapshot?.preflight?.settings?.find(setting => setting.id === { x:100,y:101,z:102 }[axis])?.actual;
  $('#scale-current').value = serviceAvailable && snapshot?.connected && snapshot?.preflight?.preflightPassed && !snapshot?.fault && Number.isFinite(value) ? value : '';
  $('#scale-result').textContent = 'No measurement entered.';
}
$('#scale-axis').addEventListener('change', scaleBaseline);
$('#calculate-scale').addEventListener('click', () => {
  const result = calculateScaleCandidate({ currentScale: Number($('#scale-current').value), commandedDistance: Number($('#scale-commanded').value), measuredDistance: Number($('#scale-measured').value) });
  $('#scale-result').textContent = result.ok ? `Candidate: ${result.candidateScale.toFixed(6)} steps/mm (${result.changePercent >= 0 ? '+' : ''}${result.changePercent.toFixed(3)}%). ${result.note} ${(result.warnings ?? []).join(' ')}` : result.errors.join(' ');
});
$('#wire-to-setup').addEventListener('click', () => showView('setup'));
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => showView(button.dataset.view));
$('#next-action').addEventListener('click', () => {
  if (guide.nextAction.checkId) {
    showView('setup'); evidenceUI.selectCheck(guide.nextAction.checkId);
    evidence.scrollIntoView({ behavior:'smooth', block:'start' }); return;
  }
  const target = guide.nextAction.target;
  if (guide.nextAction.stageId) controls.selectStage(guide.nextAction.stageId);
  showView(target === 'wiring' ? 'wire' : target === 'program' ? 'cut' : 'setup');
  const selector = target === 'wiring' ? '.wire-card' : target === 'program' ? '.native-program-controls' : target === 'commissioning' || target === 'recovery' ? '[data-commissioning]' : '.native-connection';
  const element = panel.querySelector(selector); if (element?.tagName === 'DETAILS') element.open = true;
  element?.scrollIntoView({ behavior:'smooth', block:'start' });
});
$('#preview-reviewed').addEventListener('change', updateRunReview);
$('#advanced-link').addEventListener('click', event => {
  if (snapshot?.armed || snapshot?.busy) { event.preventDefault(); $('#service-error').hidden = false; $('#service-error').textContent = 'Disarm and finish the current operation before switching workspaces.'; }
});

function renderPreview(job, source) {
  $('#preview-stats').textContent = `${job.name} · ${job.lineCount.toLocaleString()} lines · span X ${fixed(job.span.x)}, Y ${fixed(job.span.y)}, Z ${fixed(job.span.z)} mm`;
  $('#program-source').textContent = source;
  $('#preview-warnings').replaceChildren(...job.warnings.map(warning => { const li = document.createElement('li'); li.textContent = warning; return li; }));
  const svg = $('#path-preview'); const ns = 'http://www.w3.org/2000/svg';
  const scale = Math.min(752 / Math.max(job.span.x, 1), 312 / Math.max(job.span.y, 1));
  const point = p => `${(24 + (p.x - job.bounds.min.x) * scale).toFixed(2)},${(336 - (p.y - job.bounds.min.y) * scale).toFixed(2)}`;
  // Every parsed segment is drawn. No thinning may conceal a travel excursion.
  for (const type of ['rapid','cut']) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', job.segments.filter(segment => segment.type === type).map(segment => `M${point(segment.from)} L${point(segment.to)}`).join(' '));
    path.setAttribute('class', `toolpath-${type}`); svg.append(path);
  }
}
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
scaleBaseline(); showView('wire'); updateRunReview();
const positionTimer = setInterval(updatePositions, 250);
window.addEventListener('beforeunload', () => clearInterval(positionTimer));
