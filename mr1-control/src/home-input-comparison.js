import { parseGrblStatus } from './telemetry/grbl-status.js';

// MR1H bit order. Compare raw changes, never a hard-coded switch polarity.
const INPUTS = [
  { key: 'x', name: 'X', stop: 'STOP0', pin: 'PG6' },
  { key: 'yl', name: 'Y-left', stop: 'STOP1', pin: 'PG9' },
  { key: 'z', name: 'Z', stop: 'STOP2', pin: 'PG10' },
  { key: 'yr', name: 'Y-right', stop: 'STOP3', pin: 'PG11' },
];
const RELEASED = 'All home switches released';
const RELEASE = 'Release all four switches and capture “All home switches released” again.';
const SHA256 = /^[a-f0-9]{64}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const time = value => typeof value === 'string' && ISO.test(value) ? Date.parse(value) : NaN;
const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
const channel = input => `${input.name} (${input.stop} / ${input.pin})`;
const level = (mask, index) => mask & (1 << index) ? 'HIGH' : 'LOW';

function contextOf(sample) {
  if (!text(sample?.connectionId) || !text(sample.port)) return null;
  const { configurationFingerprint: config, firmwareArtifactSha256: artifact, preflightCapturedAt: preflight } = sample;
  if ([config, artifact].some(value => value != null && (typeof value !== 'string' || !SHA256.test(value)))
    || (preflight != null && !Number.isFinite(time(preflight)))) return null;
  // An input fault can prevent preflight. Compare only like-for-like records,
  // including absence of a fingerprint. A package hash is not board identity.
  return JSON.stringify([sample.connectionId, sample.port, config?.toUpperCase() ?? null,
    preflight ?? null, artifact?.toUpperCase() ?? null]);
}

function validLevels(sample) {
  const { rawHighMask: mask, levels, rawStatus } = sample;
  if (!Number.isInteger(mask) || mask < 0 || mask > 15) return false;
  if (levels !== undefined && !INPUTS.every(({ key }, i) => levels?.[key] === level(mask, i))) return false;
  return rawStatus === undefined || (typeof rawStatus === 'string' && rawStatus.length <= 4096
    && parseGrblStatus(rawStatus, null, { receivedAt: sample.controllerReceivedAt })?.homeInputs?.rawHighMask === mask);
}

function describe(index, released, held) {
  const input = INPUTS[index];
  const row = { key: input.key, label: `${input.name} · ${input.stop}` };
  if (held === undefined) return { ...row, state: 'missing', detail: `Hold only the ${input.name} switch and capture its levels.` };
  if (held === null) return { ...row, state: 'conflict', detail: `Repeated ${input.name} readings disagree. ${RELEASE} Then retest ${input.name}.` };
  const changed = INPUTS.filter((_, i) => (released ^ held) & (1 << i));
  if (!changed.length) return { ...row, state: 'unchanged',
    detail: `No input changed with ${input.name} held. Check the switch and its path to ${input.stop} / ${input.pin}.` };
  if (changed.length > 1) return { ...row, state: 'multiple',
    detail: `${changed.map(channel).join(', ')} changed together. Check for a shared path or a second held switch.` };
  if (changed[0] !== input) return { ...row, state: 'wrong',
    detail: `${input.name} held: ${channel(changed[0])} changed instead of ${channel(input)}. Check the connector labels.` };
  return { ...row, state: 'changed',
    detail: `Only ${input.stop} / ${input.pin} changed: ${level(released, index)} → ${level(held, index)}.` };
}

/** Capture-order diagnostic only. "complete" describes the comparison, never a commissioning result. */
export function compareHomeObservations(observations) {
  const held = new Map(), lastReport = new Map();
  let reference = null, context = null, issue = '';
  function invalidate(message) {
    reference = null; context = null; held.clear(); issue = message;
  }
  if (!Array.isArray(observations) || observations.length > 100) observations = [null];
  for (const sample of observations) {
    const binding = contextOf(sample);
    if (!binding) { invalidate('A connection or configuration could not be identified.'); continue; }
    const received = time(sample.controllerReceivedAt), observed = time(sample.observedAt);
    const previous = lastReport.get(sample.connectionId) ?? -Infinity;
    if (Number.isFinite(received)) lastReport.set(sample.connectionId, Math.max(previous, received));
    if (!Number.isFinite(received) || !Number.isFinite(observed) || received <= previous
      || observed < received || observed - received >= 1500) {
      invalidate('A report was stale, reused or out of order. Wait for a fresh reading.'); continue;
    }
    const index = INPUTS.findIndex(input => sample.label === `${input.name} home switch held`);
    if ((index < 0 && sample.label !== RELEASED) || !validLevels(sample)) {
      invalidate('A switch label or raw reading was inconsistent.'); continue;
    }
    if (sample.label === RELEASED) {
      if (binding !== context || reference !== sample.rawHighMask) held.clear();
      else for (const [key, value] of held) if (value === null) held.delete(key);
      context = binding; reference = sample.rawHighMask; issue = '';
    } else if (reference !== null) {
      if (binding !== context) { invalidate('The connection or configuration changed.'); continue; }
      const prior = held.get(index);
      held.set(index, prior === undefined || prior === sample.rawHighMask ? sample.rawHighMask : null);
    }
  }
  const rows = INPUTS.map((_, i) => describe(i, reference, held.get(i)));
  if (reference === null) {
    const summary = issue ? `${issue} ${RELEASE}` : 'Release all four switches and capture “All home switches released” first.';
    return { summary, rows: rows.map(row => ({ ...row, state: issue ? 'conflict' : 'missing',
      detail: 'A fresh released reference is needed before testing this switch.' })), complete: false };
  }
  const matched = rows.filter(row => row.state === 'changed').length;
  const complete = matched === INPUTS.length;
  const summary = complete ? 'Each switch changed only its own input. This is an observation, not a commissioning result.'
    : rows.some(row => row.state === 'conflict') ? `Repeated readings disagree. ${RELEASE} Retest the conflicting switches.`
      : `${matched} of 4 switches changed only their own input. ${rows.some(row => row.state === 'missing')
        ? 'Hold one switch at a time and capture its levels.' : 'Review the unexpected responses below.'}`;
  return { summary, rows, complete };
}
