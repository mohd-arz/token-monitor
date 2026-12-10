'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCentralCredentials, createFileRestrictor } = require('../../src/org/central/credentials');
const { CLAUDE_SECRET, claudeAccountId } = require('./centralFixtures');

const quiet = { warn() {} };

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-creds-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'nested', 'org-credentials.json');
}

/** Asserts the file is readable by the current user only. */
function assertOwnerOnly(file) {
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return;
  }
  const output = childProcess.execFileSync('icacls', [file], { encoding: 'utf8', windowsHide: true });
  const aces = output.split(/\r?\n/).filter((line) => /:\([^)]*\)/.test(line));
  assert.equal(aces.length, 1, `expected a single ACE, got:\n${output}`);
  assert.match(aces[0], /:\(F\)/);
  assert.ok(aces[0].toLowerCase().includes(os.userInfo().username.toLowerCase()), `ACE is not the current user:\n${output}`);
  assert.doesNotMatch(output, /Everyone|BUILTIN\\Users|Authenticated Users|\(I\)/);
}

test('the credentials file is written restricted to the current user, and stays so on rewrite', (t) => {
  const file = tempFile(t);
  const credentials = createCentralCredentials({ file, logger: quiet });
  credentials.set(claudeAccountId(), { kind: 'claude-web', secret: `sessionKey=${CLAUDE_SECRET}` });
  assertOwnerOnly(file);

  credentials.set(claudeAccountId('acct-2'), { kind: 'claude-web', secret: 'sessionKey=sk-ant-second' });
  credentials.remove(claudeAccountId('acct-2'));
  assertOwnerOnly(file);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['org-credentials.json'], 'no temp files are left behind');

  const reloaded = createCentralCredentials({ file, logger: quiet });
  assert.deepEqual(reloaded.accountIds(), [claudeAccountId()]);
  assert.equal(reloaded.get(claudeAccountId())?.secret, `sessionKey=${CLAUDE_SECRET}`);
});

test('restricting also removes explicit permissions, as an elevated or SYSTEM hub gets on new files', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  if (process.platform === 'win32') {
    // The explicit (not inherited) Administrators entry Windows adds for an elevated process.
    childProcess.execFileSync('icacls', [file, '/grant', '*S-1-5-32-544:(F)'], { windowsHide: true, stdio: 'ignore' });
  } else {
    fs.chmodSync(file, 0o644);
  }
  createFileRestrictor()(file);
  assertOwnerOnly(file);
});

test('nothing is written when the file cannot be restricted', (t) => {
  const file = tempFile(t);
  const credentials = createCentralCredentials({
    file, logger: quiet, restrict: () => { throw new Error('acl refused'); }
  });
  assert.throws(() => credentials.set(claudeAccountId(), { kind: 'claude-web', secret: `sessionKey=${CLAUDE_SECRET}` }), /acl refused/);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [], 'the temp file is removed');
  assert.equal(credentials.get(claudeAccountId()), null, 'memory is unchanged after a failed write');
});

test('the Windows restrictor replaces the whole DACL with the current user only', () => {
  const calls = [];
  const execFileSync = (command, args, options) => {
    calls.push({ command, args, path: options.env.TOKEN_MONITOR_RESTRICT_PATH });
    return '';
  };
  const restrict = createFileRestrictor({ platform: 'win32', execFileSync: /** @type {any} */ (execFileSync) });
  restrict('C:\\data\\a.json');
  restrict("C:\\data\\it's; $(evil).json");
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  assert.deepEqual(calls.map((call) => call.command), [powershell, powershell]);
  assert.deepEqual(calls.map((call) => call.path), ['C:\\data\\a.json', "C:\\data\\it's; $(evil).json"]);
  const script = calls[0].args.at(-1);
  assert.ok(script.includes('SetAccessRuleProtection($true, $false)'), 'inherited ACEs are dropped, not copied');
  assert.ok(script.includes('New-Object System.Security.AccessControl.FileSecurity'), 'starts from an empty DACL, so explicit ACEs go too');
  assert.doesNotMatch(script, /data/, 'the path never reaches the script text');
});

test('invalid entries in the file are dropped on load', (t) => {
  const file = tempFile(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    sources: {
      [claudeAccountId()]: { kind: 'claude-web', secret: 'sessionKey=sk-ant-ok' },
      'claude:wrong-kind': { kind: 'cursor-web', secret: 'x' },
      'openai:abc': { kind: 'claude-web', secret: 'x' },
      'cursor:empty': { kind: 'cursor-web', secret: '' }
    }
  }));
  const warnings = [];
  const credentials = createCentralCredentials({ file, logger: { warn: (m) => warnings.push(m) } });
  assert.deepEqual(credentials.accountIds(), [claudeAccountId()]);
  assert.equal(warnings.length, 3);
  assert.ok(warnings.every((w) => !w.includes('sk-ant')));
});
