import { calculateScaleCandidate, getFirstRunHardware } from './first-run-guide.js';
import { loadMachineIdentity } from './machine-identity.js';

// The browser can request a review or approve its exact immutable proposal.
// Only the native service reads/writes controller settings and owns recovery.
export function mountFirstRunCalibration({ root, getSnapshot, request, storage = globalThis.localStorage }) {
  const hardware = getFirstRunHardware();
  let pending = false, binding = null, proposalId = null, dirty = false, recoveryReview = null, connectionReview = null;
  root.innerHTML = `<p class="eyebrow">CHECK MEASURED TRAVEL</p><h2>Measure, review, apply</h2>
    <p>Measure a completed bounded jog. To apply a correction, end the test stage, click Disarm, then disconnect and reconnect. The controller must be stopped, unhomed and have its outputs off.</p>
    <div class="native-row"><label>Axis<select id="scale-axis"><option value="x">X · $100</option><option value="y">Y · $101</option><option value="z">Z · $102</option></select></label><label>Read-back scale, steps/mm<input id="scale-current" type="number" step="any" readonly placeholder="Connect controller"></label></div>
    <p id="scale-baseline" class="native-note"></p>
    <div class="native-row"><label>Commanded travel, mm<input id="scale-commanded" type="number" min="0.1" max="20" step="any" placeholder="Actual jog distance"></label><label>Measured travel, mm<input id="scale-measured" type="number" min="0.1" max="20" step="any" placeholder="Your measurement"></label></div>
    <button type="button" id="calculate-scale">Calculate candidate</button><p id="scale-result" role="status">No measurement entered.</p>
    <details id="scale-write"><summary>Apply a measured correction</summary>
      <p class="native-note">A correction is limited to 5% of the original scale. Larger errors need a check of the pulse setting, screw lead or mechanics. Matching travel needs no setting change.</p>
      <div class="native-row"><label>Operator<input id="scale-operator" maxlength="100" autocomplete="name"></label><label>Measurement instrument<input id="scale-instrument" maxlength="100" placeholder="Model / instrument ID"></label></div>
      <p id="scale-machine" class="native-note"></p>
      <label class="native-confirm"><input id="scale-machine-confirm" type="checkbox"> I checked that this is the physical machine I measured</label>
      <button type="button" id="review-scale">Read settings and review correction</button>
      <p id="scale-proposal" role="status">No controller change reviewed.</p>
      <label class="native-confirm"><input id="scale-apply-confirm" type="checkbox"> Apply the exact scale change shown above</label>
      <button type="button" id="apply-scale">Apply and verify scale</button>
      <p class="native-note">The service saves a settings backup before writing and reads the controller back afterward. Re-home, remeasure and renew affected setup checks after a change.</p>
    </details>
    <section id="scale-binding" hidden><h3>Saved machine calibration</h3><p id="scale-binding-detail"></p>
      <label class="native-confirm"><input id="scale-bind-confirm" type="checkbox"> This connection is to the machine identified above</label>
      <button type="button" id="bind-scale">Confirm machine for this connection</button></section>
    <section id="scale-recovery" hidden><h3>Interrupted scale write</h3><p id="scale-recovery-detail"></p>
      <label class="native-confirm"><input id="scale-restore-confirm" type="checkbox"> This is the same machine; restore its saved scale setting</label>
      <button type="button" id="restore-scale">Restore and verify original scale</button></section>
    <p id="scale-status" role="status" aria-live="polite"></p>`;
  const $ = selector => root.querySelector(selector);
  const machineId = () => loadMachineIdentity(storage).machineId;
  const status = message => { $('#scale-status').textContent = message; };
  const selectedSetting = () => ({ x:100, y:101, z:102 })[$('#scale-axis').value];
  function stopped(snapshot, unhomed = true) {
    const received = Date.parse(snapshot?.status?.receivedAt), age = Date.now() - received;
    return Boolean(snapshot?.connected && !snapshot.linkLost && !snapshot.serviceStopped && !snapshot.fault
      && !snapshot.armed && !snapshot.busy && Number.isFinite(age) && age >= 0 && age < 1500
      && ['Idle','Alarm'].includes(snapshot.status?.state?.name) && !snapshot.status?.pins?.active
      && snapshot.status?.accessories?.spindle === 'off' && snapshot.status?.motion?.spindleCommand === 0
      && (snapshot.status?.motion?.spindleActual === null || snapshot.status?.motion?.spindleActual === 0)
      && !snapshot.status?.accessories?.flood && !snapshot.status?.accessories?.mist
      && !snapshot.commissioning?.session && !snapshot.commissioning?.recovery?.required
      && snapshot.journalReady && (!unhomed || (snapshot.status?.homing?.complete === false && snapshot.status?.homing?.mask === 0)));
  }
  function validProposal(proposal) {
    return proposal && typeof proposal.proposalId === 'string' && proposal.proposalId.length > 0
      && Object.hasOwn({ x:100, y:101, z:102 }, proposal.axis) && proposal.settingId === ({ x:100, y:101, z:102 })[proposal.axis]
      && typeof proposal.machineId === 'string' && ['from','to','commandedDistance','measuredDistance'].every(key => Number.isFinite(proposal[key]) && proposal[key] > 0)
      && Number.isFinite(proposal.changePercent) && Number.isFinite(proposal.expiresAt);
  }
  function fieldsMatch(proposal) {
    return proposal.axis === $('#scale-axis').value && proposal.commandedDistance === Number($('#scale-commanded').value)
      && proposal.measuredDistance === Number($('#scale-measured').value) && proposal.operator === $('#scale-operator').value.trim()
      && proposal.instrument === $('#scale-instrument').value.trim();
  }
  function updateReadback(snapshot) {
    const axis = $('#scale-axis').value;
    const actual = snapshot?.preflight?.settings?.find(setting => setting.id === selectedSetting())?.actual;
    $('#scale-current').value = snapshot?.connected && !snapshot.linkLost && !snapshot.serviceStopped && !snapshot.fault && Number.isFinite(actual) ? actual : '';
    $('#scale-baseline').textContent = `Original profile: ${hardware.baselineScales[axis]} steps/mm. Use an actual measurement before proposing a change.`;
  }
  function render() {
    const snapshot = getSnapshot(), calibration = snapshot?.calibration;
    const connection = snapshot?.connected && !snapshot.linkLost && !snapshot.serviceStopped && !snapshot.fault
      ? `${snapshot.port}:${snapshot.preflight?.configurationFingerprint ?? ''}` : null;
    if (connection !== binding) {
      binding = connection;
      for (const selector of ['#scale-machine-confirm','#scale-apply-confirm','#scale-bind-confirm','#scale-restore-confirm']) $(selector).checked = false;
      updateReadback(snapshot);
    }
    const proposal = validProposal(calibration?.proposal) ? calibration.proposal : null;
    if ((proposal?.proposalId ?? null) !== proposalId) {
      proposalId = proposal?.proposalId ?? null; dirty = false; $('#scale-apply-confirm').checked = false;
    }
    const liveProposal = proposal && Number.isFinite(proposal.expiresAt) && proposal.expiresAt > Date.now();
    if (!liveProposal) $('#scale-apply-confirm').checked = false;
    $('#scale-proposal').textContent = proposal
      ? `${proposal.axis.toUpperCase()} / $${proposal.settingId}: ${proposal.from} → ${proposal.to} steps/mm (${proposal.changePercent.toFixed(3)}%). Commanded ${proposal.commandedDistance} mm, measured ${proposal.measuredDistance} mm. ${liveProposal ? 'Review expires ' + new Date(proposal.expiresAt).toLocaleTimeString() + '.' : 'Review expired.'}${dirty ? ' Measurement fields changed; review again.' : ''}`
      : calibration?.proposal ? 'The controller review is incomplete. Read settings and review again.' : 'No controller change reviewed.';
    const identity = machineId(), savedMachine = calibration?.profile?.machineId;
    const recoveryKey = calibration?.recovery?.required ? calibration.recovery.transactionId ?? calibration.recovery.error : null;
    if (recoveryKey !== recoveryReview) { recoveryReview = recoveryKey; $('#scale-restore-confirm').checked = false; }
    const bindingKey = calibration?.bindingRequired ? `${savedMachine}:${calibration.profile?.revision}:${calibration.profile?.controllerFingerprint}` : null;
    if (bindingKey !== connectionReview) { connectionReview = bindingKey; $('#scale-bind-confirm').checked = false; }
    $('#scale-machine').textContent = `Local machine record: ${identity}`;
    const ready = !pending && !calibration?.busy && stopped(snapshot) && snapshot?.preflight?.preflightPassed
      && snapshot.preflight.simulated === false && snapshot.preflight.counts?.warnings === 0 && snapshot.preflight.counts?.blockers === 0
      && !calibration?.recovery?.required;
    $('#review-scale').disabled = !ready || !$('#scale-machine-confirm').checked;
    $('#apply-scale').disabled = !ready || !liveProposal || dirty || proposal?.machineId !== identity || !fieldsMatch(proposal ?? {})
      || !$('#scale-machine-confirm').checked || !$('#scale-apply-confirm').checked;
    $('#scale-binding').hidden = !calibration?.bindingRequired;
    $('#scale-binding-detail').textContent = `Saved profile for ${savedMachine ?? 'this machine'}. The board does not report a verified unique unit ID; confirm the physical connection.${savedMachine && savedMachine !== identity ? ' Import this machine’s saved evidence to restore the matching browser identity first.' : ''}`;
    $('#bind-scale').disabled = pending || !stopped(snapshot, false) || savedMachine !== identity || !$('#scale-bind-confirm').checked || calibration?.recovery?.required;
    $('#scale-recovery').hidden = !calibration?.recovery?.required;
    $('#scale-recovery-detail').textContent = calibration?.recovery?.error
      ?? 'A scale change did not finish. Keep the machine disarmed. Reconnect to the same controller, then restore the saved scale. Motion remains locked until its complete readback passes.';
    $('#restore-scale').disabled = pending || !stopped(snapshot) || !calibration?.recovery?.transactionId || Boolean(calibration?.recovery?.error) || !$('#scale-restore-confirm').checked;
    for (const selector of ['#scale-axis','#scale-commanded','#scale-measured','#scale-operator','#scale-instrument']) $(selector).disabled = pending;
    for (const selector of ['#scale-machine-confirm','#scale-apply-confirm','#scale-bind-confirm','#scale-restore-confirm']) $(selector).disabled = pending;
  }
  async function action(name, input, success) {
    if (pending) return;
    const confirmation = { apply:'#scale-apply-confirm', bind:'#scale-bind-confirm', restore:'#scale-restore-confirm' }[name];
    if (confirmation) $(confirmation).checked = false;
    pending = true; status('Checking the controller…'); render();
    try {
      const result = await request(name, input);
      if (result?.error) throw new Error(result.error);
      const typedReply = result?.protocol === 'mr1-native-scale-calibration-v1';
      const confirmed = name === 'prepare'
        ? validProposal(result) && result.machineId === input.machineId && result.axis === input.axis
          && result.commandedDistance === input.commandedDistance && result.measuredDistance === input.measuredDistance
          && getSnapshot()?.calibration?.proposal?.proposalId === result.proposalId
        : name === 'apply' ? typedReply && result.applied === true && result.recovery?.required === false
          : name === 'restore' ? typedReply && result.restored === true && result.recovery?.required === false
            : name === 'bind' && typedReply && result.bindingRequired === false && result.profile?.machineId === input.machineId;
      if (!confirmed) throw new Error('The service did not confirm this calibration action. Refresh the controller state before continuing.');
      const snapshot = getSnapshot();
      if (!snapshot?.connected || snapshot.linkLost || snapshot.serviceStopped || snapshot.fault) {
        throw new Error('The response arrived, but the live controller state is unavailable. Reconnect and review before continuing.');
      }
      status(success); return result;
    }
    catch (error) { status(error.message); }
    finally { pending = false; render(); }
  }
  $('#scale-axis').addEventListener('change', () => { dirty = true; $('#scale-apply-confirm').checked = false; updateReadback(getSnapshot()); $('#scale-result').textContent = 'No measurement entered.'; render(); });
  for (const selector of ['#scale-commanded','#scale-measured','#scale-operator','#scale-instrument']) {
    const changed = () => { dirty = true; $('#scale-apply-confirm').checked = false; render(); };
    $(selector).addEventListener('input', changed); $(selector).addEventListener('change', changed);
  }
  for (const selector of ['#scale-machine-confirm','#scale-apply-confirm','#scale-bind-confirm','#scale-restore-confirm']) $(selector).addEventListener('change', render);
  $('#calculate-scale').addEventListener('click', () => {
    const result = calculateScaleCandidate({ currentScale:Number($('#scale-current').value), commandedDistance:Number($('#scale-commanded').value), measuredDistance:Number($('#scale-measured').value) });
    $('#scale-result').textContent = result.ok ? `Candidate: ${result.candidateScale.toFixed(6)} steps/mm (${result.changePercent >= 0 ? '+' : ''}${result.changePercent.toFixed(3)}%). ${(result.warnings ?? []).join(' ')} No setting written.` : result.errors.join(' ');
  });
  $('#review-scale').addEventListener('click', () => {
    render();
    if ($('#review-scale').disabled) return;
    void action('prepare', { machineId:machineId(), axis:$('#scale-axis').value, commandedDistance:Number($('#scale-commanded').value),
      measuredDistance:Number($('#scale-measured').value), operator:$('#scale-operator').value, instrument:$('#scale-instrument').value,
      confirmedMachine:$('#scale-machine-confirm').checked }, 'Settings read. Review the exact change before applying it.');
  });
  $('#apply-scale').addEventListener('click', () => {
    render();
    if ($('#apply-scale').disabled) return;
    void action('apply', { proposalId, confirmed:$('#scale-apply-confirm').checked }, 'Scale saved and complete readback verified. Re-home, remeasure and record the affected setup checks.');
  });
  $('#bind-scale').addEventListener('click', () => {
    render();
    if ($('#bind-scale').disabled) return;
    void action('bind', { machineId:machineId(), confirmed:$('#scale-bind-confirm').checked }, 'This connection is confirmed for the saved machine scale profile.');
  });
  $('#restore-scale').addEventListener('click', () => {
    render();
    if ($('#restore-scale').disabled) return;
    void action('restore', { transactionId:getSnapshot()?.calibration?.recovery?.transactionId, machineId:machineId(),
      confirmed:$('#scale-restore-confirm').checked, confirmedMachine:$('#scale-restore-confirm').checked }, 'Original scale restored and read back. Re-home and remeasure before operation.');
  });
  updateReadback(getSnapshot()); render();
  return { render };
}
