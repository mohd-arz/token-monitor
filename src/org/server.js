// @ts-check
'use strict';

const path = require('node:path');
const { createHub } = require('../hub/server');
const { loadDotEnv, parseArgs, projectRoot } = require('../shared/config');
const { DEFAULT_STALE_AFTER_MS } = require('../shared/syncUploadInterval');
const { createOrgExtension } = require('./extension');

/**
 * The org hub: the upstream Node hub plus the /admin extension (D7, D11).
 * @param {{
 *   port?: number, host?: string, secret: string, adminPassword: string,
 *   staleAfterMs?: number, dataFile?: string, orgDataFile?: string, orgCredentialsFile?: string,
 *   persistIntervalMs?: number, sessionHours?: number, logger?: Console
 * }} options
 */
function createOrgHub({
  port = 17321,
  host = '0.0.0.0',
  secret,
  adminPassword,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
  dataFile = path.join(projectRoot(), 'data', 'devices.json'),
  orgDataFile = path.join(projectRoot(), 'data', 'org.json'),
  orgCredentialsFile = path.join(path.dirname(orgDataFile), 'org-credentials.json'),
  persistIntervalMs = 0,
  sessionHours = 12,
  logger = console
}) {
  if (!secret) throw new Error('TOKEN_MONITOR_SECRET is required: agents on other PCs cannot reach a hub without one');
  if (!adminPassword) throw new Error('TOKEN_MONITOR_ADMIN_PASSWORD is required for the /admin dashboard');

  /** @type {ReturnType<typeof createOrgExtension> | null} */
  let org = null;
  const hub = createHub(/** @type {any} */ ({
    port, host, secret, staleAfterMs, dataFile, persistIntervalMs, logger,
    deployment: 'org',
    requestHandlers: /** @type {any} */ ([
      /** @type {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, url: URL) => Promise<boolean>} */
      (req, res, url) => (org ? org.handle(req, res, url) : Promise.resolve(false))
    ])
  }));
  org = createOrgExtension({
    getDevices: hub.getDevices, staleAfterMs, deviceSecret: secret, adminPassword, orgDataFile, orgCredentialsFile, sessionHours, logger
  });
  const extension = org;

  return {
    hub,
    org: extension,
    async start() {
      await hub.start();
      extension.start();
    },
    async stop() {
      extension.stop();
      await hub.stop();
    }
  };
}

if (require.main === module) {
  loadDotEnv();
  const args = /** @type {Record<string, any>} */ (parseArgs(process.argv.slice(2)));
  const env = process.env;
  const root = projectRoot();
  const options = {
    port: Number(args.port || env.TOKEN_MONITOR_PORT || 17321),
    host: String(args.host || env.TOKEN_MONITOR_HOST || '0.0.0.0'),
    secret: String(args.secret || env.TOKEN_MONITOR_SECRET || '').trim(),
    adminPassword: String(env.TOKEN_MONITOR_ADMIN_PASSWORD || ''),
    staleAfterMs: Number(args.staleAfterMs || env.TOKEN_MONITOR_STALE_AFTER_MS || DEFAULT_STALE_AFTER_MS),
    persistIntervalMs: Number(args.persistIntervalMs ?? env.TOKEN_MONITOR_PERSIST_INTERVAL_MS ?? 0),
    dataFile: String(args.dataFile || env.TOKEN_MONITOR_DATA_FILE || path.join(root, 'data', 'devices.json')),
    orgDataFile: String(args.orgDataFile || env.TOKEN_MONITOR_ORG_DATA_FILE || path.join(root, 'data', 'org.json')),
    // Unset: beside the org data file (createOrgHub's default).
    orgCredentialsFile: env.TOKEN_MONITOR_ORG_CREDENTIALS_FILE ? String(env.TOKEN_MONITOR_ORG_CREDENTIALS_FILE) : undefined,
    sessionHours: Number(env.TOKEN_MONITOR_ADMIN_SESSION_HOURS || 12)
  };
  let orgHub;
  try {
    orgHub = createOrgHub(options);
  } catch (error) {
    console.error(`Org hub failed to start: ${/** @type {Error} */ (error).message}`);
    process.exit(1);
  }
  const running = orgHub;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      running.stop().catch((error) => {
        console.error(`Org hub failed to stop: ${error.message}`);
        process.exitCode = 1;
      });
    });
  }
  running.start().then(() => {
    const address = running.hub.server.address();
    const listenPort = address && typeof address === 'object' ? address.port : options.port;
    console.log(`Token Monitor org hub listening on http://${running.hub.bindHost}:${listenPort}`);
    console.log(`Manager dashboard: http://<this-machine>:${listenPort}/admin`);
    console.log(`Device data: ${options.dataFile}`);
    console.log(`Org data: ${options.orgDataFile}`);
  }).catch((error) => {
    console.error(`Org hub failed to start: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { createOrgHub };
