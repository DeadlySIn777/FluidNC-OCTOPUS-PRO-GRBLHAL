import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_WINDOWS_RELEASE, verifyRuntimeChecksum, inspectWindowsPE, lockedSerialDependencies,
  verifyNpmIntegrity, extractNpmTarball, prepareWindowsInputs, packageWindowsCross } from '../tools/package-windows-cross.mjs';
import { packageFirmwareSource } from '../tools/package-windows-cross.mjs';
import { verifyNativeFirmware } from '../service/native-firmware.mjs';

const app = fileURLToPath(new URL('..', import.meta.url));
const lock = JSON.parse(await readFile(join(app, 'package-lock.json'), 'utf8'));
const python = process.env.MR1_PYTHON ?? 'python3';
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'mr1-windows-package-tests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// These synthetic bytes exercise the format parser only; no package or firmware
// acceptance test substitutes them for an official, hash-verified executable.
function peFixture({ machine = 0x8664, dll = false } = {}) {
  const bytes = Buffer.alloc(1024), pe = 0x80, optional = pe + 24, table = optional + 240;
  bytes.write('MZ'); bytes.writeUInt32LE(pe, 0x3c); bytes.write('PE\0\0', pe, 'binary');
  bytes.writeUInt16LE(machine, pe + 4); bytes.writeUInt16LE(1, pe + 6);
  bytes.writeUInt16LE(240, pe + 20); bytes.writeUInt16LE(2 | (dll ? 0x2000 : 0), pe + 22);
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeUInt32LE(0x1000, table + 12); bytes.writeUInt32LE(512, table + 16); bytes.writeUInt32LE(512, table + 20);
  return bytes;
}

test('PE parser distinguishes real format requirements from a renamed Linux file, x86 image or truncated file', () => {
  assert.deepEqual(inspectWindowsPE(peFixture()), { format: 'PE32+', machine: '0x8664', architecture: 'x64', dll: false, imports: [], delayImports: [] });
  assert.equal(inspectWindowsPE(peFixture({ dll: true }), { dll: true }).dll, true);
  assert.throws(() => inspectWindowsPE(Buffer.from('\x7fELF' + 'x'.repeat(1024))), /Windows x64/);
  assert.throws(() => inspectWindowsPE(peFixture({ machine: 0x14c })), /Windows x64/);
  assert.throws(() => inspectWindowsPE(peFixture({ dll: true })), /DLL flag/);
  assert.throws(() => inspectWindowsPE(peFixture().subarray(0, 600)), /complete Windows/);
});

test('PE inspection also reports delayed runtime dependencies', () => {
  const bytes = peFixture({ dll: true }), optional = 0x80 + 24;
  bytes.writeUInt32LE(16, optional + 108); bytes.writeUInt32LE(0x1000, optional + 216);
  bytes.writeUInt32LE(1, 512); bytes.writeUInt32LE(0x1080, 516); bytes.write('node.exe\0', 640);
  assert.deepEqual(inspectWindowsPE(bytes, { dll: true }).delayImports, ['node.exe']);
  bytes.writeUInt32LE(0, 512);
  assert.throws(() => inspectWindowsPE(bytes, { dll: true }), /Windows x64/);
});

test('Node verification requires the source pin, official checksum line and actual bytes to agree', () => {
  const release = NODE_WINDOWS_RELEASE;
  const wrong = Buffer.from('not a Node.js runtime');
  const wrongHash = createHash('sha256').update(wrong).digest('hex');
  assert.throws(() => verifyRuntimeChecksum(`${release.archiveSha256}  ${release.archive}\n`, release.archive, wrong, release.archiveSha256), /checksum or pinned bytes mismatch/);
  assert.throws(() => verifyRuntimeChecksum(`${wrongHash}  ${release.archive}\n`, release.archive, wrong, release.archiveSha256), /checksum or pinned bytes mismatch/);
  const good = Buffer.from('checksum algorithm unit fixture');
  const hash = createHash('sha256').update(good).digest('hex');
  assert.equal(verifyRuntimeChecksum(`${hash}  file.zip\n`, 'file.zip', good, hash), hash);
  assert.throws(() => verifyRuntimeChecksum(`${hash}  file.zip\n${hash}  file.zip\n`, 'file.zip', good, hash), /mismatch/);
});

test('locked runtime closure preserves nested parser versions and official npm provenance', () => {
  const entries = lockedSerialDependencies(lock);
  assert.equal(entries.find(entry => entry.path === 'node_modules/serialport').version, '13.0.0');
  assert.equal(entries.find(entry => entry.path === 'node_modules/@serialport/parser-readline').version, '13.0.0');
  assert.equal(entries.find(entry => entry.path === 'node_modules/@serialport/bindings-cpp/node_modules/@serialport/parser-readline').version, '12.0.0');
  assert.ok(entries.every(entry => entry.resolved.startsWith('https://registry.npmjs.org/') && entry.integrity.startsWith('sha512-')));
  assert.ok(!entries.some(entry => entry.name === 'vite' || entry.name === 'three'));
});

test('unlocked dependencies, alternate registry URLs and weak integrity cannot enter a package', () => {
  for (const change of [
    value => { value.packages['node_modules/serialport'].resolved = 'https://example.test/serialport.tgz'; },
    value => { value.packages['node_modules/serialport'].integrity = 'sha1-not-a-runtime-pin'; },
    value => { delete value.packages['node_modules/@serialport/bindings-cpp']; },
  ]) {
    const modified = structuredClone(lock); change(modified);
    assert.throws(() => lockedSerialDependencies(modified), /official npm|Missing locked dependency/);
  }
});

test('npm extraction preserves licenses and rejects path traversal and links before writing a destination', async t => {
  const root = await temporary(t);
  const createTar = (path, member, link = false) => execFileSync(python, ['-c', `import io, sys, tarfile
path, name, link = sys.argv[1:]
with tarfile.open(path, 'w:gz') as bundle:
    item = tarfile.TarInfo(name)
    if link == 'yes':
        item.type = tarfile.SYMTYPE
        item.linkname = '../../outside'
        bundle.addfile(item)
    else:
        data = b'Original license text'
        item.size = len(data)
        bundle.addfile(item, io.BytesIO(data))
`, path, member, link ? 'yes' : 'no']);
  const good = join(root, 'good.tgz'); createTar(good, 'package/LICENSE');
  const bytes = await readFile(good);
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  assert.equal(verifyNpmIntegrity(bytes, { name: 'fixture', version: '1', integrity }), integrity);
  assert.throws(() => verifyNpmIntegrity(Buffer.concat([bytes, Buffer.from('changed')]), { name: 'fixture', version: '1', integrity }), /integrity mismatch/);
  const out = join(root, 'license'); extractNpmTarball(good, out);
  assert.equal(await readFile(join(out, 'LICENSE'), 'utf8'), 'Original license text');
  for (const [index, member, link] of [[0, 'package/../../outside', false], [1, 'package/link', true]]) {
    const bad = join(root, `bad-${index}.tgz`), destination = join(root, `rejected-${index}`);
    createTar(bad, member, link);
    assert.throws(() => extractNpmTarball(bad, destination), /Unsafe npm archive|Unsupported npm archive/);
    assert.equal(existsSync(destination), false);
  }
});

test('prepare refuses to overwrite an existing download directory', async t => {
  const root = await temporary(t);
  await writeFile(join(root, 'preserve.txt'), 'keep');
  await assert.rejects(prepareWindowsInputs({ directory: root, appRoot: app }), /EEXIST/);
  assert.deepEqual(await readdir(root), ['preserve.txt']);
});

test('cross-packaging cannot bypass missing application files and exact firmware with cached Windows inputs', async t => {
  const root = await temporary(t), source = join(root, 'source'), output = join(root, 'output');
  await mkdir(source); await writeFile(join(source, 'package.json'), '{"type":"module"}');
  await assert.rejects(packageWindowsCross({ appRoot: source, destination: output, inputs: join(root, 'inputs') }), /Exact required firmware/);
  assert.equal(existsSync(output), false);
  assert.equal(existsSync(`${output}.zip`), false);
});

test('private source packaging requires the accepted, path-bound source provenance', async t => {
  const root = await temporary(t), output = join(root, 'source.zip');
  await assert.rejects(packageFirmwareSource({ destination: output }), /source-backed firmware manifest/);
  await assert.rejects(packageFirmwareSource({ destination: output, firmwareBuild: root,
    firmwareManifest: { provenance: { manifestPath: '../../another-release.json' } } }), /source-backed firmware manifest/);
  assert.equal(existsSync(output), false);
});

test('actual private corresponding sources match accepted hashes, preserve notices, and include build tools', {
  skip: !process.env.MR1_FIRMWARE_BUILD && 'Set MR1_FIRMWARE_BUILD to the real verified candidate directory.',
}, async t => {
  const root = await temporary(t), destination = join(root, 'source.zip');
  const firmwareManifest = JSON.parse(await readFile(join(app, 'public/firmware/octopus-pro-v1.1-f429-mr1/firmware-manifest.json'), 'utf8'));
  const firmwareArtifact = await verifyNativeFirmware(join(app, 'public'));
  const result = await packageFirmwareSource({ firmwareBuild: process.env.MR1_FIRMWARE_BUILD, appRoot: app, destination,
    firmwareManifest, firmwareArtifact });
  assert.ok(result.verifiedSourceFiles > 0);
  assert.equal(result.componentNoticesPreserved, true);
  const names = JSON.parse(execFileSync(python, ['-c', 'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n assert z.testzip() is None\n print(json.dumps(z.namelist()))', destination], { encoding: 'utf8' }));
  for (const name of ['source-snapshot.tar', 'source-inputs.json', 'build-result.json', 'firmware.elf', 'firmware.map',
    'tools/build-mr1-release.py', 'tools/test_build_mr1_release.py', 'THIRD-PARTY-NOTICES.md']) assert.ok(names.includes(name));
  const changed = structuredClone(firmwareManifest);
  changed.provenance.sourceSnapshotSha256 = '0'.repeat(64);
  await assert.rejects(packageFirmwareSource({ firmwareBuild: process.env.MR1_FIRMWARE_BUILD, appRoot: app,
    destination: join(root, 'rejected.zip'), firmwareManifest: changed, firmwareArtifact }), /does not correspond|hash mismatch/);
});

test('downloaded official runtime and every locked npm tarball verify without a Windows execution claim', {
  skip: !process.env.MR1_WINDOWS_INPUTS && 'Set MR1_WINDOWS_INPUTS to the acquired official download cache; no synthetic runtime is accepted here.',
}, async () => {
  const root = process.env.MR1_WINDOWS_INPUTS, release = NODE_WINDOWS_RELEASE;
  const sums = await readFile(join(root, 'SHASUMS256.txt'), 'utf8');
  verifyRuntimeChecksum(sums, release.archive, await readFile(join(root, release.archive)), release.archiveSha256);
  const entries = lockedSerialDependencies(lock);
  for (const entry of entries) {
    const path = join(root, 'npm', `${createHash('sha256').update(entry.resolved).digest('hex')}.tgz`);
    verifyNpmIntegrity(await readFile(path), entry);
  }
});
