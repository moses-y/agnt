import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import pluginInstaller from './PluginInstaller.js';
const PluginInstaller = pluginInstaller.constructor;

function makeTarHeader(name, size, typeFlag = '0', linkName = '') {
  const buf = Buffer.alloc(512, 0);
  buf.write(name, 0, 100, 'utf8');
  buf.write('0000644\0', 100, 8, 'ascii');
  buf.write('0000000\0', 108, 8, 'ascii');
  buf.write('0000000\0', 116, 8, 'ascii');
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  buf.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write(typeFlag, 156, 1, 'ascii');
  if (linkName) buf.write(linkName, 157, 100, 'utf8');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return buf;
}

function buildTarGz(entries) {
  const chunks = [];
  for (const e of entries) {
    const body = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content || '', 'utf8');
    chunks.push(makeTarHeader(e.name, e.typeFlag === '2' ? 0 : body.length, e.typeFlag || '0', e.linkName || ''));
    if (e.typeFlag !== '2' && body.length > 0) {
      chunks.push(body);
      const pad = (512 - (body.length % 512)) % 512;
      if (pad) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

describe('PluginInstaller.extractTarGz', () => {
  let tmpRoot;
  let installer;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agnt-pi-extract-'));
    installer = new PluginInstaller();
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('extracts a valid plugin archive into paths containing spaces and special characters', async () => {
    const archivePath = path.join(tmpRoot, 'demo $plugin (1).agnt');
    const destDir = path.join(tmpRoot, 'dest $dir');
    await fs.mkdir(destDir, { recursive: true });
    const gz = buildTarGz([
      { name: 'demo-plugin/manifest.json', content: JSON.stringify({ id: 'demo', version: '1.0.0' }) },
      { name: 'demo-plugin/payload.txt', content: 'payload-ok\n' },
    ]);
    await fs.writeFile(archivePath, gz);

    await installer.extractTarGz(archivePath, destDir);

    const manifest = JSON.parse(await fs.readFile(path.join(destDir, 'manifest.json'), 'utf8'));
    expect(manifest.id).toBe('demo');
    const idx = await fs.readFile(path.join(destDir, 'payload.txt'), 'utf8');
    expect(idx).toContain('payload-ok');
  });

  it('rejects archives containing parent-directory segments', async () => {
    const archivePath = path.join(tmpRoot, 'parent-ref.agnt');
    const destDir = path.join(tmpRoot, 'dest');
    await fs.mkdir(destDir, { recursive: true });
    const gz = buildTarGz([
      { name: 'demo-plugin/manifest.json', content: '{"id":"demo"}' },
      { name: 'demo-plugin/../../outside.txt', content: 'nope' },
    ]);
    await fs.writeFile(archivePath, gz);

    await expect(installer.extractTarGz(archivePath, destDir)).rejects.toThrow(/unsafe archive path/i);
    const outsideExists = await fs.access(path.join(tmpRoot, 'outside.txt')).then(() => true).catch(() => false);
    expect(outsideExists).toBe(false);
  });

  it('rejects archives containing symbolic link entries', async () => {
    const archivePath = path.join(tmpRoot, 'symlink.agnt');
    const destDir = path.join(tmpRoot, 'dest-link');
    await fs.mkdir(destDir, { recursive: true });
    const gz = buildTarGz([
      { name: 'demo-plugin/manifest.json', content: '{"id":"demo"}' },
      { name: 'demo-plugin/bad-link', typeFlag: '2', linkName: '/etc/hosts' },
    ]);
    await fs.writeFile(archivePath, gz);

    await expect(installer.extractTarGz(archivePath, destDir)).rejects.toThrow(/unsupported archive entry type/i);
  });

  it('validates entry path strings consistently', () => {
    expect(PluginInstaller.isSafeArchiveEntryPath('pkg/manifest.json')).toBe(true);
    expect(PluginInstaller.isSafeArchiveEntryPath('pkg/sub/file.js')).toBe(true);
    expect(PluginInstaller.isSafeArchiveEntryPath('../outside.js')).toBe(false);
    expect(PluginInstaller.isSafeArchiveEntryPath('pkg/../../outside.js')).toBe(false);
    expect(PluginInstaller.isSafeArchiveEntryPath('/abs/path.js')).toBe(false);
    expect(PluginInstaller.isSafeArchiveEntryPath('C:\\Windows\\win.ini')).toBe(false);
  });
});
