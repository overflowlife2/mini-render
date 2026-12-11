import fs from 'node:fs';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { ZodError } from 'zod';
import type { AppConfig } from './config';
import { openDatabase, type SqliteDb } from './db/sqlite';
import { AuthService } from './services/authService';
import { SettingsService } from './services/settingsService';
import {
  MockDockerDriver,
  RealDockerDriver,
  type IDockerDriver,
} from './services/dockerService';
import { CaddyService, type FetchLike } from './services/caddyService';
import { DdnsService, type DdnsFetchLike } from './services/ddnsService';
import { DiscoveryService } from './services/discoveryService';
import { AppService } from './services/appService';
import { DeployService } from './services/deployService';
import { CronService } from './services/cronService';
import {
  MockPostgresAdminDriver,
  PostgresService,
  RealPostgresAdminDriver,
  type IPostgresAdminDriver,
} from './services/postgresService';
import {
  MockRedisAdminDriver,
  RedisService,
  RealRedisAdminDriver,
  type IRedisAdminDriver,
} from './services/redisService';
import { createAuthMiddleware } from './middleware/authMiddleware';
import { createAuthRoutes } from './routes/authRoutes';
import { createDashboardRouter, createHealthRouter } from './routes/dashboardRoutes';
import { createAppRoutes } from './routes/appRoutes';
import { createDiscoveryRoutes } from './routes/discoveryRoutes';
import { createWebhookRoutes, type RequestWithRawBody } from './routes/webhookRoutes';
import { createDatabaseRoutes } from './routes/databaseRoutes';
import { createSettingsRoutes } from './routes/settingsRoutes';
import { SystemContainerWatcher } from './services/systemWatcher';
import { seedDemoData } from './demoSeeder';
import { logger } from './utils/logger';

export interface MiniRenderContext {
  app: Express;
  config: AppConfig;
  db: SqliteDb;
  authService: AuthService;
  settingsService: SettingsService;
  dockerService: IDockerDriver;
  caddyService: CaddyService;
  ddnsService: DdnsService;
  discoveryService: DiscoveryService;
  appService: AppService;
  deployService: DeployService;
  cronService: CronService;
  postgresService: PostgresService;
  redisService: RedisService;
  startSchedulers: () => Promise<void>;
  shutdown: () => void;
}

export interface CreateAppOverrides {
  dbPath?: string;
  dockerDriver?: IDockerDriver;
  pgDriver?: IPostgresAdminDriver;
  redisDriver?: IRedisAdminDriver;
  caddyFetcher?: FetchLike;
  ddnsFetcher?: DdnsFetchLike;
  frontendDistDir?: string;
}

export async function createMiniRenderApp(
  config: AppConfig,
  overrides: CreateAppOverrides = {},
): Promise<MiniRenderContext> {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const dbPath = overrides.dbPath || path.join(config.dataDir, 'mini-render.sqlite');
  const db = openDatabase(dbPath);

  const setupTokenFilePath = path.join(config.dataDir, 'setup-token');
  const authService = new AuthService(db, config.jwtSecret, {
    setupToken: config.setupToken,
    setupTokenFilePath,
    requireSetupToken: !config.demoMode || Boolean(config.setupToken),
  });
  if (!authService.hasAdmin() && authService.requiresSetupToken()) {
    const tokenSource = authService.getSetupTokenSource();
    if (tokenSource.source === 'env') {
      logger.info(
        'Initial admin setup is protected by SETUP_TOKEN from environment (.env). Use that token to register the first admin.',
      );
    } else if (tokenSource.source === 'file' && tokenSource.filePath) {
      logger.info(
        `Initial admin setup is protected by a one-time setup token written to "${tokenSource.filePath}" (e.g. cat ./data/setup-token).`,
      );
    }
  }
  const settingsService = new SettingsService(db, config.masterKey);

  let dockerService: IDockerDriver;
  if (overrides.dockerDriver) {
    dockerService = overrides.dockerDriver;
  } else if (config.demoMode) {
    dockerService = new MockDockerDriver();
  } else {
    const realDocker = new RealDockerDriver(config.dockerSocket);
    const reachable = await realDocker.ping();
    if (reachable) {
      dockerService = realDocker;
    } else {
      logger.warn(
        `Docker daemon not reachable at "${config.dockerSocket}". Falling back to mock driver (set DEMO_MODE=true for full demo seed).`,
      );
      dockerService = new MockDockerDriver();
    }
  }

  let pgDriver: IPostgresAdminDriver;
  if (overrides.pgDriver) {
    pgDriver = overrides.pgDriver;
  } else if (config.demoMode || dockerService.isMock) {
    pgDriver = new MockPostgresAdminDriver();
  } else {
    pgDriver = new RealPostgresAdminDriver({
      host: config.pgAdminHost,
      port: config.pgAdminPort,
      user: config.pgAdminUser,
      password: config.pgAdminPassword,
    });
  }

  let redisDriver: IRedisAdminDriver;
  if (overrides.redisDriver) {
    redisDriver = overrides.redisDriver;
  } else if (config.demoMode || dockerService.isMock) {
    redisDriver = new MockRedisAdminDriver();
  } else {
    redisDriver = new RealRedisAdminDriver(
      config.redisHost,
      config.redisPort,
      config.redisPassword,
    );
  }

  const caddyFetcher: FetchLike | undefined =
    overrides.caddyFetcher ||
    (config.demoMode || dockerService.isMock
      ? async () => ({ ok: true, status: 200, text: async () => '' })
      : undefined);

  const caddyService = new CaddyService(
    db,
    settingsService,
    dockerService,
    config.caddyAdminUrl,
    caddyFetcher,
  );
  const ddnsService = new DdnsService(
    db,
    settingsService,
    caddyService,
    overrides.ddnsFetcher,
    config.demoMode,
  );
  const discoveryService = new DiscoveryService(
    db,
    dockerService,
    settingsService,
    caddyService,
    config.dockerNetwork,
  );
  const appService = new AppService(db, config.masterKey, dockerService, caddyService);
  const deployService = new DeployService(
    db,
    appService,
    dockerService,
    caddyService,
    settingsService,
    config.dataDir,
    config.dockerNetwork,
    config.buildConcurrency,
    config.demoMode,
  );
  const cronService = new CronService(db, appService, dockerService, config.dockerNetwork);
  const postgresService = new PostgresService(
    db,
    config.masterKey,
    pgDriver,
    config.pgAdminHost,
    config.pgAdminPort,
    config.dataDir,
    settingsService,
    appService,
    deployService,
  );
  const redisService = new RedisService(
    db,
    config.masterKey,
    redisDriver,
    config.redisHost,
    config.redisPort,
    appService,
    deployService,
  );

  cronService.setBackupHandler(async (databaseId) => {
    await postgresService.createBackup(databaseId);
  });

  if (config.demoMode && dockerService instanceof MockDockerDriver && pgDriver instanceof MockPostgresAdminDriver) {
    await seedDemoData({
      settingsService,
      appService,
      deployService,
      discoveryService,
      postgresService,
      redisService,
      caddyService,
      dockerDriver: dockerService,
      pgDriver,
    });
  }

  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as RequestWithRawBody).rawBody = buf;
      },
    }),
  );

  // Public routes
  app.use('/api', createHealthRouter({ dockerService, demoMode: config.demoMode }));
  app.use('/api/auth', createAuthRoutes(authService, db, config.nodeEnv === 'production'));
  app.use('/api', createWebhookRoutes(deployService, db));

  // Protected API routes
  const requireAuth = createAuthMiddleware(authService);
  app.use(
    '/api',
    requireAuth,
    createDashboardRouter({
      db,
      dockerService,
      caddyService,
      postgresService,
      redisService,
      appService,
      deployService,
      discoveryService,
      settingsService,
      demoMode: config.demoMode,
    }),
  );
  app.use(
    '/api',
    requireAuth,
    createAppRoutes({
      db,
      appService,
      deployService,
      cronService,
      dockerService,
      settingsService,
    }),
  );
  app.use(
    '/api',
    requireAuth,
    createDiscoveryRoutes({
      db,
      discoveryService,
      settingsService,
      appService,
      deployService,
    }),
  );
  app.use(
    '/api',
    requireAuth,
    createDatabaseRoutes({
      db,
      postgresService,
      redisService,
    }),
  );
  app.use(
    '/api',
    requireAuth,
    createSettingsRoutes({
      db,
      settingsService,
      ddnsService,
      caddyService,
    }),
  );

  // API 404 handler
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Serve built frontend static assets if available
  const candidateFrontendDirs = [
    overrides.frontendDistDir,
    path.resolve(__dirname, '../../frontend/dist'),
    path.resolve(process.cwd(), 'frontend/dist'),
  ].filter((p): p is string => Boolean(p));

  const frontendDist = candidateFrontendDirs.find((dir) =>
    fs.existsSync(path.join(dir, 'index.html')),
  );

  if (frontendDist) {
    app.use(express.static(frontendDist));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) {
        next();
        return;
      }
      res.sendFile(path.join(frontendDist, 'index.html'));
    });
  }

  // Global error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: 'Validation error',
        details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    const status = message.toLowerCase().includes('not found') ? 404 : 400;
    if (status >= 500) {
      logger.error('Unhandled request error', { error: message });
    }
    res.status(status).json({ error: message });
  });

  const retryAttempts = config.demoMode || dockerService.isMock ? 1 : 10;
  const systemWatcher = new SystemContainerWatcher({
    dockerService,
    onCaddyRestart: async () => {
      logger.info('Detected mini-render-caddy start event; resyncing Caddy routes');
      await caddyService.syncWithRetry(retryAttempts, 1000);
    },
    onRedisRestart: async () => {
      logger.info('Detected mini-render-redis start event; reconciling Redis ACL users');
      await redisService.reconcileUsersWithRetry(retryAttempts, 1000);
    },
  });

  const startSchedulers = async () => {
    try {
      await dockerService.ensureNetwork(config.dockerNetwork);
    } catch (err) {
      logger.warn('Failed to ensure Docker network on startup', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await discoveryService.startWatcher();
    await systemWatcher.start();
    await caddyService.syncWithRetry(retryAttempts, 1000);
    await redisService.reconcileUsersWithRetry(retryAttempts, 1000);
    ddnsService.startScheduler();
    deployService.startGitPoller();
    cronService.start();
  };

  const shutdown = () => {
    systemWatcher.stop();
    discoveryService.stopWatcher();
    ddnsService.stopScheduler();
    deployService.stopGitPoller();
    cronService.stop();
    try {
      db.close();
    } catch {
      // Ignore if already closed
    }
  };

  return {
    app,
    config,
    db,
    authService,
    settingsService,
    dockerService,
    caddyService,
    ddnsService,
    discoveryService,
    appService,
    deployService,
    cronService,
    postgresService,
    redisService,
    startSchedulers,
    shutdown,
  };
}
