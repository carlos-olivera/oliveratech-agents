# syntax=docker/dockerfile:1
# oliveratech-agents worker image. Build: docker build -t oliveratech-agents .
# Runtime: compiled JS only (no tsx, no dev dependencies), non-root user, state in /data (mount a volume).

ARG NODE_IMAGE=node:20.19-bookworm-slim

# ---- build: full install, compile TypeScript to dist/ ------------------------------------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.6 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# ---- runtime: production dependencies + dist/ -------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    OT_DATA_DIR=/data \
    PORT=8080
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.6 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts && pnpm store prune
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "dist/cli/worker.js"]
