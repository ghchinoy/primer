# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Copy package manifests first for layer caching
COPY package.json package-lock.json ./

# Install dependencies cleanly from lockfile
RUN npm ci --no-audit --no-fund

# Copy application source
COPY . .

# Build Next.js production bundle (secrets are injected at runtime, not build time)
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# -----------------------------------------------------------------------------
# Production runner stage
# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV HOSTNAME=0.0.0.0
ENV PORT=8080
ENV STORAGE_ROOT_PATH=/app/storage

# Copy built application and production dependencies from builder
COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/src ./src
COPY --from=builder --chown=node:node /app/server.ts ./server.ts
COPY --from=builder --chown=node:node /app/next.config.mjs /app/next.config.ts ./
COPY --from=builder --chown=node:node /app/tsconfig.json /app/tsconfig.base.json /app/tsconfig.server.json ./

# Create default storage mount point owned by non-root user
RUN mkdir -p /app/storage && chown -R node:node /app/storage

USER node

EXPOSE 8080

CMD ["npm", "run", "start:production"]
