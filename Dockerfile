# Stage 1: Build lightweight React + Vite static bundle
FROM node:24-alpine AS client-builder
WORKDIR /app/client
COPY client/package.json ./
RUN npm install --no-audit --no-fund
COPY client/ ./
RUN npm run build

# Stage 2: Install only the single server dependency (ws)
FROM node:24-alpine AS server-deps
WORKDIR /app/server
COPY server/package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Stage 3: Minimal production runtime (built-in node:sqlite, zero native builds)
FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DB_PATH=/data/videosync.db \
    STATIC_DIR=/app/client/dist

COPY --from=server-deps /app/server/node_modules ./server/node_modules
COPY server/package.json server/*.js ./server/
COPY --from=client-builder /app/client/dist ./client/dist

RUN mkdir -p /data && chown -R node:node /data /app

USER node

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
