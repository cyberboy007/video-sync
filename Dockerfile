# Stage 1: Build lightweight React + Vite static bundle
FROM node:24-alpine AS client-builder
WORKDIR /app/client
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
RUN npm run build

# Stage 2: Install only server runtime dependencies (ws + pg)
FROM node:24-alpine AS server-deps
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Stage 3: Minimal production runtime (pure JS, zero native builds)
FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3433 \
    HOST=0.0.0.0 \
    STATIC_DIR=/app/client/dist

COPY --from=server-deps /app/server/node_modules ./server/node_modules
COPY server/package.json server/index.js ./server/
COPY server/src ./server/src
COPY --from=client-builder /app/client/dist ./client/dist

RUN chown -R node:node /app

USER node

EXPOSE 3433

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3433) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
