import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyNativeFirmware } from '../service/native-firmware.mjs';
import { OCTOPUS_FIRMWARE_CANDIDATE as candidate } from '../src/wiring-installation.js';
import { isOutsideDirectory } from './path-containment.mjs';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const START_URL = 'http://127.0.0.1:5174/start.html?native=1';
const REEXTRACT = 'Extract the complete Windows MR1 Native package into a new folder, then reopen START-MR1-NATIVE.cmd.';
const FIRMWARE_RECOVERY = [
  'From the repository root, replace the example folder with your existing MR1 package (see docs/LOCAL-ASSETS.md):',
  'node tools/import-local-assets.mjs --from "D:\\Your existing MR1 package" --only firmware',
  'node tools/import-local-assets.mjs --verify --only firmware',
  'cd mr1-control',
  'npm run build',
  'Reopen START-MR1-SOURCE.cmd.',
];

export function assertWindowsPackageRuntime({ platform = process.platform, nodeVersion = process.versions.node } = {}) {
  if (platform !== 'win32') {
    throw new Error('Build the Windows native package on Windows with Node.js 24. Copying a Linux or macOS executable as node.exe does not produce a Windows package.');
  }
  if (Number(nodeVersion.replace(/^v/, '').split('.')[0]) !== 24) {
    throw new Error('Build the Windows native package with Node.js 24.');
  }
}

async function requireFile(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size === 0) throw new Error(`Missing or empty file: ${path}`);
}

// Check the built entry points and the local scripts/styles they load. This is
// read-only: no server, browser, serial enumeration, port construction or motion.
async function checkBuiltUi(webRoot) {
  for (const entry of ['start.html', 'index.html']) {
    const page = join(webRoot, entry);
    await requireFile(page);
    const html = await readFile(page, 'utf8');
    let modules = 0;
    for (const tag of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
      const attributes = Object.fromEntries([...tag[0].matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/g)].map(match => [match[1].toLowerCase(), match[3]]));
      const script = tag[1].toLowerCase() === 'script';
      const module = script && attributes.type?.toLowerCase() === 'module';
      if (module) {
        if (!attributes.src) throw new Error(`${entry} is missing its built application module file. Run npm run build.`);
        modules++;
      }
      const asset = script ? attributes.src : /^(stylesheet|modulepreload)$/i.test(attributes.rel ?? '') ? attributes.href : null;
      if (!asset) continue;
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(asset)) throw new Error(`${entry} references a nonlocal asset: ${asset}`);
      const assetPath = resolve(webRoot, `.${new URL(asset, `http://mr1.local/${entry}`).pathname}`);
      if (isOutsideDirectory(webRoot, assetPath)) throw new Error(`${entry} references a file outside dist.`);
      await requireFile(assetPath);
    }
    if (modules === 0) throw new Error(`${entry} is missing its built application module. Run npm run build.`);
  }
}

/** Installation evidence only. Never grants commissioning or motion permission. */
export async function checkInstallation({ appRoot = APP_ROOT, nodeVersion = process.versions.node, platform = process.platform, mode = 'source' } = {}) {
  if (!['source', 'package'].includes(mode)) throw new Error('Installation mode must be source or package.');
  const root = resolve(appRoot);
  const checks = [];
  const add = (id, label, ok, detail, actions = []) => checks.push({ id, label, ok, detail, actions });
  const node24 = Number(nodeVersion.replace(/^v/, '').split('.')[0]) === 24;
  add('node', 'Node.js 24', node24, `Detected Node.js ${nodeVersion}.`, node24 ? [] : [mode === 'package' ? REEXTRACT : 'Install or select Node.js 24, open a new terminal, and check node --version before reopening START-MR1-SOURCE.cmd.']);
  if (mode === 'package') {
    add('platform', 'Windows package runtime', platform === 'win32', `Detected ${platform}.`, platform === 'win32' ? [] : ['Run this Windows package on Windows. Source checks can run on other platforms, but they do not build a Windows package.']);
  }
  try {
    await requireFile(join(root, 'service/native-server.mjs'));
    await requireFile(join(root, 'package.json'));
    if (mode === 'package') await requireFile(join(root, 'runtime/node.exe'));
    add('application', 'Application files', true, 'Native service and application files are present.');
  } catch (error) {
    add('application', 'Application files', false, error.message, [mode === 'package' ? REEXTRACT : 'Restore the complete repository checkout, then run this check from mr1-control.']);
  }
  try {
    const require = createRequire(join(root, 'package.json'));
    const modulePath = await realpath(require.resolve('serialport'));
    const dependencyRoot = await realpath(join(root, 'node_modules'));
    if (isOutsideDirectory(dependencyRoot, modulePath)) throw new Error('serialport resolves outside this installation.');
    const { SerialPort } = require(modulePath);
    if (typeof SerialPort !== 'function' || typeof SerialPort.list !== 'function') throw new Error('serialport does not expose the expected native API.');
    add('dependencies', 'Native dependencies', true, 'serialport and its native binding load. No ports were listed or opened.');
  } catch (error) {
    add('dependencies', 'Native dependencies', false, error.message, [mode === 'package' ? REEXTRACT : 'In mr1-control, using Node.js 24, run: npm ci']);
  }
  try {
    await checkBuiltUi(join(root, 'dist'));
    add('build', 'Built Wire / Setup / Cut screen', true, 'dist/start.html, the full console, and their referenced scripts/styles are present.');
  } catch (error) {
    add('build', 'Built Wire / Setup / Cut screen', false, error.message, [mode === 'package' ? REEXTRACT : 'In mr1-control, run: npm run build']);
  }
  try {
    const firmware = await verifyNativeFirmware(join(root, 'dist'));
    add('firmware', 'Exact required firmware', true, `${firmware.bytes} bytes; SHA-256 ${firmware.sha256}. File verified only; board flash is not verified.`);
  } catch (error) {
    let sourceReady = false;
    if (mode === 'source') {
      try { await verifyNativeFirmware(join(root, 'public')); sourceReady = true; } catch {}
    }
    const actions = sourceReady ? ['The exact source firmware is present. In mr1-control, run: npm run build', 'Reopen START-MR1-SOURCE.cmd.']
      : mode === 'package' ? [REEXTRACT, 'If rebuilding from source:', ...FIRMWARE_RECOVERY] : [...FIRMWARE_RECOVERY];
    add('firmware', 'Exact required firmware', false,
      `${error.message} Required: ${candidate.filename}, ${candidate.bytes} bytes, SHA-256 ${candidate.sha256}. Do not replace the manifest or flash a different image to clear this check.`, actions);
  }
  const ready = checks.every(check => check.ok);
  return {
    schema: 'mr1-installation-check-v1', scope: 'installation-only', hardwareVerified: false, machineMotionPermitted: false,
    appRoot: root, mode, platform, nodeVersion, ready, checks,
    nextAction: ready ? `Open the launcher to start ${START_URL}` : checks.find(check => !check.ok).actions[0],
    url: START_URL,
  };
}

export function formatInstallationReport(result) {
  const lines = ['MR1 installation check', ''];
  for (const check of result.checks) {
    lines.push(`${check.ok ? 'OK' : 'NEEDS ACTION'}: ${check.label}`, `  ${check.detail}`);
    for (const action of check.actions) lines.push(`  ${action}`);
    lines.push('');
  }
  lines.push(result.ready ? `Ready to start the local app: ${result.url}` : 'Startup is blocked. Complete the actions above, then reopen the launcher.');
  lines.push('This checks installation files only. It does not connect, flash, tune, unlock, or approve machine motion.');
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: node tools/check-installation.mjs [--json] [--package]\nRead-only installation check. Exit 0: installation ready. Exit 1: setup required. No controller connection.');
  } else if (args.some(arg => !['--json', '--package'].includes(arg))) {
    console.error('Unknown option. Use --help for the read-only installation check.');
    process.exitCode = 2;
  } else {
    const result = await checkInstallation({ mode: args.includes('--package') ? 'package' : 'source' });
    console.log(args.includes('--json') ? JSON.stringify(result, null, 2) : formatInstallationReport(result));
    process.exitCode = result.ready ? 0 : 1;
  }
}
