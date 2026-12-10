import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertWindowsPackageRuntime, checkInstallation, formatInstallationReport, START_URL } from '../tools/check-installation.mjs';
import { OCTOPUS_FIRMWARE_CANDIDATE as candidate } from '../src/wiring-installation.js';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const firmwareDirectory = 'firmware/octopus-pro-v1.1-f429-mr1';
const manifest = JSON.parse(await readFile(join(app, 'public', firmwareDirectory, 'firmware-manifest.json'), 'utf8'));
const actualFirmware = join(app, 'public', firmwareDirectory, candidate.filename);
const hasActualFirmware = existsSync(actualFirmware);
const CHECK_OPTIONS = { nodeVersion: '24.0.0', platform: 'win32' };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mr1 installation tests '));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ['service', 'node_modules/serialport', 'dist/assets']) await mkdir(join(root, directory), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(root, 'service/native-server.mjs'), '// fixture: never executed\n');
  await writeFile(join(root, 'node_modules/serialport/package.json'), '{"name":"serialport","main":"index.cjs"}');
  await writeFile(join(root, 'node_modules/serialport/index.cjs'), `
    const calls = { lists: 0, opens: 0 };
    class SerialPort {
      constructor() { calls.opens++; throw new Error('A startup check must never open a port.'); }
      static list() { calls.lists++; throw new Error('A startup check must never enumerate ports.'); }
    }
    module.exports = { SerialPort, calls };
  `);
  for (const name of ['start.html', 'index.html']) {
    await writeFile(join(root, 'dist', name), '<!doctype html><script type="module" crossorigin src="/assets/app.js"></script><link rel="stylesheet" href="/assets/app.css">');
  }
  await writeFile(join(root, 'dist/assets/app.js'), '// built app fixture\n');
  await writeFile(join(root, 'dist/assets/app.css'), 'body { color: black; }\n');
  return { root, check: (options = {}) => checkInstallation({ appRoot: root, ...CHECK_OPTIONS, ...options }) };
}

async function putFirmware(root, { target = 'dist', bytes, data = manifest } = {}) {
  const directory = join(root, target, firmwareDirectory);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'firmware-manifest.json'), JSON.stringify(data));
  if (bytes) await writeFile(join(directory, candidate.filename), bytes);
}

const byId = (result, id) => result.checks.find(check => check.id === id);

test('missing firmware blocks an otherwise present installation, with exact recovery commands and no serial calls', async t => {
  const f = await fixture(t);
  const before = (await readdir(f.root, { recursive: true })).sort();
  const result = await f.check();
  assert.equal(result.ready, false);
  assert.equal(result.scope, 'installation-only');
  assert.equal(result.hardwareVerified, false);
  assert.equal(result.machineMotionPermitted, false);
  assert.equal(result.url, START_URL);
  assert.deepEqual(result.checks.filter(check => !check.ok).map(check => check.id), ['firmware']);
  assert.match(byId(result, 'firmware').detail, new RegExp(candidate.sha256));
  assert.match(byId(result, 'firmware').detail, new RegExp(String(candidate.bytes)));
  const text = formatInstallationReport(result);
  assert.ok(text.includes('node tools/import-local-assets.mjs --from "D:\\Your existing MR1 package" --only firmware'));
  assert.ok(text.includes('node tools/import-local-assets.mjs --verify --only firmware'));
  assert.match(text, /Startup is blocked/);
  assert.deepEqual((await readdir(f.root, { recursive: true })).sort(), before);
  const require = createRequire(join(f.root, 'package.json'));
  assert.deepEqual(require('serialport').calls, { lists: 0, opens: 0 });
});

test('wrong Node version and absent dependencies report separate specific actions', async t => {
  const f = await fixture(t);
  await rm(join(f.root, 'node_modules'), { recursive: true });
  const result = await f.check({ nodeVersion: '22.19.0' });
  assert.equal(byId(result, 'node').ok, false);
  assert.match(byId(result, 'node').actions[0], /Node.js 24/);
  assert.equal(byId(result, 'dependencies').ok, false);
  assert.match(byId(result, 'dependencies').actions[0], /npm ci/);
  assert.equal(result.nextAction, byId(result, 'node').actions[0]);
  assert.equal(result.ready, false);
});

test('broken native binding load is actionable without creating a port', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'node_modules/serialport/index.cjs'), "throw new Error('Native binding is built for another platform');");
  const result = await f.check();
  assert.equal(byId(result, 'dependencies').ok, false);
  assert.match(byId(result, 'dependencies').detail, /another platform/);
  assert.match(byId(result, 'dependencies').actions[0], /npm ci/);
});

test('an ancestor dependency installation cannot satisfy this installation', async t => {
  const f = await fixture(t);
  const child = join(f.root, 'child');
  await mkdir(child);
  await writeFile(join(child, 'package.json'), '{"type":"module"}');
  const result = await f.check({ appRoot: child });
  assert.equal(byId(result, 'dependencies').ok, false);
  assert.equal(result.ready, false);
});

test('missing start screen and missing built assets block startup with a build command', async t => {
  const f = await fixture(t);
  await rm(join(f.root, 'dist/start.html'));
  let result = await f.check();
  assert.equal(byId(result, 'build').ok, false);
  assert.match(byId(result, 'build').detail, /start.html/);
  assert.match(byId(result, 'build').actions[0], /npm run build/);
  await cp(join(f.root, 'dist/index.html'), join(f.root, 'dist/start.html'));
  await rm(join(f.root, 'dist/assets/app.js'));
  result = await f.check();
  assert.equal(byId(result, 'build').ok, false);
  assert.match(byId(result, 'build').detail, /app.js/);
});

test('a placeholder page or external application script is not a built local screen', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'dist/start.html'), '<!doctype html><h1>Placeholder</h1>');
  assert.equal(byId(await f.check(), 'build').ok, false);
  await writeFile(join(f.root, 'dist/start.html'), '<script type="module" src="https://example.test/app.js"></script>');
  const result = await f.check();
  assert.equal(byId(result, 'build').ok, false);
  assert.match(byId(result, 'build').detail, /nonlocal asset/);
});

test('same-size manufactured bytes and a self-consistent edited manifest never make installation ready', async t => {
  const f = await fixture(t);
  const fake = Buffer.alloc(candidate.bytes, 0x5a);
  await putFirmware(f.root, { bytes: fake });
  let result = await f.check();
  assert.equal(result.ready, false);
  assert.equal(byId(result, 'firmware').ok, false);
  assert.match(byId(result, 'firmware').detail, /SHA-256/);
  const modified = structuredClone(manifest);
  modified.artifact.sha256 = createHash('sha256').update(fake).digest('hex').toUpperCase();
  await putFirmware(f.root, { bytes: fake, data: modified });
  result = await f.check();
  assert.equal(result.ready, false);
  assert.match(byId(result, 'firmware').detail, /pinned MR1 production candidate/);
});

test('a valid manifest without the required binary remains blocked', async t => {
  const f = await fixture(t);
  await putFirmware(f.root);
  const result = await f.check();
  assert.equal(byId(result, 'firmware').ok, false);
  assert.match(byId(result, 'firmware').detail, /firmware.bin/);
  assert.equal(result.ready, false);
});

test('a corrupt source image still requires the exact local import, not just another build', async t => {
  const f = await fixture(t);
  await putFirmware(f.root, { target: 'public', bytes: Buffer.alloc(candidate.bytes, 0x5a) });
  const result = await f.check();
  assert.equal(result.ready, false);
  assert.ok(byId(result, 'firmware').actions.some(action => action.includes('--from')));
});

test('portable checks require Windows, bundled runtime, and complete dependencies without suggesting npm install', async t => {
  const f = await fixture(t);
  await rm(join(f.root, 'node_modules'), { recursive: true });
  const result = await f.check({ mode: 'package', platform: 'linux' });
  assert.equal(byId(result, 'platform').ok, false);
  assert.equal(byId(result, 'application').ok, false);
  assert.equal(byId(result, 'dependencies').ok, false);
  assert.match(byId(result, 'dependencies').actions[0], /Extract the complete Windows/);
  assert.doesNotMatch(byId(result, 'dependencies').actions.join('\n'), /npm ci|npm install/);
  assert.equal(result.ready, false);
});

test('Windows package runtime guard rejects other platforms and wrong Node majors', () => {
  assert.throws(() => assertWindowsPackageRuntime({ platform: 'linux', nodeVersion: '24.0.0' }), /on Windows/);
  assert.throws(() => assertWindowsPackageRuntime({ platform: 'darwin', nodeVersion: '24.0.0' }), /on Windows/);
  assert.throws(() => assertWindowsPackageRuntime({ platform: 'win32', nodeVersion: '22.0.0' }), /Node.js 24/);
  assert.doesNotThrow(() => assertWindowsPackageRuntime({ platform: 'win32', nodeVersion: '24.0.0' }));
});

test('non-Windows packaging fails before creating an output directory', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const destination = join(f.root, 'output');
  const run = spawnSync(process.execPath, [join(app, 'tools/package-native.mjs'), destination], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Build the Windows native package on Windows/);
  assert.equal(existsSync(destination), false);
});

test('CLI help and unknown arguments return useful exit codes without starting anything', () => {
  const help = spawnSync(process.execPath, [join(app, 'tools/check-installation.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Read-only installation check/);
  const invalid = spawnSync(process.execPath, [join(app, 'tools/check-installation.mjs'), '--install'], { encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /Unknown option/);
});

test('the actual pinned image can make files ready without granting hardware authority', { skip: !hasActualFirmware && 'Exact local firmware image has not been imported; no manufactured success fixture.' }, async t => {
  const f = await fixture(t);
  await putFirmware(f.root, { bytes: await readFile(actualFirmware) });
  const result = await f.check();
  assert.equal(result.ready, true);
  assert.equal(result.hardwareVerified, false);
  assert.equal(result.machineMotionPermitted, false);
  assert.match(byId(result, 'firmware').detail, /board flash is not verified/);
});

test('valid source firmware with missing dist requires only a rebuild', { skip: !hasActualFirmware && 'Exact local firmware image has not been imported.' }, async t => {
  const f = await fixture(t);
  await putFirmware(f.root, { target: 'public', bytes: await readFile(actualFirmware) });
  const result = await f.check();
  assert.equal(result.ready, false);
  assert.match(byId(result, 'firmware').actions[0], /exact source firmware is present/);
  assert.match(byId(result, 'firmware').actions[0], /npm run build/);
  assert.ok(!byId(result, 'firmware').actions.some(action => action.includes('--from')));
});
