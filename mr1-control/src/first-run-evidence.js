import { COMMISSIONING_CHECKS, createCommissioningEvidence, upsertCommissioningEvidence,
  evaluateCommissioningRecord, createCommissioningBundle, parseCommissioningBundle } from './commissioning-record.js';
import { loadWiringEvidence, saveWiringEvidence } from './wiring-installation.js';
import { loadMachineIdentity, saveMachineIdentity, normalizeMachineIdentity } from './machine-identity.js';
import { sha256BytesHex } from './browser-crypto.js';

const SHA256 = /^[0-9a-f]{64}$/i;
const checkById = id => COMMISSIONING_CHECKS.find(check => check.id === id);

export function firstRunEvidenceContext(snapshot, machineId) {
  const preflight = snapshot?.preflight;
  const physical = snapshot?.protocol === 'mr1-native-control-v1' && snapshot.connected === true
    && !snapshot.linkLost && !snapshot.fault && preflight?.preflightPassed === true
    && preflight.simulated === false && preflight.counts?.warnings === 0 && preflight.counts?.blockers === 0;
  const fingerprint = physical ? preflight.commissioningBaselineFingerprint ?? preflight.configurationFingerprint : null;
  const artifact = snapshot?.firmwareArtifact;
  return { machineId,
    controllerFingerprint: SHA256.test(fingerprint ?? '') ? fingerprint.toUpperCase() : null,
    firmwareSha256: physical && artifact?.verificationScope === 'bundled-file-only' && SHA256.test(artifact.sha256 ?? '')
      ? artifact.sha256.toUpperCase() : null,
    controllerSimulated: !physical };
}

/** Records operator-supplied evidence, using the existing validation contract. */
export function recordFirstRunEvidence(record, checkId, draft, context) {
  const check = checkById(checkId);
  if (!check) throw new Error('Choose an existing commissioning check.');
  if (!['pass', 'fail'].includes(draft?.result)) throw new Error('Choose the actual PASS or FAIL result.');
  if (!check.acceptedSources.includes(draft.source)) throw new Error('Choose an accepted evidence source for this check.');
  if (!String(draft.operator ?? '').trim()) throw new Error('Enter the operator or reviewer.');
  if (check.requiresArtifact && !draft.artifact) throw new Error('Choose the actual evidence file and wait for its SHA-256.');
  const evidence = createCommissioningEvidence(checkId, draft, context);
  const candidate = upsertCommissioningEvidence(record, evidence, context);
  const result = evaluateCommissioningRecord(candidate, context).checks[checkId];
  if (evidence.result === 'pass' && !result.complete) throw new Error(result.issues.join(' '));
  return { record: candidate, result };
}

export async function hashFirstRunEvidenceArtifact(file, cryptoProvider = globalThis.crypto) {
  if (!file || typeof file.arrayBuffer !== 'function' || !Number.isInteger(file.size) || file.size < 0) {
    throw new Error('Choose an evidence file.');
  }
  if (file.size > 64 * 1024 * 1024) throw new Error('Evidence file exceeds the 64 MB local hash limit.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength !== file.size) throw new Error('Evidence file size changed while reading it.');
  return { name: String(file.name || 'evidence'), bytes: bytes.byteLength, sha256: await sha256BytesHex(bytes, cryptoProvider) };
}

/** No API is called except the explicit onLoad callback after an operator click. */
export function mountFirstRunEvidence({ root, getSnapshot, onLoad, onChange = () => {}, storage = globalThis.localStorage }) {
  let identity = loadMachineIdentity(storage);
  let selectedId = COMMISSIONING_CHECKS[0].id;
  let artifact = null, hashEpoch = 0, hashing = false, pending = false;
  const section = document.createElement('section');
  section.className = 'first-run-evidence';
  section.innerHTML = `<h3>Record the check you just performed</h3>
    <p class="native-note">Save the actual result and its photo, measurement log or document. Saving a check does not move the machine or start a commissioning stage.</p>
    <p data-evidence-binding></p><p data-evidence-count></p>
    <form data-evidence-form>
      <label>Check<select data-evidence-check></select></label>
      <p data-evidence-criterion></p><p class="native-note" data-evidence-requirements></p>
      <div class="native-row"><label>Actual result<select data-evidence-result><option value="">Choose result</option><option value="pass">PASS — criterion met</option><option value="fail">FAIL — needs correction</option></select></label>
      <label>Evidence source<select data-evidence-source></select></label></div>
      <label>Operator / reviewer<input data-evidence-operator maxlength="100" autocomplete="name"></label>
      <div class="native-row"><label>Instrument model<input data-evidence-instrument maxlength="120"></label>
      <label>Instrument ID<input data-evidence-instrument-id maxlength="120"></label></div>
      <div class="native-row"><label>Measured value / result<input data-evidence-value maxlength="120"></label>
      <label>Units<input data-evidence-unit maxlength="40"></label></div>
      <label>Notes<textarea data-evidence-notes maxlength="1200" rows="3"></textarea></label>
      <label>Actual evidence file<input data-evidence-artifact type="file"></label>
      <p class="native-note" data-evidence-hash>No evidence file selected. File contents stay on this computer; keep the original.</p>
      <div class="native-row"><button data-evidence-save type="submit">Save check locally</button>
      <button data-evidence-save-load type="button">Save and load evidence</button></div>
    </form>
    <div class="native-row"><button data-evidence-export type="button">Export saved evidence</button>
    <button data-evidence-load type="button">Load saved checks into controller</button></div>
    <label>Import existing evidence<input data-evidence-import type="file" accept=".json"></label>
    <p class="native-note">Import merges checks for the same machine. A first import restores the file’s machine identity when this browser has no records.</p>
    <p role="status" aria-live="polite" data-evidence-message></p>`;
  root.append(section);
  const $ = selector => section.querySelector(selector);
  const message = text => { $('[data-evidence-message]').textContent = text; };
  const current = () => loadWiringEvidence(storage);
  const context = () => firstRunEvidenceContext(getSnapshot(), identity.machineId);
  const nativeCanLoad = () => {
    const state = getSnapshot(), binding = context();
    return typeof onLoad === 'function' && Boolean(binding.controllerFingerprint && binding.firmwareSha256)
      && state?.journalReady === true && !state.armed && !state.busy
      && !state.commissioning?.session && !state.commissioning?.recovery?.required;
  };
  const select = $('[data-evidence-check]');
  for (const check of COMMISSIONING_CHECKS) select.add(new Option(check.title, check.id));

  function selectCheck(id) {
    const check = checkById(id);
    if (!check) return false;
    selectedId = id; select.value = id; hashEpoch++; hashing = false; artifact = null; message('');
    const saved = current().commissioning.records[id];
    $('[data-evidence-criterion]').textContent = check.criterion;
    $('[data-evidence-requirements]').textContent = `${check.method}. ${check.requiresInstrument ? 'Instrument model and ID required. ' : ''}${check.bindController ? 'Current physical controller check required. ' : ''}${check.bindFirmware ? 'Verified firmware artifact required.' : ''}`;
    $('[data-evidence-result]').value = '';
    $('[data-evidence-source]').replaceChildren(new Option('Choose source', ''),
      ...check.acceptedSources.map(source => new Option(source === 'physical' ? 'Physical inspection / test' : 'Reviewed document', source)));
    for (const [key, selector] of [['instrument', 'instrument'], ['instrumentId', 'instrument-id'], ['value', 'value'], ['unit', 'unit'], ['notes', 'notes']]) {
      $(`[data-evidence-${selector}]`).value = saved?.[key] ?? '';
    }
    if (saved?.operator) $('[data-evidence-operator]').value = saved.operator;
    $('[data-evidence-instrument]').disabled = !check.requiresInstrument;
    $('[data-evidence-instrument-id]').disabled = !check.requiresInstrument;
    $('[data-evidence-artifact]').value = '';
    $('[data-evidence-hash]').textContent = 'Choose the actual evidence file for this record. Keep the original file.';
    render();
    return true;
  }

  function render() {
    const binding = context();
    const evaluation = evaluateCommissioningRecord(current().commissioning, binding);
    $('[data-evidence-binding]').textContent = `${identity.label}: ${identity.machineId} · ${binding.controllerFingerprint ? 'Physical controller checked' : 'No current physical controller check'}`;
    $('[data-evidence-count]').textContent = `${Object.keys(evaluation.record.records).length} checks saved locally; ${evaluation.passed} satisfy the current evidence rules. The native service evaluates them after loading.`;
    $('[data-evidence-save]').disabled = pending || hashing;
    $('[data-evidence-save-load]').disabled = pending || hashing || !nativeCanLoad();
    $('[data-evidence-load]').disabled = pending || hashing || !nativeCanLoad() || Object.keys(evaluation.record.records).length === 0;
    $('[data-evidence-export]').disabled = pending || Object.keys(evaluation.record.records).length === 0;
    for (const field of section.querySelectorAll('input, textarea, select')) field.disabled = pending;
    const measured = checkById(selectedId).requiresInstrument;
    $('[data-evidence-instrument]').disabled = pending || !measured;
    $('[data-evidence-instrument-id]').disabled = pending || !measured;
  }

  async function loadSaved() {
    if (!nativeCanLoad()) throw new Error('Connect the checked controller, stop and disarm it, and end any commissioning session before loading evidence.');
    const binding = context();
    const bundle = await createCommissioningBundle(current().commissioning, binding);
    if (!nativeCanLoad() || JSON.stringify(context()) !== JSON.stringify(binding)) {
      throw new Error('Evidence is saved locally. The controller binding changed; review the connection before loading it.');
    }
    await onLoad(JSON.stringify(bundle));
    message('Evidence loaded for native review. No commissioning stage was started.');
  }

  async function saveCheck(load) {
    if (pending || hashing) return;
    let savedLocally = false;
    pending = true; render();
    try {
      const wiring = current();
      const draft = { result: $('[data-evidence-result]').value, source: $('[data-evidence-source]').value,
        operator: $('[data-evidence-operator]').value, instrument: $('[data-evidence-instrument]').value,
        instrumentId: $('[data-evidence-instrument-id]').value, value: $('[data-evidence-value]').value,
        unit: $('[data-evidence-unit]').value, notes: $('[data-evidence-notes]').value, artifact };
      const result = recordFirstRunEvidence(wiring.commissioning, selectedId, draft, context());
      // Preserve preparation notes but clear any stale legacy pass for this check.
      const checked = { ...wiring.checked }, gate = checkById(selectedId).legacyGateId;
      if (gate) checked[gate] = false;
      saveWiringEvidence({ ...wiring, checked, commissioning: result.record }, storage);
      savedLocally = true;
      onChange(result.record);
      message(`Actual ${draft.result.toUpperCase()} saved locally. ${result.result.complete ? 'Evidence fields and binding are valid.' : result.result.issues.join(' ')}`);
      if (load) await loadSaved();
      $('[data-evidence-result]').value = '';
    } catch (error) { message(savedLocally && load ? `Check saved locally; native review did not complete: ${error.message}` : error.message); }
    finally { pending = false; render(); }
  }

  select.onchange = () => selectCheck(select.value);
  $('[data-evidence-form]').onsubmit = event => { event.preventDefault(); void saveCheck(false); };
  $('[data-evidence-save-load]').onclick = () => void saveCheck(true);
  async function useArtifact(file, { checkId, notes, resetSelection = true } = {}) {
    if (pending) throw new Error('Wait for the current evidence operation before attaching a file.');
    if (checkId && !selectCheck(checkId)) throw new Error('Choose an existing commissioning check.');
    const epoch = ++hashEpoch;
    artifact = null; hashing = Boolean(file); render();
    // Attaching data never decides its result or evidence source.
    if (resetSelection) {
      $('[data-evidence-result]').value = '';
      $('[data-evidence-source]').value = '';
    }
    if (typeof notes === 'string') $('[data-evidence-notes]').value = notes;
    if (!file) { $('[data-evidence-hash]').textContent = 'No evidence file selected.'; return false; }
    $('[data-evidence-hash]').textContent = 'Calculating the selected file’s SHA-256…';
    try {
      const result = await hashFirstRunEvidenceArtifact(file);
      if (epoch !== hashEpoch) throw new Error('The selected check or evidence file changed. Attach the log again.');
      artifact = result;
      $('[data-evidence-hash]').textContent = `${result.name} · ${result.bytes} bytes · SHA-256 ${result.sha256}`;
      return { attached:true, artifact:result };
    } catch (error) {
      if (epoch === hashEpoch) {
        $('[data-evidence-hash]').textContent = 'No evidence file accepted. Choose the file again after resolving the error.';
        message(error.message);
      }
      throw error;
    }
    finally { if (epoch === hashEpoch) { hashing = false; render(); } }
  }
  $('[data-evidence-artifact]').onchange = () => {
    void useArtifact($('[data-evidence-artifact]').files[0], { resetSelection:false }).catch(() => {});
  };
  $('[data-evidence-load]').onclick = async () => {
    if (pending) return; pending = true; render();
    try { await loadSaved(); } catch (error) { message(error.message); }
    finally { pending = false; render(); }
  };
  $('[data-evidence-export]').onclick = async () => {
    try {
      const bundle = await createCommissioningBundle(current().commissioning, context());
      const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2) + '\n'], { type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = `MR1-${bundle.createdAt.slice(0, 10)}.mr1-commissioning.json`;
      section.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      message('Evidence bundle exported. Keep the referenced original photos and measurement files with it.');
    } catch (error) { message(error.message); }
  };
  $('[data-evidence-import]').onchange = async () => {
    const file = $('[data-evidence-import]').files[0]; if (!file || pending) return;
    pending = true; render();
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('Evidence bundle exceeds 2 MB.');
      const wiring = current(), hasRecords = Object.keys(wiring.commissioning.records).length > 0;
      const bundle = await parseCommissioningBundle(await file.text(), hasRecords ? { expectedMachineId: identity.machineId } : {});
      if (bundle.record.machineId !== identity.machineId) {
        const restored = normalizeMachineIdentity({ ...identity, machineId: bundle.record.machineId });
        if (!restored.machineId) throw new Error('The imported machine ID cannot be restored by this interface. Use its original machine profile.');
        identity = saveMachineIdentity(restored, storage);
      }
      const record = { ...bundle.record, records: { ...wiring.commissioning.records, ...bundle.record.records } };
      saveWiringEvidence({ ...wiring, commissioning: record }, storage);
      onChange(record); selectCheck(selectedId);
      message('Existing checks imported locally. Review their current binding, then explicitly load them into the controller.');
    } catch (error) { message(error.message); }
    finally { pending = false; $('[data-evidence-import]').value = ''; render(); }
  };
  selectCheck(selectedId);
  return { render, selectCheck, useArtifact };
}
