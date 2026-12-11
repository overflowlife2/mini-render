import path from 'node:path';
import crypto from 'node:crypto';
import { logger } from './utils/logger';

export interface AppConfig {
  port: number;
  nodeEnv: string;
  dataDir: string;
  masterKey: string;
  jwtSecret: string;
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

function isPlaceholder(val: string | undefined): boolean {
  if (!val || val.trim() === '') return true;
  return val.startsWith('change-me-');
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
    dockerSocket: env.DOCKER_SOCKET || '/var/run/docker.sock',
    dockerNetwork: env.DOCKER_NETWORK || 'mini-render-net',
    buildConcurrency: Math.max(1, Number(env.BUILD_CONCURRENCY || 1)),
    caddyAdminUrl: (env.CADDY_ADMIN_URL || 'unix:///var/run/caddy/admin.sock').replace(/\/+$/, ''),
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
