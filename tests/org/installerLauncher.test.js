'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRotatingLog, startLocalReporters } = require('../../installers/shared/launcher');
const { writeTarGz } = require('../../installers/lib/tar');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-installer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the agent log rotates to .1 before passing the size cap', (t) => {
  const file = path.join(tempDir(t), 'logs', 'agent.log');
  const log = createRotatingLog(file, 20);
  log.write('0123456789\n');
  log.write('abcdefgh\n');
  assert.equal(fs.readFileSync(file, 'utf8'), '0123456789\nabcdefgh\n');
  log.write('next line\n');
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), '0123456789\nabcdefgh\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'next line\n');
  log.write(Buffer.from('a line longer than the whole cap\n'));
  log.write('more\n');
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), 'a line longer than the whole cap\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'more\n');
  log.close();
});

test('the agent log appends to what an earlier run left', (t) => {
  const file = path.join(tempDir(t), 'agent.log');
  fs.writeFileSync(file, '123456789012345\n');
  const log = createRotatingLog(file, 20);
  log.write('xyzxyz\n');
  log.close();
  assert.equal(fs.readFileSync(`${file}.1`, 'utf8'), '123456789012345\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'xyzxyz\n');
});

test('the macOS package archive keeps modes and long paths', { skip: !fs.existsSync('/usr/bin/tar') && process.platform !== 'win32' }, async (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'root');
  const deep = path.join(root, 'payload', 'app', 'node_modules', '@scope', 'x'.repeat(60), 'bin');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'tool'), 'binary');
  fs.writeFileSync(path.join(root, 'Install.command'), '#!/bin/bash\necho hi\n');
  const out = path.join(dir, 'pkg.tar.gz');
  await writeTarGz({
    root, prefix: 'Pkg', out,
    modeFor: (relative, isDirectory) => (isDirectory || relative === 'Install.command' || relative.endsWith('/tool') ? 0o755 : 0o644)
  });
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
  const listing = require('node:child_process').spawnSync(tar, ['-tvzf', out], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.match(listing.stdout, /-rwxr-xr-x .* Pkg\/Install\.command/);
  assert.match(listing.stdout, new RegExp(`-rwxr-xr-x .* Pkg/payload/app/node_modules/@scope/${'x'.repeat(60)}/bin/tool`));
});

test('the launcher keeps the agent running when the app has no org reporters', (t) => {
  const appDir = tempDir(t);
  const lines = [];
  const reporters = startLocalReporters(appDir, (line) => lines.push(line));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[launcher\] Cursor conversation reporter not started: /);
  assert.match(lines[1], /^\[launcher\] Claude desktop session reporter not started: /);
  reporters.stop();
});

test('the launcher starts no reporter on a PC that tracks neither Claude nor Cursor', (t) => {
  const appDir = tempDir(t);
  fs.writeFileSync(path.join(appDir, '.env'), 'TOKEN_MONITOR_CLIENTS=codex\nTOKEN_MONITOR_HUB_URL=http://hub\nTOKEN_MONITOR_DEVICE_ID=a@PC\n');
  fs.mkdirSync(path.join(appDir, 'src', 'org'), { recursive: true });
  for (const file of ['cursorLocal.js', 'claudeDesktopLocal.js']) {
    const real = path.join(__dirname, '..', '..', 'src', 'org', file);
    fs.writeFileSync(path.join(appDir, 'src', 'org', file), `module.exports = require(${JSON.stringify(real)});\n`);
  }
  const lines = [];
  startLocalReporters(appDir, (line) => lines.push(line)).stop();
  assert.deepEqual(lines, []);
});
