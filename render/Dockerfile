# One container for Render's free plan: Caddy serves the web app and forwards /api and /ws to
# a single server instance in the same container. Build from the repository root:
#   docker build -f render/Dockerfile .
# The deploy repository's compose file runs the two parts apart (apps/*/Dockerfile).

FROM node:24-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/board/package.json packages/board/
COPY packages/protocol/package.json packages/protocol/
COPY apps/web/package.json apps/web/
COPY apps/server/package.json apps/server/
RUN npm ci
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/web apps/web
RUN npm run build -w @trama/web

FROM node:24-alpine
COPY --from=caddy:2-alpine /usr/bin/caddy /usr/bin/caddy
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/board/package.json packages/board/
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/
RUN npm ci --omit=dev --workspace @trama/server && npm cache clean --force
COPY packages/board packages/board
COPY packages/protocol packages/protocol
COPY apps/server/src apps/server/src
COPY apps/server/migrations apps/server/migrations
COPY --from=web /app/apps/web/dist /srv
COPY render/Caddyfile /etc/caddy/Caddyfile
COPY render/start.sh /start.sh
USER node
# Render sets PORT; Caddy listens on it.
ENV PORT=10000
EXPOSE 10000
CMD ["sh", "/start.sh"]
