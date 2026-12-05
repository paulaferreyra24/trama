# Build from the repository root: docker build -f apps/server/Dockerfile .
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/board/package.json packages/board/
COPY packages/protocol/package.json packages/protocol/
COPY apps/server/package.json apps/server/
RUN npm ci --omit=dev --workspace @trama/server && npm cache clean --force
# Node runs the TypeScript sources directly (ADR-0001); there is no build step.
COPY packages/board packages/board
COPY packages/protocol packages/protocol
COPY apps/server/src apps/server/src
COPY apps/server/migrations apps/server/migrations
USER node
EXPOSE 4000
# Needs DATABASE_URL; set TRUST_PROXY=true behind the web container's proxy. Migrations
# run at start, under an advisory lock, so several instances can start together.
ENV HOST=0.0.0.0 PORT=4000
CMD ["node", "apps/server/src/main.ts"]
