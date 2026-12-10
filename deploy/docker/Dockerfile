# Token Monitor org hub (docs/org/install.md). Build from the repository root:
#   docker compose -f deploy/docker/compose.yaml up -d --build
# The hub needs no tokscale binary and never downloads one; npm only installs
# the production dependencies from the lockfile.
FROM node:22.24.0-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY src/hub src/hub
COPY src/shared src/shared
COPY src/org src/org

# All hub state lives on the /data volume.
ENV TOKEN_MONITOR_HOST=0.0.0.0 \
    TOKEN_MONITOR_PORT=17321 \
    TOKEN_MONITOR_DATA_FILE=/data/devices.json \
    TOKEN_MONITOR_ORG_DATA_FILE=/data/org.json \
    TOKEN_MONITOR_ORG_HISTORY_FILE=/data/org-history.json \
    TOKEN_MONITOR_ORG_CREDENTIALS_FILE=/data/org-credentials.json
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node

EXPOSE 17321
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:17321/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Same as `npm run org:hub`, without npm in between so SIGTERM reaches the hub
# and it saves before the container stops.
CMD ["node", "src/org/server.js"]
