import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkInstallation, formatInstallationReport } from './check-installation.mjs';
import { isOutsideDirectory } from './path-containment.mjs';
import { verifyNativeFirmware } from '../service/native-firmware.mjs';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON = process.env.MR1_PYTHON ?? 'python3';
// Official release pins, retrieved from https://nodejs.org/dist/v24.22.3/SHASUMS256.txt.
// A runtime update is an explicit source change, not a mutable "latest" download.
export const NODE_WINDOWS_RELEASE = Object.freeze({
  version: '24.22.3', baseUrl: 'https://nodejs.org/dist/v24.22.3/',
  executableUrl: 'https://nodejs.org/dist/v24.22.3/win-x64/node.exe',
  archive: 'node-v24.22.3-win-x64.zip',
  archiveSha256: 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
  executableSha256: '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6',
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const archivePath = (root, entry) => join(root, 'npm', `${sha256(entry.resolved)}.tgz`);

export function verifyRuntimeChecksum(shasums, filename, bytes, expected) {
  const lines = String(shasums).split(/\r?\n/).map(line => line.match(/^([a-f0-9]{64})\s+\*?(.+)$/)).filter(Boolean);
  const matches = lines.filter(line => line[2] === filename);
  if (matches.length !== 1 || matches[0][1] !== expected || sha256(bytes) !== expected) {
    throw new Error(`Official Node.js checksum or pinned bytes mismatch: ${filename}`);
  }
  return expected;
}

// Format/architecture inspection is not a Windows execution test.
export function inspectWindowsPE(bytes, { dll = false } = {}) {
  const fail = () => { throw new Error('Expected a complete Windows x64 PE32+ executable with the correct DLL flag.'); };
  if (!Buffer.isBuffer(bytes) || bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') fail();
  const pe = bytes.readUInt32LE(0x3c);
  if (pe < 64 || pe + 24 > bytes.length || bytes.toString('binary', pe, pe + 4) !== 'PE\0\0') fail();
  const sections = bytes.readUInt16LE(pe + 6), optionalSize = bytes.readUInt16LE(pe + 20);
  const flags = bytes.readUInt16LE(pe + 22), optional = pe + 24, table = optional + optionalSize;
  if (bytes.readUInt16LE(pe + 4) !== 0x8664 || sections < 1 || sections > 96 || optionalSize < 128
    || table + sections * 40 > bytes.length || bytes.readUInt16LE(optional) !== 0x20b
    || !(flags & 2) || Boolean(flags & 0x2000) !== dll) fail();
  const sectionHeaders = [];
  for (let i = 0; i < sections; i++) {
    const at = table + i * 40;
    const entry = { virtual: bytes.readUInt32LE(at + 12), size: bytes.readUInt32LE(at + 16), raw: bytes.readUInt32LE(at + 20) };
    if (entry.raw + entry.size > bytes.length) fail();
    sectionHeaders.push(entry);
  }
  const offset = rva => {
    const section = sectionHeaders.find(item => rva >= item.virtual && rva - item.virtual < item.size);
    if (!section) fail();
    return section.raw + rva - section.virtual;
  };
  const importName = rva => {
    const start = offset(rva), end = bytes.indexOf(0, start);
    if (end < start || end - start > 256) fail();
    const name = bytes.toString('ascii', start, end);
    if (!/^[a-z0-9_.-]+\.(?:dll|exe)$/i.test(name)) fail();
    return name;
  };
  const imports = [];
  const importRva = bytes.readUInt32LE(optional + 120);
  if (importRva) {
    let at = offset(importRva), done = false;
    for (let i = 0; i < 128 && at + 20 <= bytes.length; i++, at += 20) {
      if (bytes.subarray(at, at + 20).every(value => value === 0)) { done = true; break; }
      imports.push(importName(bytes.readUInt32LE(at + 12)));
    }
    if (!done) fail();
  }
  const delayImports = [];
  if (bytes.readUInt32LE(optional + 108) > 13) {
    if (optionalSize < 224) fail();
    const delayRva = bytes.readUInt32LE(optional + 216);
    if (delayRva) {
      let at = offset(delayRva), done = false;
      for (let i = 0; i < 128 && at + 32 <= bytes.length; i++, at += 32) {
        if (bytes.subarray(at, at + 32).every(value => value === 0)) { done = true; break; }
        if (bytes.readUInt32LE(at) !== 1) fail(); // PE32+ delay descriptors use RVAs.
        delayImports.push(importName(bytes.readUInt32LE(at + 4)));
      }
      if (!done) fail();
    }
  }
  return { format: 'PE32+', machine: '0x8664', architecture: 'x64', dll,
    imports: [...new Set(imports)].sort(), delayImports: [...new Set(delayImports)].sort() };
}

export function lockedSerialDependencies(lock) {
  if (![2, 3].includes(lock?.lockfileVersion) || !lock.packages) throw new Error('A v2/v3 npm package lock is required.');
  const selected = new Map();
  function visit(name, from = '') {
    if (!packageName.test(name)) throw new Error(`Invalid dependency name: ${name}`);
    const parts = from ? from.split('/') : [];
    let path;
    for (let i = parts.length; i >= 0; i--) {
      if (i && parts[i - 1] === 'node_modules') continue;
      const candidate = [...parts.slice(0, i), 'node_modules', name].join('/');
      if (lock.packages[candidate]) { path = candidate; break; }
    }
    if (!path) throw new Error(`Missing locked dependency ${name} from ${from || 'application'}.`);
    if (selected.has(path)) return;
    const entry = lock.packages[path];
    const url = new URL(entry.resolved);
    if (url.protocol !== 'https:' || url.hostname !== 'registry.npmjs.org' || url.port || url.username || url.password || url.search || url.hash
      || decodeURIComponent(url.pathname) !== `/${name}/-/${name.split('/').at(-1)}-${entry.version}.tgz`
      || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity ?? '') || entry.link) {
      throw new Error(`Dependency must be pinned to its official npm tarball and SHA-512: ${path}`);
    }
    const value = { ...entry, path, name };
    selected.set(path, value);
    if (Object.keys(entry.optionalDependencies ?? {}).length) throw new Error(`Review optional runtime dependency packaging before including ${path}.`);
    for (const child of Object.keys(entry.dependencies ?? {})) visit(child, path);
  }
  visit('serialport');
  return [...selected.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export function verifyNpmIntegrity(bytes, entry) {
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (actual !== entry.integrity) throw new Error(`npm tarball integrity mismatch: ${entry.name}@${entry.version}`);
  return actual;
}

async function download(url, destination, maximum) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(90_000) });
  if (!response.ok || Number(response.headers.get('content-length')) > maximum) throw new Error(`Download failed or is oversized: ${url} (${response.status})`);
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximum) throw new Error(`Download is oversized: ${url}`);
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  await writeFile(destination, bytes, { flag: 'wx' });
  return bytes;
}

const ZIP_RUNTIME = `import sys, zipfile, pathlib, stat
archive, output, prefix = sys.argv[1:]
target = pathlib.Path(output)
target.mkdir(parents=True, exist_ok=False)
with zipfile.ZipFile(archive) as bundle:
    for name in ('node.exe', 'LICENSE', 'README.md'):
        full = prefix + '/' + name
        entries = [item for item in bundle.infolist() if item.filename == full]
        if len(entries) != 1: raise ValueError('Missing or duplicate runtime file: ' + name)
        entry = entries[0]
        if entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16) or not 0 < entry.file_size <= 256 * 1024 * 1024:
            raise ValueError('Invalid runtime ZIP member: ' + name)
        with (target / name).open('xb') as out: out.write(bundle.read(entry))
`;

const TAR_NPM = `import sys, tarfile, pathlib
archive, output = sys.argv[1:]
target = pathlib.Path(output)
with tarfile.open(archive, 'r:gz') as bundle:
    members = bundle.getmembers()
    if len(members) > 20000 or sum(item.size for item in members) > 128 * 1024 * 1024:
        raise ValueError('Oversized npm archive')
    for item in members:
        parts = pathlib.PurePosixPath(item.name).parts
        if not parts or parts[0] != 'package' or '..' in parts or '\\\\' in item.name or ':' in item.name:
            raise ValueError('Unsafe npm archive path: ' + item.name)
        if not (item.isfile() or item.isdir()) or 'node_modules' in parts[1:]:
            raise ValueError('Unsupported npm archive member: ' + item.name)
    target.mkdir(parents=True, exist_ok=False)
    for item in members:
        parts = pathlib.PurePosixPath(item.name).parts[1:]
        path = target.joinpath(*parts)
        if item.isdir(): path.mkdir(parents=True, exist_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(item) as source, path.open('xb') as out: out.write(source.read())
`;

export function extractNpmTarball(archive, destination) {
  execFileSync(PYTHON, ['-c', TAR_NPM, archive, destination], { stdio: ['ignore', 'pipe', 'pipe'] });
}

async function readInputs(directory, entries) {
  const release = NODE_WINDOWS_RELEASE;
  const shasums = await readFile(join(directory, 'SHASUMS256.txt'), 'utf8');
  verifyRuntimeChecksum(shasums, release.archive, await readFile(join(directory, release.archive)), release.archiveSha256);
  for (const entry of entries) verifyNpmIntegrity(await readFile(archivePath(directory, entry)), entry);
  return shasums;
}

async function extractRuntime(directory, destination, shasums) {
  const release = NODE_WINDOWS_RELEASE;
  execFileSync(PYTHON, ['-c', ZIP_RUNTIME, join(directory, release.archive), destination, `node-v${release.version}-win-x64`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const executable = await readFile(join(destination, 'node.exe'));
  verifyRuntimeChecksum(shasums, 'win-x64/node.exe', executable, release.executableSha256);
  const pe = inspectWindowsPE(executable);
  await writeFile(join(destination, 'SHASUMS256.txt'), shasums, { flag: 'wx' });
  return pe;
}

async function inspectSerialBinding(root, entries) {
  const entry = entries.find(item => item.name === '@serialport/bindings-cpp');
  if (!entry) throw new Error('The locked runtime must include @serialport/bindings-cpp.');
  const path = `${entry.path}/prebuilds/win32-x64/@serialport+bindings-cpp.node`;
  const bytes = await readFile(join(root, path));
  const pe = inspectWindowsPE(bytes, { dll: true });
  if (!bytes.includes(Buffer.from('napi_register_module_v1\0'))) throw new Error('The official Windows serial binding has no Node-API module entrypoint.');
  return { path, bytes: bytes.length, sha256: sha256(bytes), nodeApiEntrypoint: 'napi_register_module_v1', ...pe };
}

/** Downloads verified inputs only. It cannot create a ready application package. */
export async function prepareWindowsInputs({ directory, appRoot = APP } = {}) {
  const root = resolve(directory);
  if (!isOutsideDirectory(appRoot, root)) throw new Error('Keep download inputs outside the source app.');
  const entries = lockedSerialDependencies(JSON.parse(await readFile(join(appRoot, 'package-lock.json'), 'utf8')));
  await mkdir(root); // Refuse an existing input cache rather than overwriting it.
  await mkdir(join(root, 'npm'));
  const release = NODE_WINDOWS_RELEASE;
  const sums = await download(`${release.baseUrl}SHASUMS256.txt`, join(root, 'SHASUMS256.txt'), 128 * 1024);
  const archive = await download(`${release.baseUrl}${release.archive}`, join(root, release.archive), 128 * 1024 * 1024);
  verifyRuntimeChecksum(sums.toString('utf8'), release.archive, archive, release.archiveSha256);
  const unique = [...new Map(entries.map(entry => [entry.resolved, entry])).values()];
  for (let i = 0; i < unique.length; i += 4) {
    await Promise.all(unique.slice(i, i + 4).map(async entry => {
      const bytes = await download(entry.resolved, archivePath(root, entry), 32 * 1024 * 1024);
      verifyNpmIntegrity(bytes, entry);
    }));
  }
  const shasums = await readInputs(root, entries);
  const nodePE = await extractRuntime(root, join(root, 'runtime-review'), shasums);
  const binding = entries.find(entry => entry.name === '@serialport/bindings-cpp');
  extractNpmTarball(archivePath(root, binding), join(root, 'binding-review', binding.path));
  const serialPE = await inspectSerialBinding(join(root, 'binding-review'), entries);
  const result = { kind: 'mr1-windows-cross-inputs-v1', purpose: 'Verified download inputs only; not an application package.',
    directory: root, runtime: { ...release, ...nodePE }, serialBinding: serialPE,
    dependencies: entries.map(({ path, name, version, resolved, integrity, license }) => ({ path, name, version, resolved, integrity, license })),
    windowsExecutionTested: false, hardwareVerified: false };
  await writeFile(join(root, 'INPUTS-PROVENANCE.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}

async function inventory(root) {
  const artifacts = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Package must not contain symlinks: ${path}`);
      if (entry.isDirectory()) await visit(path);
      else {
        const bytes = await readFile(path);
        artifacts.push({ path: relative(root, path).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha256(bytes) });
      }
    }
  }
  await visit(root);
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

/** Bind the private corresponding-source archive to the accepted release record. */
export async function packageFirmwareSource({ firmwareBuild, appRoot = APP, destination, firmwareManifest, firmwareArtifact } = {}) {
  const provenance = firmwareManifest?.provenance;
  if (!firmwareBuild || !/^grblHAL-STM32F4\/mr1\/releases\/[a-zA-Z0-9._-]+\.json$/.test(provenance?.manifestPath ?? '')) {
    throw new Error('A source-backed firmware manifest and --firmware-build candidate directory are required for private cross-packaging.');
  }
  const build = resolve(firmwareBuild), repository = resolve(appRoot, '..');
  async function boundFile(path, expected) {
    const bytes = await readFile(path);
    if (!/^[a-f0-9]{64}$/.test(expected ?? '') || sha256(bytes) !== expected) throw new Error(`Firmware source/provenance hash mismatch: ${path}`);
    return bytes;
  }
  const releasePath = join(repository, provenance.manifestPath);
  const release = JSON.parse(await boundFile(releasePath, provenance.manifestSha256));
  const result = JSON.parse(await boundFile(join(build, 'build-result.json'), provenance.buildResultSha256));
  if (release.candidateId !== firmwareArtifact.candidateId || release.binary?.sha256 !== firmwareArtifact.sha256.toLowerCase()
    || result.binary?.sha256 !== firmwareArtifact.sha256.toLowerCase() || result.binary.bytes !== firmwareArtifact.bytes
    || result.source?.commit !== provenance.sourceCommit || result.source?.firmwareTree !== provenance.sourceTree
    || result.source?.snapshotSha256 !== provenance.sourceSnapshotSha256 || result.builder?.sha256 !== provenance.builderSha256) {
    throw new Error('Firmware build/source does not correspond to the accepted candidate.');
  }
  await boundFile(join(build, 'source-snapshot.tar'), provenance.sourceSnapshotSha256);
  await boundFile(join(build, 'source-inputs.json'), provenance.sourceInputsSha256);
  await boundFile(join(repository, 'tools/build-mr1-release.py'), provenance.builderSha256);
  for (const artifact of release.artifacts ?? []) {
    if (!/^[a-zA-Z0-9._-]+$/.test(artifact.fileName)) throw new Error('Unsafe release artifact filename.');
    const bytes = await boundFile(join(build, artifact.fileName), artifact.sha256);
    if (bytes.length !== artifact.bytes) throw new Error(`Firmware release artifact size mismatch: ${artifact.fileName}`);
  }
  const sourceCheck = JSON.parse(execFileSync(PYTHON, ['-c', `import hashlib, json, pathlib, sys, tarfile
root = pathlib.Path(sys.argv[1])
expected = json.loads((root / 'source-inputs.json').read_text())
result = json.loads((root / 'build-result.json').read_text())
canonical = json.dumps(expected, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()
if hashlib.sha256(canonical).hexdigest() != result['source']['fileManifestSha256']:
    raise ValueError('Source input manifest digest mismatch')
files = {item['path']: item for item in expected}
if len(files) != len(expected) or len(files) != result['source']['files']: raise ValueError('Source inventory mismatch')
seen = set()
with tarfile.open(root / 'source-snapshot.tar') as archive:
    for item in archive.getmembers():
        parts = pathlib.PurePosixPath(item.name).parts
        if not parts or parts[0] != 'grblHAL-STM32F4' or '..' in parts or not (item.isfile() or item.isdir()):
            raise ValueError('Unsafe source archive member')
        if item.isdir(): continue
        entry = files.get(item.name)
        if item.name in seen or not entry or item.size != entry['bytes']:
            raise ValueError('Source archive entry mismatch: ' + item.name)
        with archive.extractfile(item) as stream: digest = hashlib.sha256(stream.read()).hexdigest()
        if digest != entry['sha256']: raise ValueError('Changed source archive bytes: ' + item.name)
        seen.add(item.name)
if seen != set(files): raise ValueError('Source archive is incomplete')
required = ['grblHAL-STM32F4/COPYING', 'grblHAL-STM32F4/grbl/COPYING', 'grblHAL-STM32F4/Drivers/CMSIS/LICENSE.txt', 'grblHAL-STM32F4/Middlewares/ST/STM32_USB_Device_Library/LICENSE.txt']
if not all(name in seen for name in required): raise ValueError('Required firmware notices are missing')
print(json.dumps({'verifiedSourceFiles': len(seen), 'componentNoticesPreserved': True}))
`, build], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const sourceInputsRecord = provenance.manifestPath.replace(/-candidate\.json$/, '-source-inputs.json');
  await boundFile(join(repository, sourceInputsRecord), provenance.sourceInputsSha256);
  const files = [
    ...['source-snapshot.tar', 'source-inputs.json', 'build-result.json', 'firmware.elf', 'firmware.map', 'builder-tests.txt']
      .map(name => ({ path: join(build, name), archive: name })),
    ...new Set(['tools/build-mr1-release.py', 'tools/test_build_mr1_release.py', 'grblHAL-STM32F4/mr1/releases/README.md',
      'grblHAL-STM32F4/mr1/releases/2026-12-10-mr1f-candidate.json', 'grblHAL-STM32F4/mr1/releases/2026-12-10-mr1f-source-inputs.json',
      'grblHAL-STM32F4/mr1/releases/2026-12-10-mr1f-rebuild.md', 'grblHAL-STM32F4/mr1/BUILD_REPORT.md', provenance.manifestPath, sourceInputsRecord])
      .values().map(name => ({ path: join(repository, name), archive: name })),
    { path: join(appRoot, 'THIRD-PARTY-NOTICES.md'), archive: 'THIRD-PARTY-NOTICES.md' },
    { path: join(repository, 'LICENSE'), archive: 'APPLICATION-LICENSE' },
  ];
  const readme = [
    `Corresponding source for ${firmwareArtifact.candidateId}`,
    `Firmware SHA-256: ${firmwareArtifact.sha256}; ${firmwareArtifact.bytes} bytes.`,
    `Recorded source commit: ${provenance.sourceCommit}; firmware tree: ${provenance.sourceTree}.`,
    '', 'source-snapshot.tar is the exact archived firmware source used by the recorded builds, including component licenses.',
    'source-inputs.json inventories every file. The release record binds the archive, build result and builder hashes.',
    'The build script records required toolchain packages and its invocation. The script operates on a Git checkout of the recorded source commit.',
    'The separate clean builds produced matching raw images on one host. No independent-host, flashed-board or physical commissioning success is claimed.',
    'This source/provenance bundle accompanies a private machine package; existing restrictions on public linked-binary distribution remain unchanged.',
  ].join('\n') + '\n';
  execFileSync(PYTHON, ['-c', `import json, sys, zipfile
data = json.load(sys.stdin)
with zipfile.ZipFile(sys.argv[1], 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
    bundle.writestr('README.txt', data['readme'])
    for item in data['files']: bundle.write(item['path'], item['archive'])
`, destination], { input: JSON.stringify({ files, readme }), stdio: ['pipe', 'pipe', 'pipe'] });
  const bytes = await readFile(destination);
  return { path: 'firmware-source.zip', bytes: bytes.length, sha256: sha256(bytes), ...sourceCheck,
    releaseManifest: provenance.manifestPath, releaseManifestSha256: provenance.manifestSha256,
    sourceSnapshotSha256: provenance.sourceSnapshotSha256, sourceCommit: provenance.sourceCommit, sourceTree: provenance.sourceTree };
}

/** Cross-assembles verified Windows binaries; never executes them on another OS. */
export async function packageWindowsCross({ destination, inputs, firmwareBuild, appRoot = APP } = {}) {
  if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('Use Node.js 24 to build this package.');
  const app = resolve(appRoot), output = resolve(destination);
  if (!isOutsideDirectory(app, output)) throw new Error('Specify a new output directory outside the source app.');
  const installation = await checkInstallation({ appRoot: app });
  if (!installation.ready) throw new Error(formatInstallationReport(installation));
  if (!firmwareBuild) throw new Error('Specify --firmware-build with the verified candidate directory so corresponding source accompanies the private package.');
  const entries = lockedSerialDependencies(JSON.parse(await readFile(join(app, 'package-lock.json'), 'utf8')));
  const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: app, encoding: 'utf8' }).trim();
  const sourceDirty = execFileSync('git', ['status', '--porcelain'], { cwd: app, encoding: 'utf8' }).trim().length > 0;
  let temporary = null;
  try {
    if (!inputs) {
      temporary = await mkdtemp(join(tmpdir(), 'mr1-windows-cross-'));
      inputs = join(temporary, 'inputs');
      await prepareWindowsInputs({ directory: inputs, appRoot: app });
    }
    const shasums = await readInputs(resolve(inputs), entries);
    // Refuse overwrites before copying any application data.
    try { await stat(`${output}.zip`); throw new Error('Archive already exists; choose a new output directory.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await mkdir(output);
    for (const name of ['dist', 'src', 'service', 'post-processors']) await cp(join(app, name), join(output, name), { recursive: true });
    for (const name of ['package.json', 'package-lock.json', 'START-HERE.md', 'START-HERE.html', 'NATIVE_CONTROL.md', 'THIRD-PARTY-NOTICES.md']) await cp(join(app, name), join(output, name));
    await cp(join(app, '../LICENSE'), join(output, 'LICENSE'));
    for (const name of ['START-MR1-NATIVE.cmd', 'START-MR1-NATIVE.ps1', 'DIAGNOSE-MR1.cmd']) await cp(join(app, 'portable', name), join(output, name));
    await mkdir(join(output, 'tools'));
    for (const name of ['check-installation.mjs', 'path-containment.mjs', 'installation-identity.mjs', 'startup-diagnostics.mjs']) await cp(join(app, 'tools', name), join(output, 'tools', name));
    const nodePE = await extractRuntime(resolve(inputs), join(output, 'runtime'), shasums);
    // Parent packages are extracted before their nested locked dependencies.
    for (const entry of [...entries].sort((a, b) => a.path.split('/').length - b.path.split('/').length)) {
      extractNpmTarball(archivePath(resolve(inputs), entry), join(output, entry.path));
      const manifest = JSON.parse(await readFile(join(output, entry.path, 'package.json'), 'utf8'));
      if (manifest.name !== entry.name || manifest.version !== entry.version
        || JSON.stringify(Object.entries(manifest.dependencies ?? {}).sort()) !== JSON.stringify(Object.entries(entry.dependencies ?? {}).sort())) throw new Error(`Extracted dependency disagrees with its lock: ${entry.path}`);
    }
    const serialBinding = await inspectSerialBinding(output, entries);
    const runtimeImports = [...new Set([...nodePE.imports, ...nodePE.delayImports, ...serialBinding.imports, ...serialBinding.delayImports])];
    if (runtimeImports.some(name => /^(vcruntime|msvcp|concrt)/i.test(name))) throw new Error('This runtime requires a separate Microsoft C++ runtime. Review and bundle its official redistributable before release.');
    // The npm tarball includes the build host's prebuilt binding too. This check
    // can validate the copied app on that host; it cannot attest Windows loading.
    const hostCheck = await checkInstallation({ appRoot: output });
    if (!hostCheck.ready) throw new Error(`Copied application failed its build-host installation check.\n${formatInstallationReport(hostCheck)}`);
    const firmwareArtifact = await verifyNativeFirmware(join(output, 'dist'));
    const firmwareManifest = JSON.parse(await readFile(join(output, 'dist/firmware/octopus-pro-v1.1-f429-mr1/firmware-manifest.json'), 'utf8'));
    const correspondingSource = await packageFirmwareSource({ firmwareBuild, appRoot: app,
      destination: join(output, 'firmware-source.zip'), firmwareManifest, firmwareArtifact });
    await writeFile(join(output, 'WINDOWS-PACKAGE-NOTES.txt'), [
      'MR1 private Windows x64 package', '',
      'Open START-MR1-NATIVE.cmd. The official Node.js runtime and locked serial dependencies are included.',
      'Open START-HERE.html for the printable wiring and setup guide, or DIAGNOSE-MR1.cmd for startup help.',
      'If startup needs attention, its local recovery page explains the failed check. DIAGNOSE-MR1.cmd writes a fresh HTML/JSON report without starting or connecting a controller service.',
      'Saved machine profiles and recovery records remain in %LOCALAPPDATA%\\MR1-Control\\journal\\native across package updates. Close the current local service, extract the new ZIP into a new folder, then open its launcher. Do not delete old profiles to clear a firmware compatibility check.',
      'This package was assembled and inspected on the recorded build host. Windows execution has not been tested.',
      'The launcher checks the actual Windows runtime, native binding, UI and exact firmware before opening the local app.',
      'Firmware file verification does not verify the board flash, wiring, commissioning or permission to machine.',
      'firmware-source.zip contains the exact corresponding firmware source archive, recorded build provenance and retained component notices. Keep it with this private package.',
      'Node.js license: runtime/LICENSE. Dependency licenses remain in node_modules; application and firmware notices are in THIRD-PARTY-NOTICES.md.',
    ].join('\n') + '\n', { flag: 'wx' });
    const artifacts = await inventory(output);
    const manifest = { product: 'MR1 Native Control', stage: 'cross-built / Windows execution untested / hardware uncommissioned',
      builtAt: new Date().toISOString(), sourceRevision, sourceDirty, target: { platform: 'win32', architecture: 'x64' },
      buildHost: { platform: process.platform, architecture: process.arch, node: process.version },
      runtime: { ...NODE_WINDOWS_RELEASE, ...nodePE }, serialBinding, firmwareArtifact, correspondingSource,
      serialDependencies: entries.map(({ path, name, version, resolved, integrity, license }) => ({ path, name, version, resolved, integrity, license })),
      lifecycleScriptsExecuted: false, buildHostInstallationChecked: true, windowsExecutionTested: false, physicalHardwareTested: false, artifacts };
    await writeFile(join(output, 'BUILD-MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    execFileSync(PYTHON, ['-c', `import pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2], 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as bundle:
    for path in sorted(root.rglob('*')):
        if path.is_file(): bundle.write(path, pathlib.PurePosixPath(root.name, *path.relative_to(root).parts))
`, output, `${output}.zip`], { stdio: ['ignore', 'pipe', 'pipe'] });
    const archive = await readFile(`${output}.zip`);
    return { destination: output, archive: `${output}.zip`, bytes: archive.length, sha256: sha256(archive),
      files: artifacts.length + 1, windowsExecutionTested: false, physicalHardwareTested: false };
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 1 && args[0] === '--help') {
      console.log('Node.js 24 + Python 3 required. Set MR1_PYTHON if Python is not named python3.\nPrepare verified downloads only: node tools/package-windows-cross.mjs --prepare NEW_INPUTS_DIR\nCreate a private Windows x64 package: node tools/package-windows-cross.mjs NEW_OUTPUT_DIR --firmware-build CANDIDATE_DIR [--inputs INPUTS_DIR]\nThe application build and exact accepted firmware/source provenance are required. Windows execution remains untested.');
    } else if (args.length === 2 && args[0] === '--prepare') {
      console.log(JSON.stringify(await prepareWindowsInputs({ directory: args[1] }), null, 2));
    } else if (args.length >= 3 && args.length <= 5 && !args[0].startsWith('--')) {
      const options = { destination: args[0] };
      for (let i = 1; i < args.length; i += 2) {
        const name = { '--inputs': 'inputs', '--firmware-build': 'firmwareBuild' }[args[i]];
        if (!name || !args[i + 1] || options[name]) throw new Error('Use --help for cross-package instructions.');
        options[name] = args[i + 1];
      }
      console.log(JSON.stringify(await packageWindowsCross(options), null, 2));
    } else throw new Error('Use --help for cross-package instructions.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
