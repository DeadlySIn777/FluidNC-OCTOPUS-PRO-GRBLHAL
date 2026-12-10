import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, open, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultJournalDirectory } from '../service/event-journal.mjs';
import { checkInstallation, START_URL } from './check-installation.mjs';
import { captureInstallationIdentity } from './installation-identity.mjs';
import { isOutsideDirectory } from './path-containment.mjs';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HASH = /^[a-f\d]{64}$/;
const CLOSE_PREVIOUS = 'In the running MR1 page, disconnect the controller, then open Set up / tune → Test controls, recovery & saved records (formerly Commissioning & recovery) and choose Close local service. Reopen this launcher afterward. Closing only the browser does not stop the service.';
const UPDATE_STEPS = [
  'In the current MR1 page, disconnect the controller and choose Close local service under Set up / tune → Test controls, recovery & saved records (formerly Commissioning & recovery).',
  'Extract the complete new ZIP into a new folder. Keep firmware-source.zip with the package.',
  'Open START-MR1-NATIVE.cmd in that new folder. Saved calibration and recovery records stay in the data folder shown below.',
  'If Setup reports that a saved profile does not match the new firmware, complete that review in Setup. Do not delete the old profile to clear it.',
];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Same storage policy as the service, independent of the extracted app folder. */
export function nativeStoragePaths(environment = process.env) {
  const journal = defaultJournalDirectory(environment);
  const root = dirname(journal);
  return { root, dataDirectory: join(journal, 'native'), logsDirectory: join(root, 'logs'), diagnosticsDirectory: join(root, 'diagnostics') };
}

function normalizedPath(value, platform) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return platform === 'win32' ? win32.resolve(value).replace(/[\\/]+$/, '').toLowerCase() : resolve(value);
}

/** Classify evidence; only an actual refused connection permits a new process. */
export function classifyServiceProbe(probe, { appRoot, installationIdentity, dataDirectory, platform = process.platform } = {}) {
  const result = (kind, summary, detail, actions = [], service = null) => ({ kind, ready: kind === 'ready', mayStart: kind === 'absent', summary, detail, actions, service });
  if (probe.kind === 'refused') return result('absent', 'MR1 is not running yet.', 'The fixed local service address refused the connection.');
  if (probe.kind === 'timeout') return result('unresponsive', 'Port 5174 is occupied or not responding.', 'The local startup check reached its time limit; another service was not started.', ['Wait for any current MR1 operation to finish, then close its local service. If the page cannot open, restart Windows while the machine is idle, then reopen this package.']);
  if (probe.kind === 'error') return result('probe-failed', 'The local service address could not be checked.', probe.detail, ['Check the local startup logs and Windows application permissions. Reopen this launcher after the reported problem is resolved.']);
  const state = probe.body;
  if (probe.status !== 200 || !state || typeof state !== 'object' || Array.isArray(state)) {
    return result('occupied', 'Another application answered on port 5174.', `The fixed local address returned ${probe.status ?? 'an invalid response'} instead of the MR1 startup description.`, ['Close the application using http://127.0.0.1:5174, then reopen this launcher. A second MR1 service has not been started.']);
  }
  const old = state.protocol === 'mr1-native-control-v1';
  if (state.protocol !== 'mr1-native-startup-v1' && !old) {
    return result('occupied', 'Another application answered on port 5174.', 'Its response does not identify an MR1 native startup service.', ['Close the application using http://127.0.0.1:5174, then reopen this launcher.']);
  }
  const service = {
    protocol: state.protocol, installationRoot: typeof state.installationRoot === 'string' ? state.installationRoot : null,
    installationIdentity: state.installationIdentity?.schema === 'mr1-installation-identity-v1' && HASH.test(state.installationIdentity.sha256)
      ? { schema: state.installationIdentity.schema, sha256: state.installationIdentity.sha256, files: state.installationIdentity.files } : null,
    processId: Number.isSafeInteger(state.processId) && state.processId > 0 ? state.processId : null,
    startedAt: typeof state.startedAt === 'string' && Number.isFinite(Date.parse(state.startedAt)) ? state.startedAt : null,
    dataDirectory: typeof state.dataDirectory === 'string' ? state.dataDirectory : null,
  };
  if (service.installationRoot && normalizedPath(service.installationRoot, platform) !== normalizedPath(appRoot, platform)) {
    return result('other-installation', 'A different MR1 folder is already running.', `Running folder: ${service.installationRoot}. Selected folder: ${appRoot}.`, [CLOSE_PREVIOUS], service);
  }
  if (old || !service.installationRoot || !service.installationIdentity || !service.processId || !service.startedAt || !service.dataDirectory) {
    return result('older-service', 'An older MR1 service is still running.', 'This process cannot prove that it matches the selected installation. It will not be reused for the update.', [CLOSE_PREVIOUS], service);
  }
  if (!installationIdentity || !HASH.test(installationIdentity.sha256)) {
    return result('identity-unavailable', 'This installation could not be identified.', 'Repair the installation files before reusing or starting the local service.', ['Follow the failed installation check below.'], service);
  }
  if (service.installationIdentity.sha256 !== installationIdentity.sha256) {
    return result('stale-service', 'The running MR1 service predates these files.', 'The folder matches, but its running code and the current application files have different fingerprints.', [CLOSE_PREVIOUS, 'For future updates, extract the ZIP into a new folder rather than overwriting a running installation.'], service);
  }
  if (normalizedPath(service.dataDirectory, platform) !== normalizedPath(dataDirectory, platform)) {
    return result('different-data-directory', 'The running MR1 service uses a different saved-data folder.', `Running data: ${service.dataDirectory}. Expected data: ${dataDirectory}.`, [CLOSE_PREVIOUS, 'Open MR1 under the same Windows account and saved-data environment used for this machine.'], service);
  }
  return result('ready', 'This MR1 installation is already running.', 'The folder, current application files, and saved-data folder match.', [], service);
}

function requestJson(path, { timeoutMs, request }) {
  return new Promise(resolve => {
    let complete = false, timer;
    const finish = result => { if (!complete) { complete = true; clearTimeout(timer); resolve(result); } };
    const req = request({ hostname: '127.0.0.1', port: 5174, path, method: 'GET', agent: false,
      headers: { Accept: 'application/json', Connection: 'close' } }, res => {
      const chunks = []; let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 64 * 1024) { finish({ kind: 'response', status: res.statusCode, body: null }); res.destroy(); req.destroy(); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        finish({ kind: 'response', status: res.statusCode, body });
      });
      res.on('error', error => finish({ kind: 'error', detail: `Local response failed (${error.code ?? 'response error'}).` }));
    });
    req.on('error', error => finish(error.code === 'ECONNREFUSED' ? { kind: 'refused' }
      : error.code === 'MR1_PROBE_TIMEOUT' ? { kind: 'timeout' }
        : { kind: 'error', detail: `Local connection failed (${error.code ?? error.name ?? 'connection error'}).` }));
    timer = setTimeout(() => { finish({ kind: 'timeout' }); req.destroy(Object.assign(new Error('Local service timed out.'), { code: 'MR1_PROBE_TIMEOUT' })); }, timeoutMs);
    req.end();
  });
}

/** Fixed loopback GETs only. Never follows redirects, enumerates or opens USB. */
export async function probeNativeService({ timeoutMs = 1200, request = httpRequest } = {}) {
  const probe = await requestJson('/api/startup', { timeoutMs, request });
  // Previous MR1 packages have /api/state but predate /api/startup. Read only
  // enough to identify that older process; never accept it as a matching build.
  if (probe.kind === 'response' && probe.status === 404) {
    const legacy = await requestJson('/api/state', { timeoutMs, request });
    if (legacy.kind === 'response' && legacy.status === 200 && legacy.body?.protocol === 'mr1-native-control-v1') return legacy;
  }
  return probe;
}

async function savedDataSummary(storage) {
  const profiles = [];
  for (const name of ['native-calibration-profile.json', 'native-commissioning-profile.json']) {
    try {
      const info = await stat(join(storage.dataDirectory, name));
      profiles.push({ name, exists: true, bytes: info.size, modifiedAt: info.mtime.toISOString() });
    } catch (error) { profiles.push({ name, exists: error.code === 'ENOENT' ? false : null, error: error.code === 'ENOENT' ? null : error.message }); }
  }
  return { ...storage, profiles, preservation: 'Machine profiles and recovery records are stored outside the application folder. Installing a new package does not replace them.' };
}

async function latestLaunch(storage) {
  try {
    const path = join(storage.logsDirectory, 'last-launch.json');
    if ((await stat(path)).size > 16 * 1024) return null;
    const record = JSON.parse(await readFile(path, 'utf8'));
    if (record.schema !== 'mr1-launch-log-v1') return null;
    for (const key of ['stdout', 'stderr']) {
      if (typeof record[key] !== 'string' || isOutsideDirectory(storage.logsDirectory, resolve(record[key]))) return null;
    }
    return { schema: record.schema, appRoot: record.appRoot, createdAt: record.createdAt,
      processId: record.processId, stdout: record.stdout, stderr: record.stderr };
  } catch { return null; }
}

async function logTail(path, directory) {
  let handle;
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.isSymbolicLink() || isOutsideDirectory(await realpath(directory), await realpath(path))) throw new Error('Only regular startup log files in the logs folder can be included.');
    handle = await open(path, 'r');
    const info = await handle.stat();
    const bytes = Buffer.alloc(Math.min(info.size, 16 * 1024));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, Math.max(0, info.size - bytes.length));
    return { path, truncated: info.size > bytes.length, text: bytes.subarray(0, bytesRead).toString('utf8') };
  } catch (error) { return { path, error: error.message, text: '' }; }
  finally { await handle?.close(); }
}

export async function inspectStartup({ appRoot = APP_ROOT, mode = 'source', environment = process.env,
  platform = process.platform, nodeVersion = process.versions.node, probe = probeNativeService,
  check = checkInstallation, identify = captureInstallationIdentity } = {}) {
  const root = resolve(appRoot), paths = nativeStoragePaths(environment);
  const installation = await check({ appRoot: root, mode, platform, nodeVersion });
  let installationIdentity = null, identityError = null;
  if (installation.ready) {
    try { installationIdentity = await identify({ appRoot: root }); }
    catch (error) { identityError = error.message; }
  }
  const service = classifyServiceProbe(await probe(), { appRoot: root, installationIdentity, dataDirectory: paths.dataDirectory, platform });
  const ready = installation.ready && !identityError && service.ready;
  const mayStart = installation.ready && !identityError && service.mayStart;
  return {
    schema: 'mr1-startup-diagnostics-v1', createdAt: new Date().toISOString(), scope: 'installation-only',
    hardwareVerified: false, machineMotionPermitted: false, appRoot: root, mode,
    runtime: { platform, architecture: process.arch, nodeVersion, executable: process.execPath },
    installation, installationIdentity, identityError, service, storage: await savedDataSummary(paths),
    lastLaunch: await latestLaunch(paths), ready, mayStart, url: START_URL,
    summary: !installation.ready ? 'The installation needs attention.' : identityError ? 'Application files could not be identified.' : service.summary,
    actions: !installation.ready ? installation.checks.filter(item => !item.ok).flatMap(item => item.actions)
      : identityError ? ['Extract the complete package into a new folder, or restore and rebuild the complete source checkout.', identityError] : service.actions,
    updateSteps: [...UPDATE_STEPS],
  };
}

const escapeHtml = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const list = values => `<ol>${values.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ol>`;
export function renderDiagnosticHtml(report) {
  const logSections = (report.logs ?? []).map(log => `<details><summary>${escapeHtml(log.path)}</summary><pre>${escapeHtml(log.error || log.text || 'No startup messages recorded.')}</pre>${log.truncated ? '<p>Showing the final 16 KB.</p>' : ''}</details>`).join('');
  const checks = report.installation.checks.map(check => `<section class="check"><h3>${check.ok ? 'OK' : 'Needs action'}: ${escapeHtml(check.label)}</h3><p>${escapeHtml(check.detail)}</p>${check.actions.length ? list(check.actions) : ''}</section>`).join('');
  const profiles = report.storage.profiles.map(profile => `<li>${escapeHtml(profile.name)}: ${profile.exists === true ? `saved (${escapeHtml(profile.modifiedAt)})` : profile.exists === false ? 'not saved yet' : escapeHtml(profile.error)}</li>`).join('');
  const openApp = report.ready ? `<a class="button" href="${START_URL}">Open MR1</a>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>MR1 startup report</title><style>body{font:16px/1.55 system-ui,sans-serif;color:#16202d;background:#f3f5f7;margin:0}main{max-width:850px;margin:auto;padding:28px 22px 70px}h1{font-size:30px;line-height:1.2}h2{margin-top:32px}.card,.check,details{background:white;border:1px solid #ccd3db;border-radius:8px;padding:16px;margin:14px 0}.summary{border-left:6px solid ${report.ready || report.mayStart ? '#268554' : '#b26a11'}}li{margin:9px 0}pre,code{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}p{overflow-wrap:anywhere}.button{display:inline-block;padding:9px 14px;background:#143f68;color:white;border-radius:5px;margin:6px 12px 6px 0}a{color:#154c7e}small{color:#435361}</style></head><body><main>
<p>MR1 · startup and recovery</p><h1>${escapeHtml(report.summary)}</h1><div class="card summary"><p>${escapeHtml(report.service.detail)}</p>${report.actions.length ? list(report.actions) : report.mayStart ? '<p>Open START-MR1-NATIVE.cmd to start this installation.</p>' : ''}${openApp}<a href="diagnostics.json" download="MR1-diagnostics.json">Save diagnostic report</a></div>
<h2>Saved machine data</h2><p>${escapeHtml(report.storage.preservation)}</p><p><code>${escapeHtml(report.storage.dataDirectory)}</code></p><ul>${profiles}</ul><p>The report includes installation checks, local paths, and recent startup logs. It does not copy machine profiles, journals, or cutting files.</p>
<details><summary>Update to a new package</summary>${list(report.updateSteps)}<p>For an extra backup, copy the saved-data folder after disconnecting the controller and closing the local service. Keep the original folder in place.</p></details>
<h2>Installation checks</h2>${checks}<h2>Local service</h2><div class="card"><p>${escapeHtml(report.service.summary)}</p><p>${escapeHtml(report.service.detail)}</p><p>Selected folder: <code>${escapeHtml(report.appRoot)}</code></p>${report.service.service ? `<p>Running process: ${escapeHtml(report.service.service.processId ?? 'not reported')} · started ${escapeHtml(report.service.service.startedAt ?? 'not reported')}</p>` : ''}<p>Application fingerprint: <code>${escapeHtml(report.installationIdentity?.sha256 ?? report.identityError ?? 'unavailable')}</code></p></div>
<h2>Recent startup logs</h2>${logSections || '<p>No launcher logs have been recorded yet.</p>'}<p><code>${escapeHtml(report.storage.logsDirectory)}</code></p><small>Created ${escapeHtml(report.createdAt)}. This report does not connect to the controller or approve machine motion.</small></main></body></html>`;
}

async function writePointer(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  await rename(temp, path);
}

export async function writeDiagnosticReport(report) {
  const id = `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-${randomUUID().slice(0, 8)}`;
  const directory = join(report.storage.diagnosticsDirectory, id);
  await mkdir(directory, { recursive: true });
  report.logs = report.lastLaunch ? await Promise.all([logTail(report.lastLaunch.stderr, report.storage.logsDirectory), logTail(report.lastLaunch.stdout, report.storage.logsDirectory)]) : [];
  const json = join(directory, 'diagnostics.json'), html = join(directory, 'index.html');
  await writeFile(json, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  await writeFile(html, renderDiagnosticHtml(report), { flag: 'wx' });
  return { directory, json, html, url: pathToFileURL(html).href };
}

async function spawnNativeService({ appRoot, environment, logs }) {
  const stdout = await open(logs.stdout, 'wx');
  let stderr;
  try {
    stderr = await open(logs.stderr, 'wx');
    const child = spawn(process.execPath, [join(appRoot, 'service/native-server.mjs')], {
      cwd: appRoot, env: environment, detached: true, windowsHide: true, stdio: ['ignore', stdout.fd, stderr.fd],
    });
    const state = { exited: false, exitCode: null, error: null };
    child.on('exit', code => { state.exited = true; state.exitCode = code; });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.on('error', error => { state.error = error.message; });
    child.unref();
    return { processId: child.pid, state };
  } finally { await stdout.close(); await stderr?.close(); }
}

/** Starts only a fully checked app with no listener. Never sends controller API mutations. */
export async function runStartup({ launch = false, appRoot = APP_ROOT, mode = 'source', environment = process.env,
  platform = process.platform, nodeVersion = process.versions.node, inspect = inspectStartup,
  probe = probeNativeService, startProcess = spawnNativeService, wait = delay, startupTimeoutMs = 12_000 } = {}) {
  const report = await inspect({ appRoot, mode, environment, platform, nodeVersion, probe });
  if (launch && report.mayStart) {
    const id = `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-${randomUUID().slice(0, 8)}`;
    await mkdir(report.storage.logsDirectory, { recursive: true });
    const logs = { schema: 'mr1-launch-log-v1', appRoot: report.appRoot, createdAt: new Date().toISOString(),
      stdout: join(report.storage.logsDirectory, `native-${id}.stdout.log`), stderr: join(report.storage.logsDirectory, `native-${id}.stderr.log`) };
    report.lastLaunch = logs;
    report.mayStart = false;
    try {
      const child = await startProcess({ appRoot: report.appRoot, environment, logs });
      logs.processId = child.processId;
      await writePointer(join(report.storage.logsDirectory, 'last-launch.json'), logs);
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline) {
        const service = classifyServiceProbe(await probe(), { appRoot: report.appRoot,
          installationIdentity: report.installationIdentity, dataDirectory: report.storage.dataDirectory, platform });
        report.service = service;
        if (service.ready) {
          report.ready = true; report.summary = 'MR1 is running locally.'; report.actions = [];
          break;
        }
        if (!service.mayStart) { report.summary = service.summary; report.actions = service.actions; break; }
        if (child.state.exited || child.state.error) throw new Error(child.state.error ?? `The MR1 service exited with code ${child.state.exitCode ?? 'unknown'}.`);
        await wait(200);
      }
      if (!report.ready && report.service.mayStart) throw new Error('The MR1 service did not become available within 12 seconds.');
    } catch (error) {
      report.ready = false; report.summary = 'MR1 could not start.';
      report.service = { kind: 'start-failed', ready: false, mayStart: false, summary: report.summary, detail: error.message, actions: [], service: null };
      report.actions = ['Read the startup error below, resolve that problem, then reopen START-MR1-NATIVE.cmd.', 'Use DIAGNOSE-MR1.cmd to create a fresh report without starting a service.'];
    }
  }
  let files;
  try { files = await writeDiagnosticReport(report); }
  catch (error) {
    // A report-export failure must not hide an app that is already healthy.
    // Diagnostics-only still reports its own write failure to the wrapper.
    if (!launch || !report.ready) throw error;
    files = { directory: null, json: null, html: null, url: null, error: error.message };
    report.actions.push(`MR1 is running, but its diagnostic report could not be saved: ${error.message}`);
  }
  return { ...report, report: files, openUrl: launch && report.ready ? START_URL : files.url, launched: launch && report.ready };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node tools/startup-diagnostics.mjs [--package] [--launch] [--json]\nDefault: write a local startup report without starting a service. --launch starts a checked app only when the fixed local service address refuses the connection. No controller discovery or connection.');
  } else if (args.some(arg => !['--package', '--launch', '--json'].includes(arg))) {
    console.error('Unknown option. Use --help for startup diagnostics.'); process.exitCode = 2;
  } else {
    try {
      const result = await runStartup({ mode: args.includes('--package') ? 'package' : 'source', launch: args.includes('--launch') });
      console.log(args.includes('--json') ? JSON.stringify(result) : [result.summary, ...result.actions, `Saved machine data: ${result.storage.dataDirectory}`, `Report: ${result.report.html}`, `Diagnostic export: ${result.report.json}`].join('\n'));
      process.exitCode = result.ready || result.mayStart ? 0 : 1;
    } catch (error) {
      console.log(args.includes('--json') ? JSON.stringify({ ready: false, summary: 'Startup diagnostics could not finish.', error: error.message, actions: ['Check the launcher output and local file permissions, then reopen MR1.'] }) : `Startup diagnostics could not finish: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
