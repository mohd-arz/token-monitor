// @ts-check
'use strict';

// npm run org:build-installer:win
//
// Builds the Windows org agent installer on a Windows machine:
//   dist/org/TokenMonitorAgent-Setup-<version>-win-x64.exe  double-click setup
//   dist/org/TokenMonitorAgent-<version>-win-x64.zip        same files, for IT /
//                                                          unattended installs
// The setup .exe is an IExpress self-extractor (iexpress.exe ships with
// Windows) around install.cmd + install.ps1 + payload.zip. See
// docs/org/install.md for why IExpress rather than NSIS.
//
// Flags: --no-smoke skips running the staged agent once in dry-run mode.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DIST, buildInfo, log, run, stageApp, stageNodeRuntime, systemTar } = require('./lib/stage');

const TARGET = 'win32-x64';
const WORK = path.join(DIST, 'win-x64');
const SCRIPTS = path.join(__dirname, 'windows');

/** @param {string} file */
function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Copies a text file with CRLF endings (cmd.exe and IExpress expect them).
 * @param {string} from @param {string} to
 */
function copyCrlf(from, to) {
  fs.writeFileSync(to, fs.readFileSync(from, 'utf8').replace(/\r?\n/g, '\r\n'));
}

/** @param {string} stage */
function smokeTest(stage) {
  const node = path.join(stage, 'node', 'node.exe');
  const app = path.join(stage, 'app');
  const preview = spawnSync(node, ['src/org/agentDefaults.js', 'preview', '--person', 'Smoke Test'], { cwd: app, encoding: 'utf8' });
  if (preview.status !== 0) throw new Error(`staged agentDefaults failed: ${preview.stderr}`);
  log(`staged agentDefaults: ${JSON.parse(preview.stdout).deviceId}`);
  // A profile of its own: only one collector may run per user profile, so the
  // agent installed on the build PC would otherwise block this run.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-smoke-'));
  try {
    const project = path.join(home, '.claude', 'projects', 'smoke');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'smoke.jsonl'), `${JSON.stringify({
      type: 'assistant', sessionId: 'smoke', requestId: 'req-smoke', timestamp: new Date().toISOString(),
      message: { id: 'msg-smoke', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 23 } }
    })}\n`);
    log('Running the staged agent once in dry-run mode (sample usage, posts nothing)');
    const result = spawnSync(node, ['src/agent/agent.js', '--once', '--dry-run'], {
      cwd: app,
      encoding: 'utf8',
      timeout: 10 * 60 * 1000,
      maxBuffer: 256 * 1024 * 1024,
      env: {
        ...process.env,
        USERPROFILE: home,
        HOME: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
        TOKEN_MONITOR_SHARED_DIR: path.join(home, 'state'),
        TOKEN_MONITOR_CLIENTS: 'claude,cursor',
        TOKEN_MONITOR_LIMIT_PROVIDERS: 'claude,cursor',
        TOKEN_MONITOR_PROJECTS_ENABLED: '0'
      }
    });
    if (result.status !== 0) throw new Error(`staged agent dry run failed (${result.status}): ${String(result.stderr).slice(-2000)}`);
    const summary = JSON.parse(result.stdout);
    if (summary.today?.totalTokens !== 123) throw new Error(`staged agent counted ${summary.today?.totalTokens} tokens in the sample, expected 123`);
    log(`staged agent dry run ok: device=${summary.deviceId} today=${summary.today?.totalTokens}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** @param {{ exe: string, sourceDir: string, files: string[] }} options */
function writeSed({ exe, sourceDir, files }) {
  const lines = [
    '[Version]', 'Class=IEXPRESS', 'SEDVersion=3',
    '[Options]',
    'PackagePurpose=InstallApp',
    'ShowInstallProgramWindow=1',
    'HideExtractAnimation=0',
    'UseLongFileName=1',
    'InsideCompressed=0',
    'CAB_FixedSize=0',
    'CAB_ResvCodeSigning=0',
    'RebootMode=N',
    'InstallPrompt=%InstallPrompt%',
    'DisplayLicense=%DisplayLicense%',
    'FinishMessage=%FinishMessage%',
    'TargetName=%TargetName%',
    'FriendlyName=%FriendlyName%',
    'AppLaunched=%AppLaunched%',
    'PostInstallCmd=%PostInstallCmd%',
    'AdminQuietInstCmd=%AdminQuietInstCmd%',
    'UserQuietInstCmd=%UserQuietInstCmd%',
    'SourceFiles=SourceFiles',
    '[Strings]',
    'InstallPrompt=',
    'DisplayLicense=',
    'FinishMessage=',
    `TargetName=${exe}`,
    'FriendlyName=Token Monitor Agent',
    'AppLaunched=cmd.exe /d /c install.cmd',
    'PostInstallCmd=<None>',
    'AdminQuietInstCmd=',
    'UserQuietInstCmd=',
    ...files.map((file, index) => `FILE${index}="${file}"`),
    '[SourceFiles]',
    `SourceFiles0=${sourceDir}\\`,
    '[SourceFiles0]',
    ...files.map((_, index) => `%FILE${index}%=`)
  ];
  return `${lines.join('\r\n')}\r\n`;
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Build the Windows installer on Windows (it uses iexpress.exe and tar.exe from the OS).');
  const smoke = !process.argv.includes('--no-smoke');
  const info = buildInfo(TARGET);
  const stage = path.join(WORK, 'stage');
  const pack = path.join(WORK, 'iexpress');
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  fs.mkdirSync(pack, { recursive: true });

  await stageApp(TARGET, path.join(stage, 'app'));
  const nodeVersion = await stageNodeRuntime(TARGET, path.join(stage, 'node'));
  for (const file of ['run-agent.ps1', 'uninstall.ps1']) fs.copyFileSync(path.join(SCRIPTS, file), path.join(stage, file));
  fs.copyFileSync(path.join(__dirname, 'shared', 'launcher.js'), path.join(stage, 'launcher.js'));
  fs.writeFileSync(path.join(stage, 'BUILD.json'), `${JSON.stringify({ ...info, node: nodeVersion }, null, 2)}\n`);
  if (smoke) smokeTest(stage);

  log('Compressing payload.zip');
  run(systemTar(), ['-a', '-cf', path.join(pack, 'payload.zip'), '-C', stage, 'app', 'node', 'launcher.js', 'run-agent.ps1', 'uninstall.ps1', 'BUILD.json']);
  fs.copyFileSync(path.join(SCRIPTS, 'install.ps1'), path.join(pack, 'install.ps1'));
  copyCrlf(path.join(SCRIPTS, 'install.cmd'), path.join(pack, 'install.cmd'));

  const exe = path.join(DIST, `TokenMonitorAgent-Setup-${info.version}-win-x64.exe`);
  const zip = path.join(DIST, `TokenMonitorAgent-${info.version}-win-x64.zip`);
  fs.rmSync(exe, { force: true });
  fs.rmSync(zip, { force: true });

  log('Building the self-extracting setup with iexpress');
  const sed = path.join(WORK, 'setup.sed');
  fs.writeFileSync(sed, writeSed({ exe, sourceDir: pack, files: ['payload.zip', 'install.ps1', 'install.cmd'] }));
  run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'iexpress.exe'), ['/N', '/Q', sed]);
  if (!fs.existsSync(exe)) throw new Error(`iexpress did not produce ${exe}`);

  run(systemTar(), ['-a', '-cf', zip, '-C', pack, 'install.cmd', 'install.ps1', 'payload.zip']);

  for (const file of [exe, zip]) {
    const mb = (fs.statSync(file).size / 1024 / 1024).toFixed(1);
    log(`${path.relative(process.cwd(), file)}  ${mb} MB  sha256 ${sha256File(file)}`);
  }
}

main().catch((error) => {
  console.error(`[org-installer] failed: ${error.message}`);
  process.exit(1);
});
