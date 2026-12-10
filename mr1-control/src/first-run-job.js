import { parseGcodeProgramAsync } from './gcode-parser-client.js';
import { parseLine } from './vendor/gcode-parser-browser.js';
import { validateMr1Nc } from './nc-safety-validator.js';
import { sha256TextHex } from './browser-crypto.js';

export const FIRST_RUN_JOB_VIEWS = Object.freeze({ xy:'XY · top', xz:'XZ · front', yz:'YZ · side', iso:'Isometric' });
const AXES = ['x','y','z'];
const NS = 'http://www.w3.org/2000/svg';
const ASPECT = 960 / 520;
const HASH = /^[0-9a-f]{64}$/i;
const finitePoint = point => point && AXES.every(axis => Number.isFinite(point[axis]));
const format = value => Number.isFinite(value) ? Number(value.toFixed(6)).toString() : '—';
const failure = message => { throw new Error(message); };
const abort = signal => { if (signal?.aborted) throw Object.assign(new Error('A newer file or view replaced this preview.'), { name:'AbortError' }); };
const yieldPage = () => new Promise(resolve => setTimeout(resolve, 0));

export function projectJobPoint(point, view = 'xy') {
  if (!finitePoint(point) || !Object.hasOwn(FIRST_RUN_JOB_VIEWS, view)) failure('Toolpath projection needs finite XYZ coordinates and a supported view.');
  if (view === 'xy') return { u:point.x, v:-point.y };
  if (view === 'xz') return { u:point.x, v:-point.z };
  if (view === 'yz') return { u:point.y, v:-point.z };
  return { u:(point.x - point.y) / Math.sqrt(2), v:(point.x + point.y) / Math.sqrt(6) - point.z * Math.sqrt(2 / 3) };
}

// Two SVG paths contain every parsed segment, including a separate M/L pair
// for discontinuities. No thinning or connecting unrelated source moves.
export async function projectFirstRunJob(job, view = 'xy', { signal } = {}) {
  if (!Array.isArray(job?.segments) || !job.segments.length) failure('No parsed motion is available to draw.');
  const pieces = { rapid:[], cut:[] }, counts = { rapid:0, cut:0 };
  let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
  for (let index = 0; index < job.segments.length; index++) {
    if (index % 10000 === 0) { abort(signal); if (index) await yieldPage(); }
    const segment = job.segments[index];
    if (!Object.hasOwn(pieces, segment.type)) failure('An unsupported parsed move cannot be hidden from the review.');
    const from = projectJobPoint(segment.from, view), to = projectJobPoint(segment.to, view);
    minU = Math.min(minU, from.u, to.u); maxU = Math.max(maxU, from.u, to.u);
    minV = Math.min(minV, from.v, to.v); maxV = Math.max(maxV, from.v, to.v);
    pieces[segment.type].push(`M${format(from.u)},${format(from.v)}L${format(to.u)},${format(to.v)}`);
    counts[segment.type]++;
  }
  abort(signal);
  const width = Math.max(maxU - minU, (maxV - minV) * ASPECT, 1) * 1.16, height = width / ASPECT;
  if (![minU,minV,maxU,maxV,width,height].every(Number.isFinite)) failure('The projected coordinate range cannot be represented.');
  return { view, paths:{ rapid:pieces.rapid.join(' '), cut:pieces.cut.join(' ') }, counts,
    segmentCount:counts.rapid + counts.cut, bounds:{ minU,minV,maxU,maxV },
    fit:{ x:(minU + maxU - width) / 2, y:(minV + maxV - height) / 2, width,height } };
}

export function describeFirstRunJob(source, job) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const units = new Set(), workOffsets = new Set(), tools = new Set(), omitted = [];
  const drawnLines = new Set((job?.segments ?? []).map(segment => segment.sourceLine));
  let activeUnits = null, hiddenReposition = false;
  for (let index = 0; index < lines.length; index++) {
    const parsed = parseLine(lines[index], { lineMode:'stripped' });
    const codes = parsed.words.filter(([letter]) => letter === 'G').map(([,value]) => value);
    for (const code of codes) {
      if (code === 20 || code === 21) { activeUnits = code; units.add(code); }
      if (code >= 54 && code <= 59.3) workOffsets.add(`G${code}`);
    }
    for (const [letter,value] of parsed.words) if (letter === 'T') tools.add(value);
    const axes = parsed.words.filter(([letter]) => ['X','Y','Z'].includes(letter));
    const machine = codes.find(code => [28,30,53].includes(code));
    const probing = codes.find(code => code >= 38.2 && code <= 38.5);
    if (machine !== undefined) {
      omitted.push({ line:index + 1, source:lines[index], reason:`G${machine} machine-reference motion is not drawn.`,
        targets:axes.map(([axis,value]) => `${axis}${format(value * (activeUnits === 20 ? 25.4 : 1))} mm${activeUnits === null ? ' (units undeclared)' : ''}`).join(', ') });
      hiddenReposition = true;
    } else if (probing !== undefined) {
      omitted.push({ line:index + 1, source:lines[index], reason:`G${probing} probing is not part of this cutting-path drawing.`, targets:'' });
    } else if (hiddenReposition && axes.length) {
      if (!drawnLines.has(index + 1)) omitted.push({ line:index + 1, source:lines[index],
        reason:'The first work reposition after hidden machine motion is omitted by the parser.', targets:'' });
      hiddenReposition = false;
    }
  }
  const zSegments = (job?.segments ?? []).filter(segment => Math.abs(segment.to.z - segment.from.z) > 1e-7);
  return { lines, units:[...units], sourceUnits:units.size === 0 ? 'Units undeclared; parser assumes mm'
    : units.size > 1 ? 'Mixed G20 inches / G21 mm' : units.has(20) ? 'G20 inches' : 'G21 mm',
    workOffsets:[...workOffsets], tools:[...tools], omitted,
    zMotion:{ segments:zSegments.length, sourceLines:new Set(zSegments.map(segment => segment.sourceLine)).size,
      totalTravelMm:zSegments.reduce((sum, segment) => sum + Math.abs(segment.to.z - segment.from.z), 0),
      rising:zSegments.filter(segment => segment.to.z > segment.from.z).length,
      descending:zSegments.filter(segment => segment.to.z < segment.from.z).length } };
}

// This component reviews files. It has no network, serial, motion or settings
// callbacks; the native loader and sender remain the only command path.
export function mountFirstRunJob({ root, getSnapshot = () => null, onReviewChange = () => {}, onStateChange = () => {} }) {
  const document = root.ownerDocument;
  let snapshot = getSnapshot(), current = null, view = 'xy', camera = null, fitted = null;
  let loadEpoch = 0, viewEpoch = 0, loading = false, drawing = false, destroyed = false, error = null;
  let loadAbort = null, viewAbort = null, selectedMode = false, approval = null, lastNotification = null, drag = null;
  const listeners = [];
  root.classList.add('job-review');
  root.innerHTML = `<p class="eyebrow">CUT / REVIEW THE EXACT PROGRAM</p><h2 data-job-name>Toolpath review</h2>
    <p id="preview-stats" role="status">Load an NC file using the program controls.</p>
    <div class="job-toolbar" role="toolbar" aria-label="Toolpath views">
      <div class="job-viewports" aria-label="Projection">${Object.entries(FIRST_RUN_JOB_VIEWS).map(([key,label]) => `<button type="button" data-job-view="${key}" aria-pressed="${key === 'xy'}">${label}</button>`).join('')}</div>
      <div class="job-camera"><button type="button" data-job-camera="fit">Fit all</button><button type="button" data-job-camera="in" aria-label="Zoom in">Zoom +</button><button type="button" data-job-camera="out" aria-label="Zoom out">Zoom −</button><output data-job-zoom>100%</output></div>
      <div class="job-pan" aria-label="Pan the drawing"><button type="button" data-job-pan="left" aria-label="Pan left">←</button><button type="button" data-job-pan="up" aria-label="Pan up">↑</button><button type="button" data-job-pan="down" aria-label="Pan down">↓</button><button type="button" data-job-pan="right" aria-label="Pan right">→</button></div>
    </div>
    <svg id="path-preview" class="job-plot" viewBox="-1 -1 2 2" role="img" tabindex="0" aria-label="Toolpath drawing. Arrow keys pan, plus and minus zoom, F fits all moves." aria-describedby="job-plot-help">
      <g data-job-paths><path class="toolpath-rapid" data-job-path="rapid" fill="none" stroke="#879da8" stroke-width="1.4" vector-effect="non-scaling-stroke"></path><path class="toolpath-cut" data-job-path="cut" fill="none" stroke="#64d4e8" stroke-width="1.7" vector-effect="non-scaling-stroke"></path></g>
      <g data-job-highlight></g><g data-job-markers></g><g data-job-axes></g>
    </svg>
    <p id="job-plot-help" class="native-note">Drag to pan · wheel or + / − to zoom · F to fit. Gray dashed: rapid. Blue: feed motion. Yellow: selected source line. Every parsed segment remains in the drawing.</p>
    <div class="job-metrics"><p data-job-units>Drawing units: mm</p><p data-job-z>No Z motion loaded.</p></div>
    <table class="job-ranges"><caption>Drawn work-coordinate ranges · mm</caption><thead><tr><th>Axis</th><th>Minimum</th><th>Maximum</th><th>Span</th></tr></thead><tbody>${AXES.map(axis => `<tr data-job-range="${axis}"><th>${axis.toUpperCase()}</th><td data-min>—</td><td data-max>—</td><td data-span>—</td></tr>`).join('')}</tbody></table>
    <p class="job-notice">This drawing uses program coordinates. It does not establish work zero, stock, tool reach, clamp clearance or the actual starting position. Machine-coordinate and omitted repositioning moves must also be reviewed in the source.</p>
    <section class="job-omissions" data-job-omissions hidden><h3>Moves the parser does not draw</h3><p class="native-note">These lines remain in the exact program sent to the controller.</p><ul data-job-omitted-lines></ul></section>
    <p class="job-notice" data-job-multiple-wcs hidden>Multiple work offsets are drawn at one shared origin. Their physical separation is unknown here; review each setup and the transitions in the exact source.</p>
    <section class="job-issues"><p data-job-validation>No controller checks yet.</p><ul data-job-blockers></ul><ul id="preview-warnings"></ul><p data-job-error role="alert" hidden></p></section>
    <div class="job-line-review"><label>Inspect source line <input data-job-line type="number" min="1" step="1" value="1" disabled></label><button type="button" data-job-line-step="-1">Previous line</button><button type="button" data-job-line-step="1">Next line</button><p data-job-line-detail>No source selected.</p><pre data-job-line-source></pre></div>
    <details class="job-source"><summary>Exact source and SHA-256</summary><p><code data-job-hash>No file loaded</code></p><pre id="program-source">No file loaded.</pre></details>
    <label class="native-confirm job-review-confirm"><input id="preview-reviewed" type="checkbox" disabled> I reviewed this exact program, the omitted moves, tool, work zero, stock and clamps</label>
    <p data-job-review-state role="status">No program reviewed.</p>`;
  const $ = selector => root.querySelector(selector);
  const svg = $('#path-preview');
  const on = (element, event, callback, options) => { element.addEventListener(event, callback, options); listeners.push(() => element.removeEventListener(event, callback, options)); };
  const svgElement = (name, attributes = {}) => {
    const element = document.createElementNS(NS, name);
    for (const [key,value] of Object.entries(attributes)) element.setAttribute(key, String(value));
    return element;
  };
  function contextKey(state) {
    return JSON.stringify({ connected:state?.connected === true, port:state?.port ?? null, connectionId:state?.connectionId ?? null,
      fingerprint:state?.preflight?.configurationFingerprint ?? null, wco:state?.status?.position?.wco ?? null,
      tool:state?.status?.tool ?? null, wcs:state?.status?.workCoordinateSystem ?? null });
  }
  function eligibility() {
    if (destroyed || loading || drawing) return { ready:false, reason:loading ? 'Reading the new file…' : 'Preparing the drawing…' };
    if (!current?.job || error) return { ready:false, reason:error ?? 'Load and inspect a program first.' };
    if (!current.validation.ok) return { ready:false, reason:'Correct the listed controller blockers and reload the file.' };
    if (snapshot?.linkLost || snapshot?.serviceStopped || snapshot?.fault) return { ready:false, reason:'Controller state is unavailable. Reconnect and review the file again.' };
    if (selectedMode !== current.airRun) return { ready:false, reason:'Program mode changed. Reload this file in the selected cutting or air-run mode.' };
    const loadedHash = snapshot?.program?.sha256;
    if (!HASH.test(loadedHash ?? '') || loadedHash.toUpperCase() !== current.sha256) return { ready:false, reason:'Waiting for the native controller to load this exact source. Preview alone cannot authorize a run.' };
    if (snapshot.program.airRun !== current.airRun) return { ready:false, reason:'The native program mode differs from this review. Reload the file in the intended mode.' };
    if (snapshot.program.validation?.ok === false) return { ready:false, reason:'The native controller rejected the program. Review its blockers before reloading.' };
    return { ready:true, reason:'Exact source and program mode match the native controller. Review the job before running.' };
  }
  function reviewState() {
    const gate = eligibility();
    return { ...gate, reviewed:Boolean(gate.ready && approval && approval.sha256 === current?.sha256 && approval.context === contextKey(snapshot)),
      sourceSha256:current?.sha256 ?? null, loadedSha256:snapshot?.program?.sha256 ?? null,
      airRun:current?.airRun ?? null, selectedMode, view, loading, drawing, error,
      segmentCount:current?.job?.segments.length ?? 0, blockerCount:current?.validation?.blockers.length ?? 0,
      warningCount:current?.job?.warnings.length ?? 0, omittedCount:current?.description?.omitted.length ?? 0 };
  }
  function updateReview() {
    const gate = eligibility();
    if (approval && (!gate.ready || approval.context !== contextKey(snapshot) || approval.sha256 !== current?.sha256)) approval = null;
    $('#preview-reviewed').disabled = !gate.ready;
    $('#preview-reviewed').checked = Boolean(approval);
    const state = reviewState();
    $('[data-job-review-state]').textContent = state.reviewed
      ? 'This exact source is reviewed. Native homing, commissioning, ownership and run checks still apply.' : state.reason;
    const signature = JSON.stringify(state);
    if (signature !== lastNotification) {
      lastNotification = signature; onReviewChange(state); onStateChange(state);
    }
  }
  function cameraChanged() {
    if (!camera) return;
    svg.setAttribute('viewBox', [camera.x,camera.y,camera.width,camera.height].map(format).join(' '));
    $('[data-job-zoom]').textContent = `${Math.round(fitted.width / camera.width * 100)}%`;
    const group = $('[data-job-axes]'); group.replaceChildren();
    const anchor = { u:camera.x + camera.width * 0.09, v:camera.y + camera.height * 0.84 };
    const length = camera.width * 0.055, origin = { x:0,y:0,z:0 };
    for (const [axis,color] of [['x','#f58f91'],['y','#9ad58a'],['z','#87b8ff']]) {
      const tip = projectJobPoint({ ...origin, [axis]:length }, view);
      if (Math.hypot(tip.u, tip.v) < 1e-9) continue;
      group.append(svgElement('line', { x1:anchor.u,y1:anchor.v,x2:anchor.u + tip.u,y2:anchor.v + tip.v,stroke:color,'stroke-width':2,'vector-effect':'non-scaling-stroke' }));
      const label = svgElement('text', { x:anchor.u + tip.u,y:anchor.v + tip.v,'font-size':camera.width * 0.018,fill:color });
      label.textContent = axis.toUpperCase(); group.append(label);
    }
  }
  function fit() { if (fitted) { camera = { ...fitted }; cameraChanged(); } }
  function zoom(factor, anchor = { u:camera?.x + camera?.width / 2, v:camera?.y + camera?.height / 2 }) {
    if (!camera || !fitted) return;
    const width = Math.max(fitted.width / 50, Math.min(fitted.width * 10, camera.width / factor));
    const ratio = width / camera.width;
    camera = { x:anchor.u - (anchor.u - camera.x) * ratio, y:anchor.v - (anchor.v - camera.y) * ratio, width,height:width / ASPECT };
    cameraChanged();
  }
  function pan(direction) {
    if (!camera) return;
    const offsets = { left:[-1,0],right:[1,0],up:[0,-1],down:[0,1] };
    camera.x += offsets[direction][0] * camera.width * 0.15; camera.y += offsets[direction][1] * camera.height * 0.15;
    cameraChanged();
  }
  function inspectLine(number, focus = false) {
    if (!current?.description) return;
    const line = Math.max(1, Math.min(current.description.lines.length, Math.trunc(Number(number) || 1)));
    $('[data-job-line]').value = String(line);
    $('[data-job-line-source]').textContent = current.description.lines[line - 1];
    const segments = (current.job?.segments ?? []).filter(segment => segment.sourceLine === line);
    const group = $('[data-job-highlight]'); group.replaceChildren();
    for (const segment of segments) {
      const a = projectJobPoint(segment.from, view), b = projectJobPoint(segment.to, view);
      group.append(svgElement('line', { x1:a.u,y1:a.v,x2:b.u,y2:b.v,stroke:'#ffda73','stroke-width':3,'vector-effect':'non-scaling-stroke' }));
    }
    const omitted = current.description.omitted.find(item => item.line === line);
    $('[data-job-line-detail]').textContent = `Line ${line} · ${segments.length ? `${segments.length} drawn segment${segments.length === 1 ? '' : 's'} · ${segments[0].type === 'rapid' ? 'rapid' : 'feed'} · Z ${format(segments[0].from.z)} → ${format(segments.at(-1).to.z)} mm` : omitted?.reason ?? 'No drawn motion on this source line.'}`;
    if (focus) $('[data-job-line]').focus();
  }
  function issueRow(list, message, line = null) {
    const item = document.createElement('li');
    if (Number.isInteger(line) && line > 0) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = `Line ${line}`;
      button.dataset.jobSourceLine = line; item.append(button, document.createTextNode(` ${message}`));
    } else item.textContent = message;
    list.append(item);
  }
  function populate() {
    const job = current?.job, description = current?.description;
    $('[data-job-name]').textContent = current?.name ?? 'Toolpath review';
    $('#program-source').textContent = current?.source ?? 'No file loaded.';
    $('[data-job-hash]').textContent = current?.sha256 ? `SHA-256 ${current.sha256}` : 'No file loaded';
    $('#preview-stats').textContent = job
      ? `${current.name} · ${job.lineCount.toLocaleString()} source lines · ${job.segments.length.toLocaleString()} drawn segments · ${job.stats.rapids.toLocaleString()} rapid / ${job.stats.cuts.toLocaleString()} feed · ${job.stats.arcs} arcs`
      : loading ? 'Reading the exact source and building the preview…' : current ? 'This source could not be prepared for running.' : 'Load an NC file using the program controls.';
    $('[data-job-units]').textContent = description ? `${description.sourceUnits} · drawing and ranges in mm · ${description.workOffsets.join(', ') || 'No work offset declared'} · tools ${description.tools.map(tool => `T${tool}`).join(', ') || 'undeclared'}` : 'Drawing units: mm';
    $('[data-job-z]').textContent = job ? `Z moves: ${description.zMotion.sourceLines} source lines / ${description.zMotion.segments} segments · ${description.zMotion.descending} descending / ${description.zMotion.rising} rising · ${format(description.zMotion.totalTravelMm)} mm accumulated Z travel` : 'No Z motion loaded.';
    for (const axis of AXES) {
      const row = $(`[data-job-range="${axis}"]`);
      row.querySelector('[data-min]').textContent = format(job?.bounds.min[axis]);
      row.querySelector('[data-max]').textContent = format(job?.bounds.max[axis]);
      row.querySelector('[data-span]').textContent = format(job?.span[axis]);
    }
    $('[data-job-omissions]').hidden = !description?.omitted.length;
    $('[data-job-omitted-lines]').replaceChildren();
    for (const item of description?.omitted ?? []) issueRow($('[data-job-omitted-lines]'), `${item.reason} ${item.targets} ${item.source}`, item.line);
    $('[data-job-multiple-wcs]').hidden = (description?.workOffsets.length ?? 0) < 2;
    $('[data-job-blockers]').replaceChildren(); $('#preview-warnings').replaceChildren();
    for (const item of current?.validation?.blockers ?? []) issueRow($('[data-job-blockers]'), item.message, item.line);
    for (const message of job?.warnings ?? []) issueRow($('#preview-warnings'), message);
    for (const item of current?.validation?.warnings ?? []) issueRow($('#preview-warnings'), item.message, item.line);
    $('[data-job-validation]').textContent = current?.validation
      ? current.validation.ok ? 'The existing MR1 NC checks found no source blockers. This is not a physical clearance or setup check.'
        : `${current.validation.blockers.length} controller blocker${current.validation.blockers.length === 1 ? '' : 's'} must be corrected before loading.` : 'No controller checks yet.';
    $('[data-job-error]').hidden = !error; $('[data-job-error]').textContent = error ?? '';
    $('[data-job-line]').disabled = !description; $('[data-job-line]').max = description?.lines.length ?? 1;
    if (description) inspectLine(1);
  }
  async function drawProjection() {
    const active = ++viewEpoch, job = current?.job;
    viewAbort?.abort(); viewAbort = new AbortController();
    if (!job) return;
    drawing = true; updateReview();
    try {
      const projected = await projectFirstRunJob(job, view, { signal:viewAbort.signal });
      if (destroyed || active !== viewEpoch || current?.job !== job) return;
      for (const type of ['rapid','cut']) {
        const path = $(`[data-job-path="${type}"]`); path.setAttribute('d', projected.paths[type]); path.dataset.segmentCount = projected.counts[type];
      }
      svg.dataset.segmentCount = projected.segmentCount; svg.dataset.projection = view;
      fitted = projected.fit; fit();
      $('[data-job-markers]').replaceChildren();
      for (const [point,label,color] of [[job.segments[0].from,'First drawn point','#9ad58a'],[job.segments.at(-1).to,'Last drawn point','#f58f91']]) {
        const projectedPoint = projectJobPoint(point, view);
        const circle = svgElement('circle', { cx:projectedPoint.u,cy:projectedPoint.v,r:projected.fit.width * 0.004,fill:color });
        const title = svgElement('title'); title.textContent = label; circle.append(title); $('[data-job-markers]').append(circle);
      }
      inspectLine($('[data-job-line]').value);
    } finally {
      if (active === viewEpoch) { drawing = false; updateReview(); }
    }
  }
  async function setView(next) {
    if (!Object.hasOwn(FIRST_RUN_JOB_VIEWS, next)) return;
    view = next;
    for (const button of root.querySelectorAll('[data-job-view]')) button.setAttribute('aria-pressed', String(button.dataset.jobView === view));
    try { await drawProjection(); }
    catch (problem) { if (problem.name !== 'AbortError') { error = problem.message; populate(); updateReview(); } }
  }
  function render(next = getSnapshot()) {
    snapshot = next;
    updateReview();
  }
  async function loadPreview(source, name = 'program.nc', { airRun = selectedMode } = {}) {
    const active = ++loadEpoch;
    loadAbort?.abort(); viewAbort?.abort(); loadAbort = new AbortController();
    approval = null; current = null; error = null; loading = true; drawing = false; camera = null; fitted = null; selectedMode = airRun;
    for (const path of root.querySelectorAll('[data-job-path]')) { path.setAttribute('d',''); path.dataset.segmentCount = '0'; }
    for (const group of root.querySelectorAll('[data-job-highlight],[data-job-markers],[data-job-axes]')) group.replaceChildren();
    svg.dataset.segmentCount = '0'; populate(); updateReview();
    try {
      if (typeof source !== 'string' || new TextEncoder().encode(source).byteLength > 5 * 1024 * 1024) failure('Choose a text NC file no larger than 5 MB.');
      if (typeof airRun !== 'boolean') failure('Choose an explicit cutting or air-run mode.');
      if (snapshot?.armed || snapshot?.busy) failure('Disarm and finish the current operation before preparing another job.');
      const validation = validateMr1Nc(source, { name, allowSpindleOffMotion:airRun });
      const sha256 = await sha256TextHex(source);
      if (active !== loadEpoch || destroyed) abort({ aborted:true });
      current = { source, name:String(name), airRun, validation, sha256, job:null, description:describeFirstRunJob(source, null) };
      populate();
      const job = await parseGcodeProgramAsync(source, { name }, { signal:loadAbort.signal });
      if (active !== loadEpoch || destroyed) abort({ aborted:true });
      current.job = job; current.description = describeFirstRunJob(source, job); loading = false; populate();
      await drawProjection();
      if (active !== loadEpoch || destroyed) abort({ aborted:true });
      if (!validation.ok) failure(`Correct the NC source before loading. ${validation.blockers.slice(0, 3).map(item => `${item.line ? `Line ${item.line}: ` : ''}${item.message}`).join(' ')}`);
      render(getSnapshot());
      return source; // No normalization, formatting or rewriting before upload.
    } catch (problem) {
      if (active === loadEpoch && !destroyed) {
        error = problem.message; loading = false; drawing = false; approval = null; populate(); updateReview();
      }
      throw problem;
    } finally { if (active === loadEpoch) { loading = false; updateReview(); } }
  }
  for (const button of root.querySelectorAll('[data-job-view]')) on(button, 'click', () => { void setView(button.dataset.jobView); });
  for (const button of root.querySelectorAll('[data-job-camera]')) on(button, 'click', () => button.dataset.jobCamera === 'fit' ? fit() : zoom(button.dataset.jobCamera === 'in' ? 1.25 : 0.8));
  for (const button of root.querySelectorAll('[data-job-pan]')) on(button, 'click', () => pan(button.dataset.jobPan));
  for (const button of root.querySelectorAll('[data-job-line-step]')) on(button, 'click', () => inspectLine(Number($('[data-job-line]').value) + Number(button.dataset.jobLineStep)));
  on(root, 'click', event => {
    const button = event.target.closest?.('[data-job-source-line]');
    if (button && root.contains(button)) inspectLine(Number(button.dataset.jobSourceLine), true);
  });
  on($('[data-job-line]'), 'input', () => inspectLine($('[data-job-line]').value));
  on($('#preview-reviewed'), 'change', () => {
    snapshot = getSnapshot();
    approval = $('#preview-reviewed').checked && eligibility().ready ? { sha256:current.sha256, context:contextKey(snapshot) } : null;
    updateReview();
  });
  on(svg, 'keydown', event => {
    const direction = { ArrowLeft:'left',ArrowRight:'right',ArrowUp:'up',ArrowDown:'down' }[event.key];
    if (direction) pan(direction);
    else if (['+','='].includes(event.key)) zoom(1.25);
    else if (event.key === '-') zoom(0.8);
    else if (event.key.toLowerCase() === 'f') fit();
    else return;
    event.preventDefault();
  });
  on(svg, 'wheel', event => {
    if (!camera) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, { u:camera.x + (event.clientX - rect.left) / rect.width * camera.width, v:camera.y + (event.clientY - rect.top) / rect.height * camera.height });
  }, { passive:false });
  on(svg, 'pointerdown', event => {
    if (!camera || event.button !== 0) return;
    drag = { id:event.pointerId,x:event.clientX,y:event.clientY,camera:{ ...camera } };
    svg.setPointerCapture?.(event.pointerId); event.preventDefault();
  });
  on(svg, 'pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const rect = svg.getBoundingClientRect(); if (!rect.width || !rect.height) return;
    camera = { ...drag.camera,x:drag.camera.x - (event.clientX - drag.x) / rect.width * drag.camera.width,
      y:drag.camera.y - (event.clientY - drag.y) / rect.height * drag.camera.height }; cameraChanged();
  });
  const release = event => { if (drag?.id === event.pointerId) { svg.releasePointerCapture?.(event.pointerId); drag = null; } };
  on(svg, 'pointerup', release); on(svg, 'pointercancel', release);
  updateReview();
  return { render, loadPreview,
    invalidateFile() {
      loadEpoch++; viewEpoch++; loadAbort?.abort(); viewAbort?.abort();
      loading = false; drawing = false; approval = null; current = null; camera = null; fitted = null;
      error = 'Waiting for a valid replacement file. The previous review was cleared.';
      for (const path of root.querySelectorAll('[data-job-path]')) { path.setAttribute('d',''); path.dataset.segmentCount = '0'; }
      for (const group of root.querySelectorAll('[data-job-highlight],[data-job-markers],[data-job-axes]')) group.replaceChildren();
      svg.dataset.segmentCount = '0'; populate(); updateReview();
    },
    setMode(airRun) {
      if (typeof airRun !== 'boolean') failure('Choose an explicit program mode.');
      if (selectedMode !== airRun) { selectedMode = airRun; approval = null; updateReview(); }
    },
    getReviewedSource() {
      snapshot = getSnapshot(); updateReview();
      return reviewState().reviewed ? current.source : null;
    },
    getReviewState() { snapshot = getSnapshot(); return reviewState(); },
    destroy() { destroyed = true; loadEpoch++; viewEpoch++; loadAbort?.abort(); viewAbort?.abort(); approval = null; for (const remove of listeners) remove(); updateReview(); },
  };
}
