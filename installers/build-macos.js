// @ts-check
'use strict';

// npm run org:build-installer:mac [-- --arch=arm64|x64]
//
// Builds the macOS org agent packages (any build OS):
//   dist/org/TokenMonitorAgent-<version>-mac-arm64.tar.gz
//   dist/org/TokenMonitorAgent-<version>-mac-x64.tar.gz
// Each unpacks (double-click in Finder) to a "TokenMonitorAgent" folder with
// "Install Token Monitor Agent.command", "Uninstall Token Monitor Agent.command"
// and payload/. See docs/org/install.md for why a script package rather than
// a signed .pkg.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DIST, buildInfo, log, stageApp, stageNodeRuntime } = require('./lib/stage');
const { writeTarGz } = require('./lib/tar');

const SCRIPTS = path.join(__dirname, 'macos');
const EXECUTABLES = new Set([
  'Install Token Monitor Agent.command',
  'Uninstall Token Monitor Agent.command',
  'payload/uninstall.command',
  'payload/node/node'
]);

/** @param {string} relative @param {boolean} isDirectory */
function modeFor(relative, isDirectory) {
  if (isDirectory) return 0o755;
  if (EXECUTABLES.has(relative) || /^payload\/app\/node_modules\/@tokscale\/cli-darwin-[^/]+\/bin\/tokscale$/.test(relative)) return 0o755;
  return 0o644;
}

/** @param {'arm64' | 'x64'} arch */
async function buildArch(arch) {
  const target = `darwin-${arch}`;
  const info = buildInfo(target);
  const work = path.join(DIST, `mac-${arch}`);
  const root = path.join(work, 'TokenMonitorAgent');
  const payload = path.join(root, 'payload');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(payload, { recursive: true });

  await stageApp(target, path.join(payload, 'app'));
  const nodeVersion = await stageNodeRuntime(target, path.join(payload, 'node'));
  fs.copyFileSync(path.join(__dirname, 'shared', 'launcher.js'), path.join(payload, 'launcher.js'));
  fs.copyFileSync(path.join(SCRIPTS, 'uninstall.command'), path.join(payload, 'uninstall.command'));
  fs.writeFileSync(path.join(payload, 'BUILD.json'), `${JSON.stringify({ ...info, node: nodeVersion }, null, 2)}\n`);
  fs.copyFileSync(path.join(SCRIPTS, 'install.command'), path.join(root, 'Install Token Monitor Agent.command'));
  fs.copyFileSync(path.join(SCRIPTS, 'uninstall.command'), path.join(root, 'Uninstall Token Monitor Agent.command'));
  for (const file of fs.readdirSync(root)) {
    if (file.endsWith('.command')) {
      const full = path.join(root, file);
      fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'));
    }
  }

  const out = path.join(DIST, `TokenMonitorAgent-${info.version}-mac-${arch}.tar.gz`);
  log(`Writing ${path.relative(process.cwd(), out)}`);
  await writeTarGz({ root, prefix: 'TokenMonitorAgent', out, modeFor });
  const mb = (fs.statSync(out).size / 1024 / 1024).toFixed(1);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
  log(`${path.relative(process.cwd(), out)}  ${mb} MB  sha256 ${sha}`);
}

async function main() {
  const archArg = process.argv.find((arg) => arg.startsWith('--arch='));
  const arches = archArg ? [archArg.slice('--arch='.length)] : ['arm64', 'x64'];
  for (const arch of arches) {
    if (arch !== 'arm64' && arch !== 'x64') throw new Error(`Unknown --arch ${arch}`);
    await buildArch(arch);
  }
}

main().catch((error) => {
  console.error(`[org-installer] failed: ${error.message}`);
  process.exit(1);
});
