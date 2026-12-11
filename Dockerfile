# Multi-stage, multi-arch (linux/arm64 & linux/amd64) build for Mini-Render
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN npm ci

FROM deps AS frontend-build
COPY frontend ./frontend
RUN npm run build --workspace=frontend

FROM deps AS backend-build
COPY backend ./backend
RUN npm run build --workspace=backend

FROM node:24-bookworm-slim AS prod-deps
WORKDIR /app
COPY package.json package-lock.json* ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN npm ci --omit=dev --workspace=backend

FROM node:24-bookworm-slim AS runtime
WORKDIR /app

# Install git, ca-certificates, curl, gnupg and PostgreSQL 16 client (matching postgres:16-alpine)
RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    curl \
    gnupg \
    && install -d -m 0755 /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-16 \
    && pg_dump --version | grep -q ' 16\.' \
    && psql --version | grep -q ' 16\.' \
    && rm -rf /var/lib/apt/lists/*

# Copy static Docker CLI (multi-arch) so Mini-Render can execute `docker build`
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/package.json ./package.json
COPY --from=backend-build /app/backend/package.json ./backend/package.json
COPY --from=backend-build /app/backend/dist ./backend/dist
COPY --from=frontend-build /app/frontend/dist ./frontend/dist

RUN mkdir -p /data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "backend/dist/index.js"]
