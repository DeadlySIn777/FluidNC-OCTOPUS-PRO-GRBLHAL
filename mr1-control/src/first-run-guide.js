import ioManifest from '../../grblHAL-STM32F4/mr1/io-manifest.json' with { type: 'json' };
import { COMMISSIONING_CHECKS } from './commissioning-record.js';

// A view of the existing native policy, never a second commissioning authority.
// This module has no storage, network, serial, settings-write or motion methods.
const checks = new Map(COMMISSIONING_CHECKS.map(check => [check.id, check]));
const list = value => Array.isArray(value) ? value : [];
const action = (id, label, detail, target, extra = {}) => ({ id, label, detail, target, ...extra });

export function getFirstRunHardware() {
  const drive = ioManifest.motion.cl57t_v41;
  return {
    source: 'grblHAL-STM32F4/mr1/io-manifest.json',
    status: ioManifest.status,
    machine: ioManifest.machine.model,
    controller: ioManifest.board.model,
    mcu: ioManifest.board.mcu,
    controllerVoltage: ioManifest.board.main_supply_vdc,
    driver: drive.driver,
    motor: drive.motor,
    motorCount: ioManifest.machine.physical_motors,
    driverSetup: { s1: drive.s1, s3: drive.s3, switches: [...drive.s2_sw1_to_sw8_initial],
      direction: drive.direction_status, power: drive.power, encoder: drive.encoder },
    // Baseline values are not readback or measured calibration.
    baselineScales: { ...ioManifest.motion.steps_per_mm },
    baselineScalesNote: 'Configured baseline in steps/mm; verify current controller readback before calculating a correction.',
    endstops: ioManifest.signals.filter(signal => signal.direction === 'input' && signal.macro.endsWith('_LIMIT'))
      .map(signal => ({ axis: signal.role.match(/^conditioned (.+?) home/)?.[1] ?? signal.macro,
        connector: signal.connector, gpio: signal.gpio, role: signal.role })),
    homeRule: ioManifest.electrical_domains.find(domain => domain.name === '5v_home_isolated').rule,
    logicRule: ioManifest.electrical_domains.find(domain => domain.name === 'logic').rule,
  };
}

function missingCheck(value) {
  const definition = checks.get(value.id);
  return { id: value.id, title: definition?.title ?? value.title ?? value.id,
    criterion: definition?.criterion ?? '', method: definition?.method ?? '',
    stageId: definition?.stageId ?? null, issues: [...list(value.issues)] };
}

/** Project a current /api/state response. A local checklist cannot advance it. */
export function buildFirstRunGuide(snapshot = null) {
  const state = snapshot ?? {};
  const commissioning = state.commissioning ?? {};
  const connected = state.protocol === 'mr1-native-control-v1' && state.connected === true && !state.linkLost;
  const preflightPassed = connected && state.preflight?.preflightPassed === true
    && state.preflight.simulated === false && state.preflight.counts?.warnings === 0
    && state.preflight.counts?.blockers === 0;
  const evidenceLoaded = preflightPassed && commissioning.evidenceLoaded === true;
  const usable = preflightPassed && !state.fault;
  const access = usable && evidenceLoaded ? commissioning.access : null;
  const session = usable && commissioning.session?.active === true ? commissioning.session : null;
  const activeStage = session?.stage ?? null;
  const pendingRestore = commissioning.recovery?.required === true;
  const motionQualified = usable && state.motionQualified === true && !pendingRestore;
  const definitions = list(commissioning.definitions);
  const stages = definitions.map(definition => {
    const result = list(access?.stages).find(stage => stage.id === definition.id);
    const eligible = result?.eligible === true;
    return { id: definition.id, title: definition.title, eligible,
      state: activeStage === definition.id ? 'active' : eligible ? 'available' : result ? 'blocked' : 'unknown',
      capabilities: [...list(definition.capabilities)], limits: { ...definition.limits },
      warning: definition.warning ?? '', missingChecks: list(result?.missingChecks).map(missingCheck),
      issues: [...list(result?.issues)] };
  });
  const stage = id => stages.find(value => value.id === id);
  const eligible = id => stage(id)?.eligible === true;
  const wiringRecorded = motionQualified || eligible('uncoupled');
  const setupRecorded = motionQualified || eligible('air-run') || eligible('cut-trial');
  const steps = [
    { id: 'wire', title: 'Wire', state: wiringRecorded ? 'recorded' : access ? 'needs-evidence' : 'unknown',
      detail: wiringRecorded ? 'The native service accepted the wiring prerequisites for bounded tests.'
        : 'Finish the existing wiring guide, including four independent home inputs. Physical checks are not recorded here.' },
    { id: 'setup', title: 'Setup / tune', state: setupRecorded ? 'recorded'
      : activeStage && !['air-run', 'cut-trial'].includes(activeStage) ? 'active' : wiringRecorded ? 'available' : 'pending',
      detail: setupRecorded ? 'The setup prerequisites for a reviewed trial are recorded.'
        : 'Use the existing bounded stages for motor checks, homing, measured travel, probe and spindle setup.' },
    { id: 'cut', title: 'Cut', state: motionQualified ? 'recorded'
      : ['air-run', 'cut-trial'].includes(activeStage) ? 'active' : setupRecorded ? 'available' : 'pending',
      detail: motionQualified ? 'Production commissioning evidence is accepted for this connection. Review every job before starting.'
        : 'Preview a spindle-off air run, then a controlled cutting trial. An eligible stage is not a passed test.' },
  ];

  let nextAction;
  let missingChecks = [];
  if (!snapshot || state.protocol !== 'mr1-native-control-v1') {
    nextAction = action('open-wiring', 'Finish the wiring',
      'Open the existing wire-by-wire guide. This view has no live controller evidence yet.', 'wiring');
  } else if (state.journalReady === false) {
    nextAction = action('review-journal', 'Review the interrupted session',
      'Use the native recovery control to review the previous operation before reconnecting or resuming setup.', 'recovery');
  } else if (pendingRestore && !(activeStage === 'uncoupled' && commissioning.temporaryProfileVerified === true)) {
    nextAction = action('restore-profile', 'Restore the production homing profile',
      commissioning.recovery.error ?? 'The temporary uncoupled-test profile is still pending restoration. Follow the existing restore control; reconnect stopped and disarmed if needed.', 'commissioning');
  } else if (state.connecting || state.disconnecting) {
    nextAction = action('wait-connection', 'Wait for the connection operation',
      'The native service is completing the current connection or disconnection.', 'native');
  } else if (!connected) {
    nextAction = action('connect', 'Connect the controller',
      'Select the installed Octopus COM port in Machine Control. Connection reads identity and settings; it does not start motion.', 'native');
  } else if (state.calibration?.recovery?.required) {
    nextAction = action('restore-scale', 'Restore the interrupted scale change',
      state.calibration.recovery.error ?? 'Keep the same machine stopped and disarmed. Use the saved scale restoration control in Setup, then re-home and remeasure.', 'calibration');
  } else if (state.fault) {
    nextAction = action('resolve-fault', 'Review the controller fault', String(state.fault), 'native');
  } else if (!preflightPassed) {
    nextAction = action('review-preflight', 'Review the controller check',
      list(state.preflight?.issues).map(issue => issue.message).filter(Boolean).join(' ')
        || 'The physical board identity and settings must match the native profile before setup can proceed.', 'native');
  } else if (!state.status) {
    nextAction = action('read-status', 'Wait for current controller status',
      'A connection and settings check do not establish the current axis or input state.', 'native');
  } else if (state.busy || ['running', 'paused', 'draining'].includes(state.job?.state)) {
    nextAction = action('monitor-operation', 'Review the active operation',
      'Use Machine Control to monitor, hold or stop the current operation before starting another setup step.', 'native');
  } else if (state.calibration?.bindingRequired) {
    nextAction = action('bind-scale', 'Confirm the calibrated machine',
      'Review the saved machine identity in Setup and confirm this physical connection before using its scale profile.', 'calibration');
  } else if (session) {
    const current = stage(activeStage);
    nextAction = action('continue-stage', `Continue ${current?.title ?? activeStage}`,
      'Use the existing Machine Control buttons within this session’s limits. Record the actual result afterward; opening a session does not pass a test.', 'native', { stageId: activeStage });
  } else if (motionQualified) {
    nextAction = state.status.homing?.complete !== true
      ? action('review-homing', 'Review homing before the job', 'Use the existing homing control after checking the travel paths.', 'native')
      : action('review-job', state.program ? 'Review the loaded job' : 'Load and preview the job',
        'Confirm the tool, workholding, offsets and full toolpath in the existing program controls before an explicit start.', 'program');
  } else if (commissioning.access?.productionEvidenceComplete === true && evidenceLoaded) {
    nextAction = action('import-qualification', 'Import the completed commissioning record',
      'The staged evidence is complete. Use the existing production qualification import to bind it to this connection.', 'commissioning');
  } else if (!evidenceLoaded) {
    nextAction = action('import-evidence', 'Record or load your setup checks',
      'Choose the task you completed and save its actual result. If you already have a record, import it here and load it for review.', 'commissioning');
  } else if (!access || stages.length === 0) {
    nextAction = action('read-evidence', 'Read the current commissioning status',
      'The native service has not supplied stage eligibility for the current evidence and connection.', 'commissioning');
  } else if (eligible('cut-trial') || eligible('air-run')) {
    const nextStage = eligible('cut-trial') ? 'cut-trial' : 'air-run';
    const suitableProgram = state.program && state.job?.state === 'loaded'
      && state.program.airRun === (nextStage === 'air-run');
    nextAction = suitableProgram
      ? action('review-trial', `Review ${stage(nextStage).title}`,
        'The native policy accepts the prerequisites. Review physical preparation and the exact loaded program in the existing stage control.', 'commissioning', { stageId: nextStage })
      : action('load-trial', nextStage === 'air-run' ? 'Load a spindle-off air-run file' : 'Load the controlled cutting-trial file',
        'Load and preview the exact file in Machine Control before starting a reviewed stage. This guide sends no commands.', 'program', { stageId: nextStage });
  } else {
    // Follow the policy’s next evidence dependency. The later stage lists the
    // evidence still needed; an available earlier stage may gather that evidence.
    let target = !eligible('uncoupled') ? stage('uncoupled')
      : !eligible('homing') ? stage('homing')
        : !eligible('motion') ? stage('motion') : stage('air-run');
    missingChecks = target?.missingChecks ?? [];
    const first = missingChecks[0];
    let testStage = !eligible('homing') && eligible('uncoupled') ? 'uncoupled'
      : !eligible('motion') && eligible('homing') ? 'homing'
        : ['axis_x', 'axis_z', 'dual_y'].includes(first?.stageId) && eligible('motion') ? 'motion'
          : first?.stageId === 'probing' && eligible('probing') ? 'probing'
            : first?.stageId === 'spindle' && eligible('spindle') ? 'spindle' : null;
    if (testStage) {
      nextAction = action('review-stage', `Review ${stage(testStage).title}`,
        `Use the existing bounded stage to gather the next physical evidence.${first ? ` Next record: ${first.title}.` : ''}`,
        'commissioning', { stageId: testStage });
    } else if (first) {
      nextAction = action('record-check', `Record ${first.title}`,
        first.criterion || first.issues.join(' '), ['wiring', 'safety', 'identity'].includes(first.stageId) ? 'wiring' : 'commissioning',
        { checkId: first.id });
    } else {
      nextAction = action('review-binding', 'Review the evidence binding',
        target?.issues.join(' ') || 'The service has not accepted this evidence for the current machine and controller.', 'commissioning');
    }
  }
  return { steps, nextAction, live: { connected, preflightPassed, evidenceLoaded, motionQualified },
    commissioning: { stages, activeStage, missingChecks }, hardware: getFirstRunHardware(),
    note: 'This guide displays native status. It does not grant motion permission or mark physical work complete.' };
}

function positiveNumber(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
    value = Number(trimmed);
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Calculate only; use positive travel magnitudes measured in the same unit. */
export function calculateScaleCandidate({ currentScale, commandedDistance, measuredDistance } = {}) {
  const values = { currentScale: positiveNumber(currentScale), commandedDistance: positiveNumber(commandedDistance),
    measuredDistance: positiveNumber(measuredDistance) };
  const labels = { currentScale: 'Current steps/mm', commandedDistance: 'Commanded distance', measuredDistance: 'Measured distance' };
  const errors = Object.keys(values).filter(key => values[key] === null)
    .map(key => `${labels[key]} must be a positive finite number. Use travel magnitudes; check axis direction separately.`);
  const note = 'Candidate only. Both distances must use the same units. No settings are written; a reviewed change needs controller readback and another physical measurement.';
  if (errors.length) return { ok: false, errors, candidateScale: null, changePercent: null, warnings: [], note };
  const candidateScale = values.currentScale * (values.commandedDistance / values.measuredDistance);
  const changePercent = (candidateScale / values.currentScale - 1) * 100;
  if (!Number.isFinite(candidateScale) || candidateScale <= 0 || !Number.isFinite(changePercent)) {
    return { ok: false, errors: ['The calculated scale is outside the finite numeric range. Check the entered units and measurements.'],
      candidateScale: null, changePercent: null, warnings: [], note };
  }
  return { ok: true, errors: [], candidateScale, changePercent, values,
    warnings: Math.abs(changePercent) > 20 ? ['Large correction: verify units, microstep setting, screw lead and mechanical slip before changing scale.'] : [], note };
}
