// @ts-check
'use strict';

// Runs the agent with its output in a size-capped log, and next to it the
// org reporters: Cursor conversations (src/org/cursorLocal.js, D19) and Claude
// desktop-app session accounts (src/org/claudeDesktopLocal.js, D20). Shipped
// next to app/ in both installers:
//   node launcher.js <app dir> <log file>
// The agent prints a line per upload, so an unattended PC would otherwise
// grow its log without bound. The OS keeps this process alive (the Windows
// supervisor loop, launchd KeepAlive on macOS); it exits with the agent.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/**
 * Appends to `file`; when the next write would pass `maxBytes`, the file
 * becomes `<file>.1` (replacing the older one) and a new file starts.
 * @param {string} file
 * @param {number} [maxBytes]
 */
function createRotatingLog(file, maxBytes = MAX_LOG_BYTES) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let fd = fs.openSync(file, 'a');
  let size = fs.fstatSync(fd).size;
  return {
    /** @param {Buffer | string} chunk */
    write(chunk) {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (size > 0 && size + data.length > maxBytes) {
        fs.closeSync(fd);
        fs.renameSync(file, `${file}.1`);
        fd = fs.openSync(file, 'a');
        size = 0;
      }
      fs.writeSync(fd, data);
      size += data.length;
    },
    close() {
      fs.closeSync(fd);
    }
  };
}

const REPORTERS = [
  { name: 'Cursor conversation reporter', file: 'cursorLocal.js', start: 'startCursorReporter' },
  { name: 'Claude desktop session reporter', file: 'claudeDesktopLocal.js', start: 'startClaudeDesktopReporter' }
];

/**
 * Starts every org reporter the app folder has. A failure here must never stop
 * the agent: a broken or missing reporter only costs that attribution.
 * @param {string} appDir @param {(line: string) => void} writeLine
 * @returns {{ stop: () => void }}
 */
function startLocalReporters(appDir, writeLine) {
  /** @type {Array<{ stop: () => void }>} */
  const running = [];
  for (const { name, file, start } of REPORTERS) {
    try {
      const reporter = require(path.join(appDir, 'src', 'org', file))[start]({ appDir, logger: { log: writeLine } });
      if (reporter) running.push(reporter);
    } catch (error) {
      writeLine(`[launcher] ${name} not started: ${/** @type {Error} */ (error).message}`);
    }
  }
  return { stop: () => { for (const reporter of running) reporter.stop(); } };
}

/** @param {string} appDir @param {string} logFile */
function runAgent(appDir, logFile) {
  const log = createRotatingLog(logFile);
  const stamp = () => new Date().toISOString();
  log.write(`${stamp()} [launcher] starting agent in ${appDir}\n`);
  const child = spawn(process.execPath, [path.join('src', 'agent', 'agent.js')], {
    cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  const reporters = startLocalReporters(appDir, (line) => log.write(`${stamp()} ${line}\n`));
  child.stdout.on('data', (chunk) => log.write(chunk));
  child.stderr.on('data', (chunk) => log.write(chunk));
  for (const signal of /** @type {NodeJS.Signals[]} */ (['SIGTERM', 'SIGINT', 'SIGHUP'])) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('error', (error) => {
    reporters.stop();
    log.write(`${stamp()} [launcher] could not start the agent: ${error.message}\n`);
    log.close();
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    reporters.stop();
    log.write(`${stamp()} [launcher] agent exited (code ${code}, signal ${signal})\n`);
    log.close();
    process.exit(code ?? 1);
  });
}

if (require.main === module) {
  const [appDir, logFile] = process.argv.slice(2);
  if (!appDir || !logFile) {
    console.error('Usage: node launcher.js <app dir> <log file>');
    process.exit(2);
  }
  runAgent(path.resolve(appDir), path.resolve(logFile));
}

module.exports = { MAX_LOG_BYTES, createRotatingLog, startLocalReporters };
