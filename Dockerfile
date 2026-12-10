# syntax=docker/dockerfile:1.7
# Multi-stage build for every service in the monorepo. Select a service with `--target`:
#   api-gateway | orchestrator-worker | sandbox-runner
ARG NODE_IMAGE=node:22-alpine

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS build
RUN corepack enable && corepack prepare pnpm@12.26.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json tsconfig.json ./
# Manifests first: a source-only change reuses the dependency layer instead of re-downloading.
COPY packages/shared/package.json packages/shared/
COPY packages/vault/package.json packages/vault/
COPY packages/expression-engine/package.json packages/expression-engine/
COPY packages/sandbox-protocol/package.json packages/sandbox-protocol/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY packages/orchestrator/package.json packages/orchestrator/
COPY apps/sandbox-runner/package.json apps/sandbox-runner/
COPY apps/worker/package.json apps/worker/
COPY apps/api-gateway/package.json apps/api-gateway/
# The pnpm store lives in a BuildKit cache mount, so even a lockfile change only fetches what is new.
RUN --mount=type=cache,id=otonom-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY packages ./packages
COPY apps ./apps
RUN pnpm build
# Drop dev dependencies and sources: the runtime image only carries compiled output.
RUN --mount=type=cache,id=otonom-pnpm-store,target=/pnpm/store \
    pnpm install --prod --frozen-lockfile --offline --store-dir /pnpm/store \
 && find packages apps -type d -name src -prune -exec rm -rf {} + \
 && find packages apps -name "*.tsbuildinfo" -delete

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache tini \
 && mkdir -p /run/sandbox /run/vault \
 && chown node:node /run/sandbox /run/vault
COPY --from=build --chown=root:root /app /app
COPY --chown=root:root migrations ./migrations
USER node
ENTRYPOINT ["/sbin/tini", "--"]

# ---------------------------------------------------------------------------------------------
FROM runtime AS api-gateway
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.GATEWAY_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/api-gateway/dist/index.js"]

FROM runtime AS orchestrator-worker
CMD ["node", "apps/worker/dist/index.js"]

FROM runtime AS sandbox-runner
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD ["test", "-S", "/run/sandbox/sandbox.sock"]
CMD ["node", "apps/sandbox-runner/dist/index.js"]
