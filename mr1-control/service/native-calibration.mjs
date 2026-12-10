import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { controllerConfigurationFingerprint, validateControllerPreflightProfile } from './controller-preflight.mjs';
import { createControllerSettingsSnapshot, verifyControllerSettingsSnapshot } from '../src/controller-settings.js';

export const NATIVE_CALIBRATION_PROTOCOL = 'mr1-native-scale-calibration-v1';
export const MAX_SCALE_CHANGE_RATIO = 0.05;
export const CALIBRATION_PROPOSAL_MS = 5 * 60_000;
const AXIS_SETTINGS = Object.freeze({ x: 100, y: 101, z: 102 });
const IDS = Object.values(AXIS_SETTINGS);
const HASH = /^[0-9a-f]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MACHINE = /^MR1-[0-9A-F]{8}-[0-9A-F]{4}-[1-5][0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/;
const fail = message => { throw new Error(message); };
const copy = value => structuredClone(value);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex').toUpperCase();
const text = (value, name, max = 100) => typeof value === 'string' && value.trim() && value.length <= max
  && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : fail(`${name} is required and must be at most ${max} characters.`);
const keys = (value, allowed) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) fail('Unsupported calibration request fields.');
};
const boundedChange = (value, reference) => Number.isFinite(value) && value > 0 && Number.isFinite(reference) && reference > 0
  && Math.abs(value / reference - 1) <= MAX_SCALE_CHANGE_RATIO + 1e-12;
const same = (left, right) => hash(left) === hash(right);

// A BOARD record identifies a model, not a physical unit. Only an explicit
// hexadecimal UID/UUID report may provide automatic connection recognition.
function controllerUid(transcript) {
  const rows = String(transcript).split(/\r?\n/).filter(line => /^\[(?:UID|UUID):/.test(line));
  if (!rows.length) return null;
  const unique = [...new Set(rows)].sort();
  if (unique.some(line => !/^\[(?:UID|UUID):[0-9a-fA-F-]{8,128}\]$/.test(line))
    || unique.filter(line => line.startsWith('[UID:')).length > 1 || unique.filter(line => line.startsWith('[UUID:')).length > 1) {
    fail('Controller unit identity is ambiguous.');
  }
  return hash(unique);
}

function measurement(input, actual, original) {
  for (const [name, value] of [['Commanded distance', input.commandedDistance], ['Measured distance', input.measuredDistance]]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.1 || value > 20) fail(`${name} must be 0.1–20 mm from a completed bounded measurement.`);
  }
  const candidate = Number((actual * input.commandedDistance / input.measuredDistance).toFixed(5));
  if (!boundedChange(candidate, actual) || !boundedChange(candidate, original)) {
    fail('Scale corrections are limited to 5% of both the current and original configured scale. Check the measurement, driver pulse setting, screw lead and mechanics before a larger change.');
  }
  if (Math.abs(candidate - actual) <= 0.0001) fail('The measured travel already agrees within controller reporting precision; no setting change is needed.');
  return { from: actual, to: candidate, changePercent: (candidate / actual - 1) * 100,
    commandedDistance: input.commandedDistance, measuredDistance: input.measuredDistance };
}

// This manager owns one narrow NVS transaction, never a generic command path.
// The caller supplies the live native request-scope check; it is repeated after
// durable I/O and immediately before every controller line and atomic commit.
export async function createNativeCalibration({ controller: c, directory, baseProfile, firmwareSha256, audit, journalReady,
  getCommissioningState, invalidateQualification, now = Date.now } = {}) {
  const base = copy(validateControllerPreflightProfile(baseProfile));
  if (!HASH.test(firmwareSha256 ?? '') || ![audit, journalReady, getCommissioningState, invalidateQualification, now].every(fn => typeof fn === 'function')) {
    fail('Calibration requires verified firmware, durable audit, live commissioning state and authority invalidation.');
  }
  for (const id of IDS) if (!base.settings.some(setting => setting.id === id && setting.expected > 0)) fail('The immutable profile must define all three axis scales.');
  const baseHash = hash(base), firmware = firmwareSha256.toUpperCase();
  const file = resolve(directory, 'native-calibration-profile.json');
  const backupDirectory = resolve(directory, 'native-calibration-backups');
  const originalScales = Object.fromEntries(IDS.map(id => [id, base.settings.find(setting => setting.id === id).expected]));
  const tolerance = id => base.settings.find(setting => setting.id === id).tolerance;
  let state = null, recoveryError = null, proposal = null, busy = false, epoch = 0, reviewedConnection = null;

  function validScales(scales) {
    return scales && typeof scales === 'object' && !Array.isArray(scales) && Object.keys(scales).length === 3
      && IDS.every(id => typeof scales[id] === 'number' && boundedChange(scales[id], originalScales[id]));
  }
  function derive(scales = state?.current?.scales ?? originalScales) {
    if (!validScales(scales)) fail('The saved scale profile exceeds the immutable baseline bounds.');
    return { ...copy(base), settings: base.settings.map(setting => IDS.includes(setting.id)
      ? { ...copy(setting), expected: scales[setting.id] } : copy(setting)) };
  }
  function validState(value) {
    if (!value || value.protocol !== NATIVE_CALIBRATION_PROTOCOL || value.baseProfileSha256 !== baseHash
      || value.firmwareSha256 !== firmware || !MACHINE.test(value.machineId ?? '')) fail('Saved calibration does not match this machine profile and firmware.');
    if (value.current && (!validScales(value.current.scales) || !HASH.test(value.current.controllerFingerprint ?? '')
      || !Number.isSafeInteger(value.current.revision) || value.current.revision < 1
      || (value.current.controllerUid !== null && !HASH.test(value.current.controllerUid ?? '')))) fail('Saved calibration profile is invalid.');
    const pending = value.pending;
    if (pending && (!UUID.test(pending.transactionId ?? '') || !UUID.test(pending.proposalId ?? '')
      || AXIS_SETTINGS[pending.axis] !== pending.settingId || !HASH.test(pending.beforeFingerprint ?? '')
      || !HASH.test(pending.backupSha256 ?? '') || pending.backupFile !== `${pending.transactionId}.json`
      || !validScales(pending.previousScales) || !same(pending.previousScales, value.current?.scales ?? originalScales)
      || !boundedChange(pending.to, pending.from) || !boundedChange(pending.to, originalScales[pending.settingId])
      || Math.abs(pending.from - pending.previousScales[pending.settingId]) > tolerance(pending.settingId)
      || (pending.controllerUid !== null && !HASH.test(pending.controllerUid ?? ''))
      || (value.current && pending.beforeFingerprint !== value.current.controllerFingerprint))) fail('Saved calibration recovery transaction is invalid.');
    return value;
  }
  async function loadEnvelope(path) {
    const source = await readFile(path, 'utf8');
    if (Buffer.byteLength(source) > 2 * 1024 * 1024) fail('Saved calibration record is oversized.');
    const envelope = JSON.parse(source);
    if (!envelope.value || envelope.digest !== hash(envelope.value)) fail('Saved calibration record failed integrity verification.');
    return envelope.value;
  }
  async function recoveryBackup(pending = state?.pending) {
    if (!pending) fail('No scale transaction needs restoration.');
    const backup = await loadEnvelope(resolve(backupDirectory, pending.backupFile));
    if (hash(backup) !== pending.backupSha256 || backup.protocol !== 'mr1-scale-settings-backup-v1'
      || backup.transactionId !== pending.transactionId || backup.machineId !== state.machineId
      || backup.firmwareSha256 !== firmware || backup.baseProfileSha256 !== baseHash
      || backup.controllerFingerprint !== pending.beforeFingerprint || backup.controllerUid !== pending.controllerUid
      || controllerConfigurationFingerprint(backup.transcript) !== pending.beforeFingerprint
      || !same(backup.scales, pending.previousScales) || !await verifyControllerSettingsSnapshot(backup.settingsSnapshot)) {
      fail('The original settings backup does not match the pending scale transaction.');
    }
    return backup;
  }
  try {
    state = validState(await loadEnvelope(file));
    if (state.pending) await recoveryBackup();
  } catch (error) {
    // A missing state file is a fresh installation. A missing backup after a
    // state was read, a corrupt file, or a changed base always fails closed.
    if (error.code !== 'ENOENT' || state) recoveryError = error.message;
  }

  async function persist(path, value, guard, commit = () => {}) {
    await mkdir(path === file ? directory : backupDirectory, { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    let committed = false;
    try {
      const handle = await open(temporary, 'wx');
      try { await handle.writeFile(JSON.stringify({ value, digest: hash(value) }) + '\n'); await handle.sync(); }
      finally { await handle.close(); }
      guard();
      // Authority check, atomic replacement and in-memory state move together.
      renameSync(temporary, path); committed = true; commit();
    } finally { if (!committed) await unlink(temporary).catch(() => {}); }
  }
  const connection = () => ({ port: c.port, generation: c.generation });
  const sameConnection = binding => Boolean(binding && c.connected && binding.port === c.port && binding.generation === c.generation);
  const currentFingerprint = () => c.preflight?.configurationFingerprint;
  function assertProfile(report = c.preflight, exceptId = null) {
    const allowed = (report?.issues ?? []).filter(issue => exceptId !== null && issue.code === `SETTING_${exceptId}`
      && ['warning', 'blocker'].includes(issue.severity));
    if (report?.protocol !== 'mr1-controller-preflight-v1' || report.simulated !== false || report.boardIdentityPresent !== true
      || allowed.length > 1 || report.counts?.blockers !== allowed.filter(issue => issue.severity === 'blocker').length
      || report.counts?.warnings !== allowed.filter(issue => issue.severity === 'warning').length
      || report.counts?.settingsExpected !== base.settings.length || (!exceptId && report.preflightPassed !== true)
      || report.settings?.length !== base.settings.length || report.settings.some(setting => setting.id !== exceptId && setting.status !== 'PASS')
      || report.settings.some(setting => !Number.isFinite(setting.actual))
      || report.issues?.length !== allowed.length) fail('The complete known-board profile must pass, with every non-scale setting unchanged.');
  }
  function stopped({ requireUnhomed = true, allowBusy = false } = {}) {
    c.fresh(); c.outputsStopped();
    if (!c.connected || c.connecting || c.disconnecting || c.armed || c.fault || (!allowBusy && c.busy)
      || !['Idle', 'Alarm'].includes(c.status.state.name) || c.status.pins.active) fail('Use a stopped, disarmed controller with clear inputs and outputs off.');
    if (requireUnhomed && (c.status.homing.complete !== false || c.status.homing.mask !== 0)) {
      fail('End the measurement session, explicitly Disarm/reset, then reconnect before changing scale. A fully unhomed controller is required.');
    }
    const commissioning = getCommissioningState();
    if (commissioning?.session || commissioning?.recovery?.required || c.commissioningMode) fail('End commissioning and restore its production homing profile first.');
    if (!journalReady()) fail('Resolve the controller journal recovery before calibration.');
  }
  function guardFor(check, { requireUnhomed = true } = {}) {
    if (typeof check !== 'function') fail('A live native controller lease is required.');
    const start = connection(), operationEpoch = epoch;
    return () => {
      check();
      if (!sameConnection(start) || operationEpoch !== epoch) fail('Calibration was cancelled or the controller connection changed.');
      stopped({ requireUnhomed, allowBusy: true });
    };
  }
  function available() {
    if (busy) fail('Another scale calibration operation is still completing.');
    if (recoveryError || state?.pending) fail(recoveryError ?? 'Restore the pending scale transaction before another calibration.');
  }
  function identity(machineId) {
    const evidenceMachine = getCommissioningState()?.machineId;
    if (!MACHINE.test(machineId ?? '') || (state && state.machineId !== machineId)
      || (evidenceMachine && evidenceMachine !== machineId)) fail('Use the same saved machine identity as the loaded commissioning evidence and local scale profile.');
  }
  function currentProfile() {
    if (!same(c.profile, derive())) fail('The active controller expectations differ from the saved scale profile.');
    assertProfile();
    if (state?.current && currentFingerprint() !== state.current.controllerFingerprint) fail('This controller configuration does not match the saved machine calibration.');
  }
  function invalidate(reason) {
    c.motionQualified = false;
    c.lastProbeResult = null; c.lastWorkflowResult = null;
    invalidateQualification(reason);
  }
  const summary = value => value ? copy(Object.fromEntries(Object.entries(value).filter(([key]) => !['port', 'generation', 'transcript', 'settingsSnapshot'].includes(key)))) : null;
  const manager = {
    effectiveProfile() { return derive(); },
    snapshot() {
      return { protocol: NATIVE_CALIBRATION_PROTOCOL, busy,
        profile: state?.current ? { machineId: state.machineId, ...copy(state.current) } : null,
        proposal: proposal && now() <= proposal.expiresAt ? summary(proposal) : null,
        recovery: { required: Boolean(recoveryError || state?.pending), error: recoveryError,
          transactionId: state?.pending?.transactionId ?? null,
          backupFile: state?.pending ? resolve(backupDirectory, state.pending.backupFile) : null },
        bindingRequired: Boolean(state?.current && (!c.connected || !state.current.controllerUid) && !sameConnection(reviewedConnection)),
        requiresUnhomedApply: true, maxChangePercent: MAX_SCALE_CHANGE_RATIO * 100 };
    },
    cancel() { epoch++; proposal = null; reviewedConnection = null; },
    assertReady() {
      if (busy || recoveryError || state?.pending) fail(recoveryError ?? 'Resolve the pending scale calibration before motion.');
      if (!state?.current) return;
      const commissioning = getCommissioningState(), session = commissioning?.session;
      const verifiedUncoupled = commissioning?.temporaryProfileVerified === true && commissioning.recovery?.required === true
        && session?.active === true && session.stage === 'uncoupled' && c.commissioningMode === 'uncoupled'
        && session.requiredHomingSetting === 3 && session.needsTemporaryHomingProfile === true
        && session.binding?.machineId === state.machineId
        && session.binding?.firmwareSha256?.toUpperCase() === firmware
        && session.binding?.controllerFingerprint === state.current.controllerFingerprint
        && c.preflight?.commissioningBaselineFingerprint === state.current.controllerFingerprint
        && c.preflight?.settings?.some(setting => setting.id === 22 && setting.actual === 3 && setting.expected === 3 && setting.status === 'PASS');
      if (verifiedUncoupled) {
        if (!same(c.profile, derive())) fail('The active expectations differ from the saved scale profile.');
        assertProfile();
      } else currentProfile();
      if (state.current.controllerUid) {
        // The full settings fingerprint also includes UID/UUID. Do not rely on
        // the current COM name or the non-unique BOARD label for a match.
        if (!verifiedUncoupled && currentFingerprint() !== state.current.controllerFingerprint) fail('Connected controller does not match the calibrated unit.');
      } else if (!sameConnection(reviewedConnection)) fail('Review and confirm the physical machine for this connection before using its saved scale profile.');
    },
    async bind(input, { check } = {}) {
      keys(input, ['machineId', 'confirmed']); available(); identity(input.machineId);
      if (!state?.current || input.confirmed !== true) fail('Explicitly review the saved machine scale profile before confirming this connection.');
      stopped({ requireUnhomed: false });
      const guard = guardFor(check, { requireUnhomed: false }); guard();
      busy = true;
      try {
        await c.exclusive(async () => {
          await c.preflightRead(derive(), { beforeSend: guard }); guard(); currentProfile();
          await audit('native.calibration.connection-reviewed', { machineId: state.machineId, controllerFingerprint: currentFingerprint(),
            unitIdentityReported: Boolean(state.current.controllerUid) });
          guard(); reviewedConnection = connection();
        });
        return { ...manager.snapshot(), busy: false };
      } finally { busy = false; }
    },
    async prepare(input, { check } = {}) {
      keys(input, ['machineId', 'axis', 'commandedDistance', 'measuredDistance', 'operator', 'instrument', 'confirmedMachine']);
      available(); identity(input.machineId);
      if (!Object.hasOwn(AXIS_SETTINGS, input.axis) || input.confirmedMachine !== true) fail('Select X, Y or Z and explicitly confirm the physical machine being measured.');
      const operator = text(input.operator, 'Operator'), instrument = text(input.instrument, 'Measurement instrument');
      stopped(); currentProfile();
      const guard = guardFor(check); guard();
      const beforeFingerprint = currentFingerprint();
      busy = true; proposal = null;
      try {
        await c.exclusive(async () => {
          await c.preflightRead(derive(), { beforeSend: guard }); guard(); currentProfile();
          if (currentFingerprint() !== beforeFingerprint) fail('Controller settings changed before the measurement review.');
          const transcript = c.lines.join('\n'), uid = controllerUid(transcript);
          const id = AXIS_SETTINGS[input.axis], actual = c.preflight.settings.find(setting => setting.id === id).actual;
          const change = measurement(input, actual, originalScales[id]);
          const settingsSnapshot = await createControllerSettingsSnapshot(c.preflight); guard();
          const created = { proposalId: randomUUID(), machineId: input.machineId, axis: input.axis, settingId: id,
            ...change, operator, instrument, createdAt: new Date(now()).toISOString(), expiresAt: now() + CALIBRATION_PROPOSAL_MS,
            beforeFingerprint, controllerUid: uid, baseProfileSha256: baseHash, firmwareSha256: firmware,
            backupSha256: settingsSnapshot.integrity.digest, transcript, settingsSnapshot, ...connection(),
            note: 'One axis scale only. Every other expected setting stays unchanged. Existing configuration-bound evidence becomes stale; re-home and remeasure before qualification.' };
          await audit('native.calibration.review', summary(created)); guard();
          proposal = created; reviewedConnection = connection();
        });
        return summary(proposal);
      } finally { busy = false; }
    },
    async apply(input, { check } = {}) {
      keys(input, ['proposalId', 'confirmed']); available();
      if (!proposal || input.confirmed !== true || input.proposalId !== proposal.proposalId || now() > proposal.expiresAt || !sameConnection(proposal)) {
        fail('Review a fresh measurement proposal and explicitly approve its exact scale change.');
      }
      stopped(); currentProfile();
      const chosen = proposal, guard = guardFor(check); guard();
      if (currentFingerprint() !== chosen.beforeFingerprint) fail('Settings changed after the reviewed measurement.');
      busy = true;
      try {
        await c.exclusive(async () => {
          await c.preflightRead(derive(), { beforeSend: guard }); guard(); currentProfile();
          if (currentFingerprint() !== chosen.beforeFingerprint || now() > chosen.expiresAt) fail('The reviewed scale proposal is stale.');
          const transactionId = randomUUID();
          const previousScales = state?.current?.scales ?? originalScales;
          const backup = { protocol: 'mr1-scale-settings-backup-v1', transactionId, machineId: chosen.machineId,
            createdAt: new Date(now()).toISOString(), firmwareSha256: firmware, baseProfileSha256: baseHash,
            controllerFingerprint: chosen.beforeFingerprint, controllerUid: chosen.controllerUid,
            scales: copy(previousScales), settingsSnapshot: chosen.settingsSnapshot, transcript: chosen.transcript };
          const pending = { transactionId, proposalId: chosen.proposalId, axis: chosen.axis, settingId: chosen.settingId,
            from: chosen.from, to: chosen.to, beforeFingerprint: chosen.beforeFingerprint, controllerUid: chosen.controllerUid,
            previousScales: copy(previousScales), backupFile: `${transactionId}.json`, backupSha256: hash(backup),
            operator: chosen.operator, instrument: chosen.instrument, commandedDistance: chosen.commandedDistance,
            measuredDistance: chosen.measuredDistance, createdAt: new Date(now()).toISOString() };
          const debt = { protocol: NATIVE_CALIBRATION_PROTOCOL, machineId: chosen.machineId,
            baseProfileSha256: baseHash, firmwareSha256: firmware, current: state?.current ?? null, pending };
          await persist(resolve(backupDirectory, pending.backupFile), backup, guard); guard();
          await persist(file, debt, guard, () => { state = debt; }); guard();
          await audit('native.calibration.pending', copy(pending)); guard();
          invalidate('Axis scale is changing; prior configuration-bound evidence and qualification are invalid.');
          c.preflight = null; c.verifiedSettings = null; c.publish();
          await c.line(`$${chosen.settingId}=${chosen.to}`, undefined, { beforeSend: guard }); guard();
          const scales = { ...previousScales, [chosen.settingId]: chosen.to }, changedProfile = derive(scales);
          await c.preflightRead(changedProfile, { beforeSend: guard }); guard(); assertProfile();
          if (controllerConfigurationFingerprint(c.lines.join('\n'), { [chosen.settingId]: chosen.from }) !== chosen.beforeFingerprint) {
            fail('Scale readback changed another setting or controller identity.');
          }
          const committed = { ...state, pending: null, current: { revision: (state.current?.revision ?? 0) + 1,
            scales, controllerFingerprint: currentFingerprint(), controllerUid: chosen.controllerUid,
            appliedAt: new Date(now()).toISOString(), transactionId, backupFile: pending.backupFile } };
          await audit('native.calibration.readback-verified', { transactionId, machineId: chosen.machineId,
            settingId: chosen.settingId, from: chosen.from, requested: chosen.to,
            actual: c.preflight.settings.find(setting => setting.id === chosen.settingId).actual,
            controllerFingerprint: currentFingerprint(), profileCommitPending: true });
          guard();
          await persist(file, committed, guard, () => {
            state = committed; c.profile = changedProfile; proposal = null; reviewedConnection = connection();
          });
          c.publish();
        });
        return { applied: true, requiresHome: true, requiresRemeasure: true, ...manager.snapshot(), busy: false };
      } catch (error) {
        if (state?.pending) {
          invalidate('Scale write was interrupted; explicit restoration is required.');
          c.faulted(`Scale calibration incomplete: ${error.message} Reconnect and explicitly restore the saved setting.`, false);
        }
        throw error;
      } finally { busy = false; }
    },
    async restore(input, { check } = {}) {
      keys(input, ['transactionId', 'machineId', 'confirmed', 'confirmedMachine']);
      if (busy || recoveryError) fail(recoveryError ?? 'Wait for the pending scale operation.');
      identity(input.machineId);
      if (!state?.pending || input.transactionId !== state.pending.transactionId || input.confirmed !== true || input.confirmedMachine !== true) {
        fail('Review the matching original settings backup and explicitly confirm this physical machine before restoration.');
      }
      stopped();
      const debt = state.pending, guard = guardFor(check); guard();
      busy = true;
      try {
        await recoveryBackup(); guard();
        await c.exclusive(async () => {
          const previousProfile = derive(debt.previousScales);
          await c.preflightRead(previousProfile, { beforeSend: guard }); guard(); assertProfile(c.preflight, debt.settingId);
          if (controllerConfigurationFingerprint(c.lines.join('\n'), { [debt.settingId]: debt.from }) !== debt.beforeFingerprint) {
            fail('Connected board or another setting differs from the original backup; restoration is blocked.');
          }
          const actual = c.preflight.settings.find(setting => setting.id === debt.settingId).actual;
          if (![debt.from, debt.to].some(value => Math.abs(actual - value) <= tolerance(debt.settingId))) fail('The current scale is neither the saved nor reviewed value. Inspect the controller and backup.');
          await audit('native.calibration.restore-reviewed', { transactionId: debt.transactionId, machineId: state.machineId,
            settingId: debt.settingId, from: actual, to: debt.from }); guard();
          invalidate('Calibration recovery invalidated the earlier qualification.');
          c.preflight = null; c.verifiedSettings = null; c.publish();
          if (actual !== debt.from) await c.line(`$${debt.settingId}=${debt.from}`, undefined, { beforeSend: guard });
          guard(); await c.preflightRead(previousProfile, { beforeSend: guard }); guard(); assertProfile();
          if (currentFingerprint() !== debt.beforeFingerprint) fail('The complete original controller configuration did not verify after restoration.');
          await audit('native.calibration.restoration-verified', { transactionId: debt.transactionId,
            controllerFingerprint: currentFingerprint(), profileCommitPending: true }); guard();
          const restored = { ...state, pending: null };
          await persist(file, restored, guard, () => {
            state = restored; c.profile = previousProfile; proposal = null; reviewedConnection = connection();
          });
          c.publish();
        });
        return { restored: true, requiresHome: true, requiresRemeasure: true, ...manager.snapshot(), busy: false };
      } catch (error) {
        invalidate('Scale restoration is incomplete.');
        c.faulted(`Scale restoration incomplete: ${error.message}`, false);
        throw error;
      } finally { busy = false; }
    },
  };
  return manager;
}
