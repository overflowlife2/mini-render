import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './utils/logger';

export const DEFAULT_CADDY_ADMIN_URL = 'unix:///var/run/caddy/admin.sock';

export function resolveCaddyAdminUrl(
  rawUrl: string | undefined,
  hasUnixSocketDir: boolean,
): string {
  const clean = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return DEFAULT_CADDY_ADMIN_URL;
  if (clean === 'http://caddy:2019' && hasUnixSocketDir) {
    logger.warn(
      `Legacy CADDY_ADMIN_URL="${clean}" detected alongside /var/run/caddy; migrating to ${DEFAULT_CADDY_ADMIN_URL}.`,
    );
    return DEFAULT_CADDY_ADMIN_URL;
  }
  return clean;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  dataDir: string;
  masterKey: string;
  jwtSecret: string;
  setupToken: string;
  dockerSocket: string;
  dockerNetwork: string;
  buildConcurrency: number;
  caddyAdminUrl: string;
  pgAdminHost: string;
  pgAdminPort: number;
  pgAdminUser: string;
  pgAdminPassword: string;
  pgExternalHost: string;
  pgExternalPort: number;
  redisHost: string;
  redisPort: number;
  redisPassword: string;
  demoMode: boolean;
}

const fallbackKeys = {
  masterKey: crypto.randomBytes(32).toString('hex'),
  jwtSecret: crypto.randomBytes(32).toString('hex'),
};

export function isPlaceholder(val: string | undefined): boolean {
  if (!val || val.trim() === '') return true;
  return val.startsWith('change-me-');
}

export function resolveSetupTokenValue(rawToken: string | undefined): string {
  if (!rawToken) return '';
  const trimmed = rawToken.trim();
  if (trimmed === '' || trimmed.startsWith('change-me-')) return '';
  return trimmed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  let masterKey = env.MASTER_KEY || '';
  if (isPlaceholder(masterKey)) {
    if (isProd && env.DEMO_MODE !== 'true') {
      logger.warn('MASTER_KEY is missing or placeholder; using ephemeral fallback key (secrets will not survive restart!).');
    } else if (!isProd) {
      logger.warn('MASTER_KEY not configured; using ephemeral development fallback key.');
    }
    masterKey = fallbackKeys.masterKey;
  }

  let jwtSecret = env.JWT_SECRET || '';
  if (isPlaceholder(jwtSecret)) {
    if (isProd && env.DEMO_MODE !== 'true') {
      logger.warn('JWT_SECRET is missing or placeholder; using ephemeral fallback key.');
    } else if (!isProd) {
      logger.warn('JWT_SECRET not configured; using ephemeral development fallback key.');
    }
    jwtSecret = fallbackKeys.jwtSecret;
  }

  const dataDir = path.resolve(env.DATA_DIR || path.join(process.cwd(), 'data'));

  return {
    port: Number(env.PORT || 3000),
    nodeEnv,
    dataDir,
    masterKey,
    jwtSecret,
    setupToken: resolveSetupTokenValue(env.SETUP_TOKEN),
    dockerSocket: env.DOCKER_SOCKET || '/var/run/docker.sock',
    dockerNetwork: env.DOCKER_NETWORK || 'mini-render-net',
    buildConcurrency: Math.max(1, Number(env.BUILD_CONCURRENCY || 1)),
    caddyAdminUrl: resolveCaddyAdminUrl(env.CADDY_ADMIN_URL, fs.existsSync('/var/run/caddy')),
    pgAdminHost: env.PG_ADMIN_HOST || 'postgres',
    pgAdminPort: Number(env.PG_ADMIN_PORT || 5432),
    pgAdminUser: env.PG_ADMIN_USER || 'postgres',
    pgAdminPassword: env.PG_ADMIN_PASSWORD || 'postgres',
    pgExternalHost: env.PG_EXTERNAL_HOST || '',
    pgExternalPort: Number(env.PG_EXTERNAL_PORT || 5432),
    redisHost: env.REDIS_HOST || 'redis',
    redisPort: Number(env.REDIS_PORT || 6379),
    redisPassword: env.REDIS_PASSWORD || '',
    demoMode: env.DEMO_MODE === 'true',
  };
}
