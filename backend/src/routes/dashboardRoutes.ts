import { Router } from 'express';
import type { SqliteDb } from '../db/sqlite';
import type { IDockerDriver } from '../services/dockerService';
import type { CaddyService } from '../services/caddyService';
import type { PostgresService } from '../services/postgresService';
import type { RedisService } from '../services/redisService';
import type { AppService } from '../services/appService';
import type { DeployService } from '../services/deployService';
import type { DiscoveryService } from '../services/discoveryService';
import type { SettingsService } from '../services/settingsService';
import type { AuthenticatedRequest } from '../middleware/authMiddleware';

export interface DashboardDeps {
  db: SqliteDb;
  dockerService: IDockerDriver;
  caddyService: CaddyService;
  postgresService: PostgresService;
  redisService: RedisService;
  appService: AppService;
  deployService: DeployService;
  discoveryService: DiscoveryService;
  settingsService: SettingsService;
  demoMode: boolean;
}

export function createHealthRouter(deps: Pick<DashboardDeps, 'dockerService' | 'demoMode'>): Router {
  const router = Router();
  router.get('/health', async (_req, res) => {
    const dockerOk = await deps.dockerService.ping();
    res.json({
      status: 'ok',
      demoMode: deps.demoMode,
      dockerConnected: dockerOk,
      timestamp: new Date().toISOString(),
    });
  });
  return router;
}

export function createDashboardRouter(deps: DashboardDeps): Router {
  const router = Router();

  router.get('/dashboard', async (_req: AuthenticatedRequest, res, next) => {
    try {
      const [dockerOk, pgOk, redisOk] = await Promise.all([
        deps.dockerService.ping(),
        deps.postgresService.ping(),
        deps.redisService.ping(),
      ]);

      const apps = deps.appService.listApps();
      const discovered = deps.discoveryService.listDiscovered();
      const databases = deps.postgresService.listDatabases();
      const settings = deps.settingsService.getMasked();
      const caddyStatus = deps.caddyService.getStatus();
      const recentDeployments = deps.deployService.listRecentDeployments(10);

      const auditLogs = deps.db
        .prepare('SELECT id, actor, action, target, detail, created_at FROM audit_logs ORDER BY created_at DESC LIMIT 15')
        .all() as Array<{
        id: string;
        actor: string;
        action: string;
        target: string;
        detail: string;
        created_at: string;
      }>;

      res.json({
        demoMode: deps.demoMode,
        health: {
          docker: dockerOk ? 'online' : 'offline',
          postgres: pgOk ? 'online' : 'offline',
          redis: redisOk ? 'online' : 'offline',
          caddy: caddyStatus.lastSyncStatus,
          caddyError: caddyStatus.lastError,
          caddyRouteCount: caddyStatus.routeCount,
        },
        counts: {
          totalApps: apps.length,
          runningApps: apps.filter((a) => a.status === 'running' || a.status === 'scheduled').length,
          discoveredTotal: discovered.length,
          discoveredExposed: discovered.filter((d) => d.exposed).length,
          databasesTotal: databases.length,
        },
        settings,
        apps,
        recentDeployments,
        auditLogs: auditLogs.map((l) => ({
          id: l.id,
          actor: l.actor,
          action: l.action,
          target: l.target,
          detail: l.detail,
          createdAt: l.created_at,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
