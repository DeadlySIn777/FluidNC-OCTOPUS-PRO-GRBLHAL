import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureInstallationIdentity, builtUiFiles } from '../tools/installation-identity.mjs';
import { classifyServiceProbe, inspectStartup, nativeStoragePaths, probeNativeService, renderDiagnosticHtml, runStartup } from '../tools/startup-diagnostics.mjs';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const identity = Object.freeze({ schema: 'mr1-installation-identity-v1', sha256: 'a'.repeat(64), files: 10 });
const expected = { appRoot: 'C:\\MR1 new', installationIdentity: identity, dataDirectory: 'C:\\Users\\Operator\\AppData\\Local\\MR1-Control\\journal\\native', platform: 'win32' };
const startup = changes => ({ kind: 'response', status: 200, body: {
  protocol: 'mr1-native-startup-v1', installationRoot: expected.appRoot, installationIdentity: identity,
  dataDirectory: expected.dataDirectory, processId: 4321, startedAt: '2026-12-10T12:00:00.000Z', ...changes,
} });

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), 'mr1 startup tests '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function linkFixture(t, source, link) {
  try { await symlink(source, link); return true; }
  catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.skip('This Windows account cannot create a symlink fixture.');
    return false;
  }
}

async function installationFixture(t) {
  const base = await folder(t), root = join(base, 'app');
  const files = {
    'package.json': '{"type":"module"}', 'package-lock.json': '{"lockfileVersion":3}',
    'service/native-server.mjs': '// synthetic identity fixture; never executed\n',
    'service/profiles/mr1-settings.json': '{"fixture":true}', 'src/controller.js': '// fixture\n',
    'dist/start.html': '<script type="module" src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css">',
    'dist/index.html': '<script type="module" src="/assets/app.js"></script>',
    'dist/assets/app.js': 'import "./chunk.js";', 'dist/assets/chunk.js': '// chunk\n', 'dist/assets/app.css': 'body{color:black}',
    'tools/installation-identity.mjs': '// fixture\n', 'tools/startup-diagnostics.mjs': '// fixture\n',
    'tools/check-installation.mjs': '// fixture\n', 'tools/path-containment.mjs': '// fixture\n',
    'portable/START-MR1-NATIVE.cmd': '@echo off\n', 'portable/START-MR1-NATIVE.ps1': '# fixture\n', 'portable/DIAGNOSE-MR1.cmd': '@echo off\n',
  };
  for (const [name, text] of Object.entries(files)) { await mkdir(dirname(join(root, name)), { recursive: true }); await writeFile(join(root, name), text); }
  return { base, root, environment: { LOCALAPPDATA: join(base, 'local data') } };
}

const checked = (ready = true) => ({ ready, checks: [{ id: 'synthetic-installation-policy-input', label: 'Synthetic installation policy input', ok: ready,
  detail: 'This test does not manufacture or accept a firmware artifact.', actions: ready ? [] : ['Restore the exact required firmware.'] }] });

test('current file fingerprints detect overwritten service, source, built chunks and launchers without trusting a manifest', async t => {
  const f = await installationFixture(t);
  await writeFile(join(f.root, 'BUILD-MANIFEST.json'), '{"sourceRevision":"unchanged"}');
  let previous = await captureInstallationIdentity({ appRoot: f.root });
  assert.equal(previous.schema, 'mr1-installation-identity-v1');
  assert.match(previous.sha256, /^[a-f\d]{64}$/);
  for (const file of ['service/native-server.mjs', 'src/controller.js', 'dist/assets/chunk.js', 'portable/START-MR1-NATIVE.ps1']) {
    await writeFile(join(f.root, file), `// changed ${file}\n`);
    const current = await captureInstallationIdentity({ appRoot: f.root });
    assert.notEqual(current.sha256, previous.sha256, file);
    previous = current;
  }
  assert.equal(await readFile(join(f.root, 'BUILD-MANIFEST.json'), 'utf8'), '{"sourceRevision":"unchanged"}');
});

test('identical files keep their fingerprint after extraction to a different folder and portable launcher layout', async t => {
  const f = await installationFixture(t), copy = join(f.base, 'next package');
  await cp(f.root, copy, { recursive: true });
  for (const name of ['START-MR1-NATIVE.cmd', 'START-MR1-NATIVE.ps1', 'DIAGNOSE-MR1.cmd']) await cp(join(copy, 'portable', name), join(copy, name));
  assert.deepEqual(await captureInstallationIdentity({ appRoot: copy }), await captureInstallationIdentity({ appRoot: f.root }));
});

test('missing or external UI assets and linked source files cannot produce an installation identity', async t => {
  const f = await installationFixture(t);
  await rm(join(f.root, 'dist/assets/app.js'));
  await assert.rejects(captureInstallationIdentity({ appRoot: f.root }), /app.js/);
  await writeFile(join(f.root, 'dist/start.html'), '<script type="module" src="https://example.test/app.js"></script>');
  await assert.rejects(builtUiFiles(join(f.root, 'dist')), /nonlocal asset/);
  await writeFile(join(f.root, 'dist/start.html'), '<script type="module" src="/assets/app.css"></script>');
  await writeFile(join(f.root, 'dist/index.html'), '<script type="module" src="/assets/app.css"></script>');
  if (!await linkFixture(t, join(f.root, 'src/controller.js'), join(f.root, 'src/linked.js'))) return;
  await assert.rejects(captureInstallationIdentity({ appRoot: f.root }), /symbolic links/);
});

test('only a refused connection allows startup; old, stale, foreign, occupied and unresponsive services are explicit', () => {
  const cases = [
    [{ kind: 'refused' }, 'absent', false, true],
    [startup(), 'ready', true, false],
    [startup({ installationRoot: 'C:\\MR1 old' }), 'other-installation', false, false],
    [startup({ installationIdentity: { ...identity, sha256: 'b'.repeat(64) } }), 'stale-service', false, false],
    [startup({ protocol: 'mr1-native-control-v1' }), 'older-service', false, false],
    [startup({ installationIdentity: null }), 'older-service', false, false],
    [startup({ dataDirectory: 'D:\\unrelated data' }), 'different-data-directory', false, false],
    [startup({ protocol: 'some-other-server' }), 'occupied', false, false],
    [{ kind: 'response', status: 200, body: null }, 'occupied', false, false],
    [{ kind: 'response', status: 503, body: { error: 'busy' } }, 'occupied', false, false],
    [{ kind: 'timeout' }, 'unresponsive', false, false],
    [{ kind: 'error', detail: 'Local connection failed (EACCES).' }, 'probe-failed', false, false],
  ];
  for (const [probe, kind, ready, mayStart] of cases) {
    const result = classifyServiceProbe(probe, expected);
    assert.equal(result.kind, kind); assert.equal(result.ready, ready); assert.equal(result.mayStart, mayStart);
    if (!ready && !mayStart) assert.ok(result.actions.length, kind);
  }
  assert.match(classifyServiceProbe(startup({ installationIdentity: { ...identity, sha256: 'b'.repeat(64) } }), expected).actions[0], /Close local service/);
});

test('Windows folder comparison handles drive casing, separators and trailing slashes', () => {
  const response = startup({ installationRoot: 'c:/MR1 NEW/', dataDirectory: expected.dataDirectory.toUpperCase() + '\\' });
  assert.equal(classifyServiceProbe(response, expected).kind, 'ready');
});

async function httpFixture(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const calls = [];
  const transport = (options, callback) => {
    calls.push({ ...options, headers: { ...options.headers } });
    return request({ ...options, port: server.address().port }, callback);
  };
  return { calls, probe: timeoutMs => probeNativeService({ request: transport, timeoutMs: timeoutMs ?? 200 }) };
}

test('the probe makes fixed loopback GETs and recognizes the previous release without accepting it', async t => {
  const f = await httpFixture(t, (req, res) => {
    if (req.url === '/api/startup') { res.writeHead(404); res.end('{"error":"Endpoint not found."}'); }
    else { res.writeHead(200); res.end(JSON.stringify({ protocol: 'mr1-native-control-v1', installationRoot: expected.appRoot })); }
  });
  const result = await f.probe();
  assert.equal(classifyServiceProbe(result, expected).kind, 'older-service');
  assert.deepEqual(f.calls.map(call => [call.hostname, call.port, call.method, call.path]), [
    ['127.0.0.1', 5174, 'GET', '/api/startup'], ['127.0.0.1', 5174, 'GET', '/api/state'],
  ]);
});

test('non-JSON responses, redirects and oversized bodies never cause a second service startup', async t => {
  for (const type of ['html', 'redirect', 'oversized']) {
    await t.test(type, async t => {
      const f = await httpFixture(t, (_req, res) => {
        res.writeHead(type === 'redirect' ? 302 : 200, { Location: 'https://example.test/' });
        res.end(type === 'html' ? '<html>Another app</html>' : type === 'oversized' ? 'x'.repeat(70 * 1024) : '{}');
      });
      const result = classifyServiceProbe(await f.probe(), expected);
      assert.equal(result.kind, 'occupied'); assert.equal(result.mayStart, false); assert.equal(f.calls.length, 1);
    });
  }
});

test('a connected but silent HTTP service reaches a bounded timeout instead of being treated as absent', async t => {
  const f = await httpFixture(t, () => {});
  const before = Date.now(), result = classifyServiceProbe(await f.probe(50), expected);
  assert.equal(result.kind, 'unresponsive'); assert.equal(result.mayStart, false);
  assert.ok(Date.now() - before < 1000);
});

test('diagnostics and extraction to a new app folder preserve saved profiles and never export their contents', async t => {
  const f = await installationFixture(t), storage = nativeStoragePaths(f.environment);
  await mkdir(storage.dataDirectory, { recursive: true });
  const profile = join(storage.dataDirectory, 'native-calibration-profile.json');
  const contents = '{"privateMachineIdentifier":"PRIVATE-MACHINE-123","savedScale":159.9}\n';
  await writeFile(profile, contents);
  await writeFile(join(storage.dataDirectory, 'machine-journal.jsonl'), 'PRIVATE-CUSTOMER-PROGRAM');
  const before = await stat(profile);
  let starts = 0;
  const run = root => runStartup({ appRoot: root, environment: f.environment, launch: false,
    inspect: options => inspectStartup({ ...options, check: async () => checked(), identify: captureInstallationIdentity }),
    probe: async () => ({ kind: 'refused' }), startProcess: async () => { starts++; throw new Error('Diagnostics must not start a service.'); } });
  const first = await run(f.root);
  const copy = join(f.base, 'MR1 update'); await cp(f.root, copy, { recursive: true });
  const second = await run(copy);
  assert.equal(starts, 0); assert.equal(first.storage.dataDirectory, second.storage.dataDirectory);
  assert.equal(first.storage.profiles.find(item => item.name === 'native-calibration-profile.json').exists, true);
  assert.equal(await readFile(profile, 'utf8'), contents); assert.equal((await stat(profile)).mtimeMs, before.mtimeMs);
  assert.notEqual(first.report.directory, second.report.directory);
  const report = await readFile(second.report.json, 'utf8');
  assert.doesNotMatch(report, /PRIVATE-MACHINE-123|PRIVATE-CUSTOMER-PROGRAM|savedScale/);
  assert.equal(JSON.parse(report).hardwareVerified, false); assert.equal(JSON.parse(report).machineMotionPermitted, false);
});

test('failed installation and competing services never call the launcher process factory', async t => {
  const f = await installationFixture(t);
  let starts = 0;
  for (const [ready, response] of [[false, { kind: 'refused' }], [true, { kind: 'timeout' }], [true, { kind: 'response', status: 200, body: null }]]) {
    const result = await runStartup({ appRoot: f.root, environment: f.environment, launch: true,
      inspect: options => inspectStartup({ ...options, check: async () => checked(ready), identify: captureInstallationIdentity }),
      probe: async () => response, startProcess: async () => { starts++; throw new Error('Must not start.'); } });
    assert.equal(result.ready, false); assert.match(result.openUrl, /^file:/);
  }
  assert.equal(starts, 0);
});

test('a checked absent service starts once, uses unique retained logs and requires a matching startup response', async t => {
  const f = await installationFixture(t);
  let starts = 0;
  const run = async () => {
    let started = false;
    const captured = await captureInstallationIdentity({ appRoot: f.root });
    return runStartup({ appRoot: f.root, environment: f.environment, launch: true,
      inspect: options => inspectStartup({ ...options, check: async () => checked(), identify: captureInstallationIdentity }),
      probe: async () => started ? startup({ installationRoot: f.root, installationIdentity: captured, dataDirectory: nativeStoragePaths(f.environment).dataDirectory }) : { kind: 'refused' },
      startProcess: async ({ logs }) => {
        starts++; started = true; await writeFile(logs.stdout, `synthetic service ${starts}\n`, { flag: 'wx' }); await writeFile(logs.stderr, '', { flag: 'wx' });
        return { processId: 4321, state: { exited: false, error: null } };
      } });
  };
  const one = await run(), two = await run();
  assert.equal(starts, 2); assert.equal(one.ready, true); assert.equal(two.ready, true);
  assert.equal(one.openUrl, 'http://127.0.0.1:5174/start.html?native=1');
  assert.notEqual(one.lastLaunch.stdout, two.lastLaunch.stdout);
  assert.equal(await readFile(one.lastLaunch.stdout, 'utf8'), 'synthetic service 1\n');
  assert.equal(await readFile(two.lastLaunch.stdout, 'utf8'), 'synthetic service 2\n');
});

test('an already matching service is reused without spawning or changing machine data', async t => {
  const f = await installationFixture(t), captured = await captureInstallationIdentity({ appRoot: f.root });
  let starts = 0;
  const result = await runStartup({ appRoot: f.root, environment: f.environment, launch: true,
    inspect: options => inspectStartup({ ...options, check: async () => checked(), identify: captureInstallationIdentity }),
    probe: async () => startup({ installationRoot: f.root, installationIdentity: captured, dataDirectory: nativeStoragePaths(f.environment).dataDirectory }),
    startProcess: async () => { starts++; throw new Error('A matching process already exists.'); } });
  assert.equal(result.ready, true); assert.equal(starts, 0);
  assert.equal(result.lastLaunch, null);
});

test('a child startup failure produces actionable report plus bounded log tails', async t => {
  const f = await installationFixture(t);
  const result = await runStartup({ appRoot: f.root, environment: f.environment, launch: true,
    inspect: options => inspectStartup({ ...options, check: async () => checked(), identify: captureInstallationIdentity }),
    probe: async () => ({ kind: 'refused' }), startProcess: async ({ logs }) => {
      await writeFile(logs.stdout, 'x'.repeat(20 * 1024)); await writeFile(logs.stderr, 'Synthetic startup failure: missing resource');
      return { processId: 4321, state: { exited: true, exitCode: 1, error: null } };
    } });
  assert.equal(result.ready, false); assert.equal(result.service.kind, 'start-failed');
  assert.match(result.service.detail, /exited with code 1/);
  assert.equal(result.logs[1].truncated, true); assert.equal(Buffer.byteLength(result.logs[1].text), 16 * 1024);
  assert.match(await readFile(result.report.html, 'utf8'), /Synthetic startup failure: missing resource/);
});

test('an unavailable diagnostic-export folder does not hide an already running matching app', async t => {
  const f = await installationFixture(t), storage = nativeStoragePaths(f.environment);
  await mkdir(storage.root, { recursive: true });
  await writeFile(storage.diagnosticsDirectory, 'a file cannot be used as the report directory');
  const captured = await captureInstallationIdentity({ appRoot: f.root });
  const result = await runStartup({ appRoot: f.root, environment: f.environment, launch: true,
    inspect: options => inspectStartup({ ...options, check: async () => checked(), identify: captureInstallationIdentity }),
    probe: async () => startup({ installationRoot: f.root, installationIdentity: captured, dataDirectory: storage.dataDirectory }),
    startProcess: async () => { throw new Error('The matching app must be reused.'); } });
  assert.equal(result.ready, true); assert.match(result.openUrl, /^http:\/\/127\.0\.0\.1:5174/);
  assert.ok(result.report.error); assert.match(result.actions[0], /report could not be saved/);
});

test('reports escape diagnostics text and exclude linked files masquerading as startup logs', async t => {
  const f = await installationFixture(t), storage = nativeStoragePaths(f.environment);
  await mkdir(storage.logsDirectory, { recursive: true });
  const secret = join(f.base, 'private-record.txt'); await writeFile(secret, 'DO-NOT-EXPORT-ME');
  const stdout = join(storage.logsDirectory, 'native-linked.stdout.log'), stderr = join(storage.logsDirectory, 'native-linked.stderr.log');
  if (!await linkFixture(t, secret, stdout)) return;
  await writeFile(stderr, '<script>alert("log")</script>');
  await writeFile(join(storage.logsDirectory, 'last-launch.json'), JSON.stringify({ schema: 'mr1-launch-log-v1', stdout, stderr, extra: 'PRIVATE-EXTRA-FIELD' }));
  const result = await runStartup({ appRoot: f.root, environment: f.environment,
    inspect: options => inspectStartup({ ...options, check: async () => checked(), identify: captureInstallationIdentity }), probe: async () => ({ kind: 'refused' }) });
  const json = await readFile(result.report.json, 'utf8'), html = await readFile(result.report.html, 'utf8');
  assert.doesNotMatch(json, /DO-NOT-EXPORT-ME|PRIVATE-EXTRA-FIELD/);
  assert.match(html, /&lt;script&gt;alert\(&quot;log&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(renderDiagnosticHtml({ ...result, summary: '<img src=x onerror=alert(1)>' }), /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('diagnostics help and unknown-option paths do not create files or start the service', async t => {
  const root = await folder(t), environment = { ...process.env, LOCALAPPDATA: root };
  const help = spawnSync(process.execPath, [join(app, 'tools/startup-diagnostics.mjs'), '--help'], { encoding: 'utf8', env: environment });
  assert.equal(help.status, 0); assert.match(help.stdout, /without starting a service/);
  const invalid = spawnSync(process.execPath, [join(app, 'tools/startup-diagnostics.mjs'), '--flash'], { encoding: 'utf8', env: environment });
  assert.equal(invalid.status, 2); assert.match(invalid.stderr, /Unknown option/);
  assert.deepEqual(await readdir(root), []);
});
