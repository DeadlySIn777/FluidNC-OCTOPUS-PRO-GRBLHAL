import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOutsideDirectory } from './path-containment.mjs';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CODE = new Set(['.js', '.mjs', '.cjs', '.json', '.css', '.html', '.webmanifest']);
const STARTUP_TOOLS = ['installation-identity.mjs', 'startup-diagnostics.mjs', 'check-installation.mjs', 'path-containment.mjs'];
const LAUNCHERS = ['START-MR1-NATIVE.cmd', 'START-MR1-NATIVE.ps1', 'DIAGNOSE-MR1.cmd'];

async function localFile(root, path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`Missing or nonregular installation file: ${path}`);
  if (isOutsideDirectory(root, await realpath(path))) throw new Error(`Installation file resolves outside its folder: ${path}`);
  return info;
}

/** Read entry points without running their scripts or loading any remote asset. */
export async function builtUiFiles(webRoot) {
  const root = await realpath(webRoot);
  const paths = new Set();
  for (const name of ['start.html', 'index.html']) {
    const path = join(root, name);
    await localFile(root, path);
    paths.add(path);
    const html = await readFile(path, 'utf8');
    let modules = 0;
    for (const tag of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
      const attributes = Object.fromEntries([...tag[0].matchAll(/([\w-]+)\s*=\s*(["'])(.*?)\2/g)].map(match => [match[1].toLowerCase(), match[3]]));
      const script = tag[1].toLowerCase() === 'script';
      if (script && attributes.type?.toLowerCase() === 'module') {
        if (!attributes.src) throw new Error(`${name} is missing its built application module file. Run npm run build.`);
        modules++;
      }
      const asset = script ? attributes.src : /^(stylesheet|modulepreload)$/i.test(attributes.rel ?? '') ? attributes.href : null;
      if (!asset) continue;
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(asset)) throw new Error(`${name} references a nonlocal asset: ${asset}`);
      const path = resolve(root, `.${decodeURIComponent(new URL(asset, `http://mr1.local/${name}`).pathname)}`);
      if (isOutsideDirectory(root, path)) throw new Error(`${name} references a file outside dist.`);
      await localFile(root, path);
      paths.add(path);
    }
    if (modules === 0) throw new Error(`${name} is missing its built application module. Run npm run build.`);
  }
  return [...paths];
}

/**
 * Capture once when the native service is created. Comparing a later capture
 * detects an older process even when an update reused the same folder. This is
 * installation identity only; it does not identify or authorize a controller.
 */
export async function captureInstallationIdentity({ appRoot = APP_ROOT } = {}) {
  const root = await realpath(resolve(appRoot));
  const paths = new Map();
  async function add(path, name = relative(root, path).replaceAll('\\', '/')) {
    await localFile(root, path);
    paths.set(name, path);
  }
  async function collect(directory) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Missing or nonregular installation directory: ${directory}`);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Installation identity does not follow symbolic links: ${path}`);
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile() && CODE.has(extname(entry.name))) await add(path);
    }
  }
  for (const name of ['package.json', 'package-lock.json', 'service/native-server.mjs']) await add(join(root, name));
  for (const name of ['src', 'service', 'dist']) await collect(join(root, name));
  for (const path of await builtUiFiles(join(root, 'dist'))) await add(path);
  for (const name of STARTUP_TOOLS) await add(join(root, 'tools', name));
  let launcherRoot = root;
  try { await lstat(join(root, 'START-MR1-NATIVE.ps1')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; launcherRoot = join(root, 'portable'); }
  for (const name of LAUNCHERS) await add(join(launcherRoot, name), `launcher/${name}`);
  const hash = createHash('sha256');
  for (const [name, path] of [...paths].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const bytes = await readFile(path);
    hash.update(name).update('\0').update(String(bytes.length)).update('\0').update(createHash('sha256').update(bytes).digest()).update('\0');
  }
  return Object.freeze({ schema: 'mr1-installation-identity-v1', sha256: hash.digest('hex'), files: paths.size });
}
