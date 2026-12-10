// @ts-check
'use strict';

// Shared build steps for the org agent installers: a pinned Node runtime, the
// agent sources with production node_modules for the target platform, and the
// pinned tokscale binary. Everything downloaded is checked against a hash
// committed to this repository before it is used.
//
// This is a packaging entry point, so it may fetch the tokscale binary
// (AGENTS.md tripwire); nothing here runs from install, hub, lint or tests.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { downloadAsset, verifySha256, smokeTest } = require('../../scripts/ensure-vendored-tokscale');
const { loadManifest, manifestMode } = require('../../scripts/vendoredTokscale');

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist', 'org');
const CACHE = path.join(DIST, 'cache');

/** Agent runtime sources. Everything else in the repo stays out of the payload. */
const APP_PATHS = [
  'package.json',
  'package-lock.json',
  'LICENSE',
  'scripts/vendor/tokscale.json',
  'src/agent',
  'src/shared',
  'src/org/agentDefaults.js',
  'src/org/claudeDesktopLocal.js',
  'src/org/cursorLocal.js',
  'src/org/localReporter.js',
  'src/org/store.js'
];

/** @param {string} message */
function log(message) {
  console.log(`[org-installer] ${message}`);
}

/** @param {Buffer} buffer */
function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Downloads once into dist/org/cache and re-verifies the hash on every use.
 * @param {string} url @param {string} expectedSha256 @param {string} fileName
 */
async function fetchVerified(url, expectedSha256, fileName) {
  fs.mkdirSync(CACHE, { recursive: true });
  const cached = path.join(CACHE, fileName);
  if (fs.existsSync(cached) && sha256(fs.readFileSync(cached)) === expectedSha256) return cached;
  log(`Downloading ${url}`);
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!response.ok) throw new Error(`Download failed: ${response.status} ${url}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  verifySha256(buffer, expectedSha256);
  fs.writeFileSync(`${cached}.tmp`, buffer);
  fs.renameSync(`${cached}.tmp`, cached);
  return cached;
}

/** The OS tar (bsdtar on Windows 10+ and macOS) reads zip and tar.gz alike. */
function systemTar() {
  return process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

/** @param {string} command @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [options] */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args.slice(0, 3).join(' ')}… exited ${result.status}`);
}

/**
 * Extracts the pinned node binary (and its licence) for a target.
 * @param {string} target e.g. win32-x64, darwin-arm64
 * @param {string} outDir receives node(.exe) and LICENSE
 */
async function stageNodeRuntime(target, outDir) {
  const runtime = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'node-runtime.json'), 'utf8'));
  const entry = runtime.targets[target];
  if (!entry) throw new Error(`No pinned Node runtime for ${target} in installers/node-runtime.json`);
  const archive = await fetchVerified(`${runtime.baseUrl}/v${runtime.version}/${entry.archive}`, entry.sha256, entry.archive);
  const top = entry.binary.split('/')[0];
  const scratch = fs.mkdtempSync(path.join(CACHE, 'node-x-'));
  try {
    run(systemTar(), ['-xf', archive, '-C', scratch, entry.binary, `${top}/LICENSE`]);
    fs.mkdirSync(outDir, { recursive: true });
    const binaryName = path.basename(entry.binary);
    fs.copyFileSync(path.join(scratch, entry.binary), path.join(outDir, binaryName));
    fs.copyFileSync(path.join(scratch, top, 'LICENSE'), path.join(outDir, 'LICENSE'));
    if (!target.startsWith('win32')) fs.chmodSync(path.join(outDir, binaryName), 0o755);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  log(`Node ${runtime.version} for ${target} staged (sha256 verified)`);
  return runtime.version;
}

function npmCliPath() {
  const fromRun = process.env.npm_execpath;
  if (fromRun && /npm-cli\.js$/.test(fromRun)) return fromRun;
  const besideNode = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(besideNode)) return besideNode;
  throw new Error('Cannot find npm-cli.js; run this through "npm run org:build-installer:…"');
}

/** @param {string} source */
function skipNoise(source) {
  const base = path.basename(source);
  return base !== '.DS_Store' && base !== 'Thumbs.db' && !base.endsWith('.test.js');
}

/**
 * Copies the agent sources and installs production dependencies for the
 * target with the repo's lockfile, then puts the pinned tokscale binary in
 * the place the collector looks for it.
 * @param {string} target e.g. win32-x64, darwin-arm64
 * @param {string} appDir
 */
async function stageApp(target, appDir) {
  fs.rmSync(appDir, { recursive: true, force: true });
  for (const relative of APP_PATHS) {
    fs.cpSync(path.join(ROOT, relative), path.join(appDir, relative), { recursive: true, filter: skipNoise });
  }
  const [os, cpu] = target.split('-');
  log(`Installing production dependencies for ${target}`);
  // --ignore-scripts: no dependency build step may run on the build machine for
  // another platform; koffi and tokscale resolve prebuilt per-platform packages.
  run(process.execPath, [
    npmCliPath(), 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
    `--os=${os}`, `--cpu=${cpu}`
  ], { cwd: appDir });
  fs.rmSync(path.join(appDir, 'package-lock.json'));
  // Command shims are written for the build OS and nothing at runtime uses them.
  fs.rmSync(path.join(appDir, 'node_modules', '.bin'), { recursive: true, force: true });
  await stageTokscale(target, appDir);
}

/**
 * @param {string} target
 * @param {string} appDir
 */
async function stageTokscale(target, appDir) {
  const manifest = loadManifest();
  const entry = manifest.platforms[target];
  if (!entry) throw new Error(`scripts/vendor/tokscale.json has no entry for ${target}`);
  const packageDir = path.join(appDir, 'node_modules', ...entry.package.split('/'));
  const binPath = path.join(packageDir, 'bin', target.startsWith('win32') ? 'tokscale.exe' : 'tokscale');
  if (!fs.existsSync(binPath)) throw new Error(`npm did not install ${entry.package} for ${target} (expected ${binPath})`);

  if (manifestMode(manifest) === 'override') {
    const installed = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
    if (installed !== manifest.baseVersion) {
      throw new Error(`${entry.package} is ${installed}, but scripts/vendor/tokscale.json pins builds for ${manifest.baseVersion}`);
    }
    const cached = path.join(CACHE, `${manifest.releaseTag}-${entry.asset}`);
    let buffer = fs.existsSync(cached) ? fs.readFileSync(cached) : null;
    if (!buffer || sha256(buffer) !== entry.sha256) {
      log(`Downloading pinned tokscale ${manifest.releaseTag} for ${target}`);
      buffer = await downloadAsset(manifest, entry);
      fs.mkdirSync(CACHE, { recursive: true });
      fs.writeFileSync(cached, buffer);
    }
    verifySha256(buffer, entry.sha256);
    fs.writeFileSync(binPath, buffer);
    log(`tokscale ${manifest.releaseTag} for ${target} staged (sha256 verified)`);
  } else {
    log(`tokscale manifest mode is "upstream": keeping the npm ${entry.package} binary`);
  }
  if (!target.startsWith('win32')) fs.chmodSync(binPath, 0o755);
  if (target === `${process.platform}-${process.arch}`) log(`tokscale smoke test: ${smokeTest(binPath)}`);
}

function gitRevision() {
  const result = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

/** @param {string} target */
function buildInfo(target) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return { version: String(pkg.version), revision: gitRevision(), target, builtAt: new Date().toISOString() };
}

module.exports = { CACHE, DIST, ROOT, buildInfo, log, run, stageApp, stageNodeRuntime, systemTar };
