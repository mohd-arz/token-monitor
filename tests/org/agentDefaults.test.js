'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dotenv = require('dotenv');

const {
  ORG_AGENT_FIXED_ENV, buildOrgAgentEnv, checkHub, formatEnvFile, formatEnvValue,
  main, normalizeHubUrl, orgDeviceId, sanitizeHostname
} = require('../../src/org/agentDefaults');
const { slugifyPerson } = require('../../src/org/store');
const { createOrgHub } = require('../../src/org/server');

const repoRoot = path.join(__dirname, '..', '..');

test('orgDeviceId is <person-slug>@<hostname> using the store slug', () => {
  assert.equal(orgDeviceId('Arun K', 'ARUN-PC'), 'arun-k@ARUN-PC');
  assert.equal(orgDeviceId('  Élodie Ng ', 'desk-01'), 'elodie-ng@desk-01');
  assert.equal(orgDeviceId('Bala', 'Balas-MacBook-Pro.local'), 'bala@Balas-MacBook-Pro');
  // The person part must survive the hub's own derivation unchanged.
  const id = orgDeviceId('Chitra S.', 'PC 7');
  assert.equal(slugifyPerson(id.slice(0, id.indexOf('@'))), 'chitra-s');
  assert.equal(id, 'chitra-s@PC-7');
});

test('orgDeviceId rejects names and hostnames that slug to nothing', () => {
  assert.throws(() => orgDeviceId('', 'PC'), /at least one Latin letter/);
  assert.throws(() => orgDeviceId('!!!', 'PC'), /at least one Latin letter/);
  assert.throws(() => orgDeviceId('Arun', '...'), /hostname/);
});

test('sanitizeHostname keeps case and folds URL-unsafe characters', () => {
  assert.equal(sanitizeHostname('DESKTOP-ABC123'), 'DESKTOP-ABC123');
  assert.equal(sanitizeHostname('my pc/2'), 'my-pc-2');
  assert.equal(sanitizeHostname('x'.repeat(80)).length, 63);
});

test('normalizeHubUrl accepts bare addresses and full URLs', () => {
  assert.equal(normalizeHubUrl('192.168.1.10'), 'http://192.168.1.10:17321');
  assert.equal(normalizeHubUrl(' hub-pc:8080 '), 'http://hub-pc:8080');
  assert.equal(normalizeHubUrl('http://hub-pc'), 'http://hub-pc');
  assert.equal(normalizeHubUrl('https://hub.example.com/tm/'), 'https://hub.example.com/tm');
  assert.throws(() => normalizeHubUrl(''), /Enter the hub address/);
  assert.throws(() => normalizeHubUrl('ftp://hub'), /http/);
  assert.throws(() => normalizeHubUrl('http://user:pw@hub'), /user name/);
});

test('buildOrgAgentEnv writes the org defaults (D2, D3, D5)', () => {
  const env = buildOrgAgentEnv({
    personName: 'Arun K', hostname: 'ARUN-PC', hubUrl: '10.0.0.5', secret: ' s3cret ', sharedDir: 'C:\\tm\\state'
  });
  assert.deepEqual(env, {
    TOKEN_MONITOR_HUB_URL: 'http://10.0.0.5:17321',
    TOKEN_MONITOR_SECRET: 's3cret',
    TOKEN_MONITOR_DEVICE_ID: 'arun-k@ARUN-PC',
    TOKEN_MONITOR_CLIENTS: 'claude,cursor',
    TOKEN_MONITOR_LIMITS_ENABLED: '1',
    TOKEN_MONITOR_LIMIT_PROVIDERS: 'claude,cursor',
    TOKEN_MONITOR_PROJECTS_ENABLED: '0',
    TOKEN_MONITOR_SYNC_SESSION_TITLES: '0',
    TOKEN_MONITOR_SHARED_DIR: 'C:\\tm\\state'
  });
  assert.equal('TOKEN_MONITOR_SHARED_DIR' in buildOrgAgentEnv({ personName: 'a', hostname: 'h', hubUrl: 'h', secret: 's' }), false);
  assert.throws(() => buildOrgAgentEnv({ personName: 'a', hostname: 'h', hubUrl: 'h', secret: '  ' }), /secret/);
});

test('every org agent key is an existing, documented agent key (D11)', () => {
  const documented = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8')
    + fs.readFileSync(path.join(repoRoot, 'docs', 'headless-agent.md'), 'utf8');
  const agentSource = fs.readFileSync(path.join(repoRoot, 'src', 'agent', 'agent.js'), 'utf8')
    + fs.readFileSync(path.join(repoRoot, 'src', 'shared', 'config.js'), 'utf8');
  const env = buildOrgAgentEnv({ personName: 'a', hostname: 'h', hubUrl: 'h', secret: 's', sharedDir: '/x' });
  for (const key of Object.keys(env)) {
    assert.ok(documented.includes(key), `${key} is not documented`);
    assert.ok(agentSource.includes(`process.env.${key}`) || agentSource.includes(`env.${key}`), `${key} is not read by the agent`);
  }
});

test('formatEnvFile round-trips through dotenv, quoting only when needed', () => {
  const env = {
    A: 'plain-value_1.2:3@x,y+z',
    B: 'has space #hash',
    C: "it's",
    D: 'C:\\Users\\Arun K\\AppData\\Local\\TokenMonitorAgent\\state'
  };
  const text = formatEnvFile(env, { comment: 'line one\nline two' });
  assert.match(text, /^# line one\n# line two\n/);
  assert.match(text, /^A=plain-value_1\.2:3@x,y\+z$/m);
  assert.deepEqual(dotenv.parse(text), env);
  assert.throws(() => formatEnvValue('a\nb'), /line breaks/);
  assert.throws(() => formatEnvValue(`'"`), /quote/);
});

async function startOrgHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-agentdefaults-'));
  const orgHub = createOrgHub({
    port: 0, host: '127.0.0.1', secret: 'hub-secret', adminPassword: 'pw',
    dataFile: path.join(dir, 'devices.json'), orgDataFile: path.join(dir, 'org.json'),
    logger: { log() {}, warn() {}, error() {} }
  });
  await orgHub.start();
  t.after(async () => {
    await orgHub.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${orgHub.hub.server.address().port}`;
}

test('checkHub reports reachability, secret and org hub', async (t) => {
  const hubUrl = await startOrgHub(t);
  assert.deepEqual(await checkHub({ hubUrl, secret: 'hub-secret' }), {
    ok: true, reachable: true, authorized: true, orgHub: true, message: 'Hub reachable and secret accepted'
  });
  const wrong = await checkHub({ hubUrl, secret: 'nope' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.authorized, false);
  assert.equal(wrong.reachable, true);
});

test('checkHub never throws when the hub is down', async () => {
  const result = await checkHub({
    hubUrl: 'http://127.0.0.1:1', secret: 's',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }
  });
  assert.equal(result.ok, false);
  assert.equal(result.reachable, false);
  assert.match(result.message, /ECONNREFUSED/);
});

test('CLI write creates the env file, keeps the old secret on reinstall, never prints it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-agentenv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'app', '.env');
  let printed = '';
  const stdout = (text) => { printed += text; };

  const args = ['write', '--person', 'Arun K', '--hub', '192.168.1.10', '--hostname', 'ARUN-PC', '--out', out];
  assert.equal(await main(args, { env: { TOKEN_MONITOR_SECRET: 'first-secret' }, stdout }), 0);
  assert.deepEqual(JSON.parse(printed), { out, deviceId: 'arun-k@ARUN-PC', hubUrl: 'http://192.168.1.10:17321' });
  assert.equal(printed.includes('first-secret'), false);
  const parsed = dotenv.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(parsed.TOKEN_MONITOR_SECRET, 'first-secret');
  for (const [key, value] of Object.entries(ORG_AGENT_FIXED_ENV)) assert.equal(parsed[key], value);
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);

  printed = '';
  const rename = ['write', '--person', 'Arun Kumar', '--hub', '192.168.1.11', '--hostname', 'ARUN-PC', '--out', out];
  assert.equal(await main(rename, { env: {}, stdout }), 0);
  const updated = dotenv.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(updated.TOKEN_MONITOR_SECRET, 'first-secret');
  assert.equal(updated.TOKEN_MONITOR_DEVICE_ID, 'arun-kumar@ARUN-PC');
  assert.equal(updated.TOKEN_MONITOR_HUB_URL, 'http://192.168.1.11:17321');
});

test('CLI write without any secret fails and writes nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-agentenv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, '.env');
  await assert.rejects(main(['write', '--person', 'A', '--hub', 'h', '--out', out], { env: {}, stdout() {} }), /secret/);
  assert.equal(fs.existsSync(out), false);
});

test('CLI check and preview', async (t) => {
  const hubUrl = await startOrgHub(t);
  let printed = '';
  const stdout = (text) => { printed += text; };
  assert.equal(await main(['check', '--hub', hubUrl], { env: { TOKEN_MONITOR_SECRET: 'hub-secret' }, stdout }), 0);
  assert.equal(JSON.parse(printed).ok, true);
  printed = '';
  assert.equal(await main(['check', '--hub', hubUrl], { env: { TOKEN_MONITOR_SECRET: 'bad' }, stdout }), 3);
  // --env: the reinstall path checks with the hub and secret saved on disk.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-org-agentcheck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, formatEnvFile({ TOKEN_MONITOR_HUB_URL: hubUrl, TOKEN_MONITOR_SECRET: 'hub-secret' }));
  printed = '';
  assert.equal(await main(['check', '--env', envFile], { env: {}, stdout }), 0);
  assert.equal(JSON.parse(printed).authorized, true);
  printed = '';
  assert.equal(await main(['preview', '--person', 'Bala', '--hostname', 'B-PC'], { env: {}, stdout }), 0);
  assert.equal(JSON.parse(printed).deviceId, 'bala@B-PC');
  printed = '';
  assert.equal(await main(['bogus'], { env: {}, stdout }), 2);
  assert.match(printed, /Usage:/);
});
