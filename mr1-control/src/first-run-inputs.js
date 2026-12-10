import { compareHomeObservations } from './home-input-comparison.js';
import { getFirstRunHardware } from './first-run-guide.js';
import { parseGrblStatus } from './telemetry/grbl-status.js';

const AXES = ['x','yl','z','yr'];
const CHANNELS = getFirstRunHardware().endstops.map((input, i) => ({ ...input, key: AXES[i] }));
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SHA256 = /^[0-9a-f]{64}$/i;
export function homeInputView(snapshot, now = Date.now()) {
  const status = snapshot?.status;
  const age = typeof status?.receivedAt==='string' && ISO_TIMESTAMP.test(status.receivedAt) ? now - Date.parse(status.receivedAt) : NaN;
  const fresh = snapshot?.protocol === 'mr1-native-control-v1' && snapshot.connected===true && !snapshot.linkLost && !snapshot.serviceStopped
    && Number.isFinite(age) && age >= 0 && age < 1500 && typeof status?.raw === 'string';
  const raw = status?.homeInputs;
  const reported = fresh ? parseGrblStatus(status.raw, null, {receivedAt:status.receivedAt})?.homeInputs : null;
  const available = Boolean(fresh && raw?.version === 1 && reported?.version===1 && reported.rawHighMask===raw.rawHighMask
    && Number.isInteger(raw.rawHighMask) && raw.rawHighMask >= 0 && raw.rawHighMask <= 15
    && AXES.every((axis, i) => raw.high?.[axis] === Boolean(raw.rawHighMask & (1 << i))));
  const feedReports = typeof status?.raw==='string' ? status.raw.slice(1,-1).split('|').filter(field=>field.startsWith('FS:')) : [];
  const feedValues = feedReports.length===1 ? feedReports[0].slice(3).split(',') : [];
  const stoppedReport = [2,3].includes(feedValues.length) && feedValues.every(value=>/^[+]?\d+(?:\.\d*)?$/.test(value) && Number(value)===0);
  return { fresh:Boolean(fresh), available, ageMs:Number.isFinite(age) && age>=0 ? age : null,
    channels:CHANNELS.map((input, i) => ({ ...input, high:available ? Boolean(raw.rawHighMask & (1 << i)) : null })),
    mask:available ? raw.rawHighMask : null,
    canCapture:available && snapshot.armed===false && snapshot.busy===false && !snapshot.connecting && !snapshot.disconnecting
      && stoppedReport && ['Idle','Alarm','Door'].includes(status.state?.name)
      && status.motion?.feed === 0 && status.motion?.spindleCommand === 0
      && (status.motion?.spindleActual === null || status.motion?.spindleActual === 0)
      && status.accessories?.spindle === 'off' && status.accessories?.flood === false && status.accessories?.mist === false,
    message:available ? 'Four separate electrical levels, reported live by the controller.'
      : fresh ? 'This report has no valid four-input data. The upgraded firmware supplies MR1H version 1; older firmware shows unknown.'
        : 'Connect the controller read-only for live switch levels. Stale or missing reports stay unknown.' };
}

export function createHomeObservation(snapshot, label, now = Date.now()) {
  const view = homeInputView(snapshot, now);
  if (!view.canCapture) throw new Error('Capture requires fresh input data with the machine stationary, disarmed and outputs off.');
  const note = typeof label==='string' ? label.trim() : '';
  if (!note || note.length > 120 || /[\x00-\x1f\x7f]/.test(note)) throw new Error('Label the switch state you physically observed.');
  const fingerprint = snapshot.preflight?.commissioningBaselineFingerprint ?? snapshot.preflight?.configurationFingerprint;
  const firmware = snapshot.firmwareArtifact;
  return { observedAt:new Date(now).toISOString(), controllerReceivedAt:snapshot.status.receivedAt, label:note,
    port:snapshot.port, connectionId:snapshot.connectionId ?? null, rawStatus:snapshot.status.raw, rawHighMask:view.mask,
    levels:Object.fromEntries(view.channels.map(channel => [channel.key, channel.high ? 'HIGH' : 'LOW'])),
    controllerFault:snapshot.fault ?? null,
    configurationFingerprint:typeof fingerprint==='string' && SHA256.test(fingerprint) && snapshot.preflight?.simulated===false ? fingerprint.toUpperCase() : null,
    preflightPassed:snapshot.preflight?.preflightPassed===true && snapshot.preflight.simulated===false
      && snapshot.preflight.counts?.warnings===0 && snapshot.preflight.counts?.blockers===0,
    preflightCapturedAt:typeof snapshot.preflight?.capturedAt==='string' && ISO_TIMESTAMP.test(snapshot.preflight.capturedAt) ? snapshot.preflight.capturedAt : null,
    firmwareArtifactSha256:firmware?.verificationScope==='bundled-file-only' && typeof firmware.sha256==='string' && SHA256.test(firmware.sha256) ? firmware.sha256.toUpperCase() : null,
    onDeviceFirmwareAttested:false };
}

export function mountFirstRunInputs({ root, getSnapshot, onUseEvidence = null, downloadFile = null }) {
  const document=root.ownerDocument;
  const observations = [];
  let attaching=false;
  root.innerHTML = `<div class="section-heading"><div><p class="eyebrow">CHECK EACH SWITCH</p><h2>Four inputs. Four separate responses.</h2></div><span class="status-pill" data-home-live>Offline</span></div>
    <p data-home-message></p><div class="home-input-grid">${CHANNELS.map(input => `<div class="home-input" data-home="${input.key}"><span>${input.axis}</span><strong data-home-level="${input.key}">UNKNOWN</strong><small>${input.connector} SIG · ${input.gpio}</small></div>`).join('')}</div>
    <p class="subtle">With motion and spindle power isolated, operate one switch at a time by hand. Watch its own input change and check that the other three do not. HIGH and LOW are raw pin levels, independent of the firmware’s limit inversion.</p>
    <div class="input-capture"><label>Observed condition<select data-home-label><option value="">Choose what you are holding</option><option>All home switches released</option><option>X home switch held</option><option>Y-left home switch held</option><option>Z home switch held</option><option>Y-right home switch held</option></select></label><button data-home-capture type="button">Capture these levels</button></div>
    <p data-home-result role="status">No observations recorded.</p>
    <section class="input-comparison"><h3>Switch response</h3><p data-compare-summary role="status"></p>
    <div data-compare-rows></div></section>
    <details><summary>Captured readings</summary><ol data-home-records class="home-records"></ol></details>
    <div class="button-row"><button data-home-export type="button" disabled>Download input log</button><button data-home-evidence type="button" disabled>Attach log to setup check</button></div>
    <details><summary>What this check establishes</summary><p>It records reported pin levels and your observation labels. It does not measure voltage, prove wiring protection, establish switch polarity, test a motion stop, or pass a commissioning check. A matching firmware file in the package does not attest the board’s flashed image.</p><pre data-home-raw>No current input report.</pre></details>`;
  const $ = selector => root.querySelector(selector);
  function showComparison() {
    const comparison=compareHomeObservations(observations);
    $('[data-compare-summary]').textContent=comparison.summary;
    $('[data-compare-rows]').replaceChildren(...(observations.length ? comparison.rows : []).map(item=>{
      const row=document.createElement('div'), label=document.createElement('span'), detail=document.createElement('span');
      row.dataset.comparison=item.state; label.textContent=item.label; detail.textContent=item.detail;
      row.append(label,detail); return row;
    }));
  }
  showComparison();
  function bundle() { return { protocol:'mr1-home-input-observations-v1', qualificationGranted:false,
    comparison:compareHomeObservations(observations),
    description:'Operator-labelled raw input observations; no voltage, motion-stop or commissioning acceptance inferred.', observations:[...observations] }; }
  const file = () => new File([JSON.stringify(bundle(), null, 2)+'\n'], 'mr1-home-input-observations.json', { type:'application/json' });
  function render(snapshot = getSnapshot()) {
    const view = homeInputView(snapshot);
    $('[data-home-message]').textContent = view.message;
    $('[data-home-live]').textContent = view.available ? 'Live input levels' : view.fresh ? 'Data unavailable' : 'Offline / stale';
    $('[data-home-live]').dataset.state = view.available ? 'live' : 'unknown';
    for (const channel of view.channels) {
      $(`[data-home-level="${channel.key}"]`).textContent = channel.high === null ? 'UNKNOWN' : channel.high ? 'HIGH' : 'LOW';
      $(`[data-home="${channel.key}"]`).dataset.level = channel.high === null ? 'unknown' : channel.high ? 'high' : 'low';
    }
    const last=observations.at(-1);
    const reused=Boolean(last && last.connectionId === snapshot?.connectionId && last.controllerReceivedAt === snapshot?.status?.receivedAt);
    if (last && last.connectionId !== snapshot?.connectionId) {
      $('[data-compare-summary]').textContent='The connection changed. The rows below belong to the previous readings. Capture a new released reference.';
    }
    $('[data-home-label]').disabled=attaching;
    $('[data-home-capture]').disabled = attaching || reused || !view.canCapture || !$('[data-home-label]').value || observations.length >= 100;
    $('[data-home-export]').disabled = attaching || observations.length === 0;
    $('[data-home-evidence]').disabled = attaching || observations.length===0 || typeof onUseEvidence!=='function';
    $('[data-home-raw]').textContent = view.available ? snapshot.status.raw : 'No current input report.';
  }
  $('[data-home-label]').addEventListener('change', () => render());
  $('[data-home-capture]').addEventListener('click', () => {
    if (attaching || observations.length >= 100) return;
    try {
      const observation = createHomeObservation(getSnapshot(), $('[data-home-label]').value);
      observations.push(observation); showComparison();
      const row = document.createElement('li');
      row.textContent = `${observation.label}: ${AXES.map(axis => `${axis.toUpperCase()} ${observation.levels[axis]}`).join(' · ')}`;
      $('[data-home-records]').append(row);
      $('[data-home-result]').textContent = `${observations.length} observations recorded. Download the log or attach it to the check you will review.`;
      $('[data-home-label]').value = '';
    } catch (error) { $('[data-home-result]').textContent = error.message; }
    render();
  });
  $('[data-home-export]').addEventListener('click', async () => {
    if (attaching || !observations.length) return;
    try {
      const artifact=file();
      if(downloadFile)await downloadFile(artifact);
      else {
        const url = URL.createObjectURL(artifact), link = document.createElement('a');
        link.href=url; link.download=artifact.name; link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
      }
      $('[data-home-result]').textContent='Input log download requested. The file contains observations only.';
    } catch(error) { $('[data-home-result]').textContent=error.message; }
  });
  $('[data-home-evidence]').addEventListener('click', async () => {
    if (attaching || !observations.length || typeof onUseEvidence!=='function') return;
    attaching=true;render();
    try {
      const result=await onUseEvidence(file());
      if(result!==true && result?.attached!==true)throw new Error('Setup did not confirm attachment. No result was selected or saved.');
      $('[data-home-result]').textContent = 'Log attached for your review. No result was selected or saved.';
    }
    catch (error) { $('[data-home-result]').textContent = error.message; }
    finally { attaching=false;render(); }
  });
  render(); return { render };
}
