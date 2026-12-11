import { Router } from 'express';
import { z } from 'zod';
import type { AppService } from '../services/appService';
import type { DeployService } from '../services/deployService';
import type { CronService } from '../services/cronService';
import type { IDockerDriver } from '../services/dockerService';
import type { SettingsService } from '../services/settingsService';
import type { AuthenticatedRequest } from '../middleware/authMiddleware';
import { getNextRunDates, isValidCronExpression } from '../utils/cronParser';
import { recordAuditLog, type SqliteDb } from '../db/sqlite';

const createAppSchema = z.object({
  name: z.string().min(1).max(80),
  slug: z.string().optional(),
  serviceType: z.enum(['web', 'worker', 'cron']).optional(),
  sourceType: z.enum(['git', 'image']).optional(),
  repoUrl: z.string().optional(),
  branch: z.string().optional(),
  dockerfilePath: z.string().optional(),
  buildContext: z.string().optional(),
  dockerImage: z.string().optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  subdomain: z.string().optional(),
  customDomains: z.array(z.string()).optional(),
  healthcheckPath: z.string().optional(),
  memoryLimitMb: z.coerce.number().int().min(64).max(32768).optional(),
  cpuLimit: z.coerce.number().min(0.1).max(16).optional(),
  cronSchedule: z.string().optional(),
  autoDeploy: z.boolean().optional(),
  autoPollIntervalSec: z.coerce.number().int().min(0).max(86400).optional(),
  initialEnvText: z.string().optional(),
  deployImmediately: z.boolean().optional(),
});

const updateAppSchema = createAppSchema.partial().omit({ slug: true, initialEnvText: true, deployImmediately: true });

const envArraySchema = z.object({
  vars: z.array(
    z.object({
      key: z.string().min(1),
      value: z.string(),
      isSecret: z.boolean().optional(),
    }),
  ),
  saveAndRestart: z.boolean().optional(),
});

const envImportSchema = z.object({
  envText: z.string(),
  replaceExisting: z.boolean().optional(),
  saveAndRestart: z.boolean().optional(),
});

export interface AppRouteDeps {
  db: SqliteDb;
  appService: AppService;
  deployService: DeployService;
  cronService: CronService;
  dockerService: IDockerDriver;
  settingsService: SettingsService;
}

export function createAppRoutes(deps: AppRouteDeps): Router {
  const router = Router();

  const buildPublicUrl = (subdomain: string, customDomains: string[]): string | null => {
    const baseDomain = deps.settingsService.getAll().base_domain.trim();
    if (subdomain && baseDomain) return `https://${subdomain}.${baseDomain}`;
    if (customDomains.length > 0) return `https://${customDomains[0]}`;
    return null;
  };

  router.get('/apps', (_req, res) => {
    const apps = deps.appService.listApps().map((a) => ({
      ...a,
      publicUrl: a.serviceType === 'web' ? buildPublicUrl(a.subdomain, a.customDomains) : null,
    }));
    res.json({ apps });
  });

  router.post('/apps', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = createAppSchema.parse(req.body);
      const app = deps.appService.createApp(parsed);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.create', app.slug);

      let deployment = null;
      if (parsed.deployImmediately !== false) {
        deployment = await deps.deployService.triggerDeploy(app.id, {
          trigger: 'manual',
          commitMessage: 'Initial deployment',
        });
      }

      res.status(201).json({
        app: {
          ...app,
          publicUrl: app.serviceType === 'web' ? buildPublicUrl(app.subdomain, app.customDomains) : null,
        },
        deployment,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/apps/:id', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const app = deps.appService.getApp(id);
      if (!app) {
        res.status(404).json({ error: 'App not found' });
        return;
      }

      const stats = app.currentContainerId
        ? await deps.dockerService.getContainerStats(app.currentContainerId)
        : null;
      const deployments = deps.deployService.listDeployments(id, 20);
      const webhookSecret = deps.appService.getWebhookSecret(id);
      const nextCronRuns =
        app.serviceType === 'cron' && isValidCronExpression(app.cronSchedule)
          ? getNextRunDates(app.cronSchedule, 5).map((d) => d.toISOString())
          : [];

      res.json({
        app: {
          ...app,
          publicUrl: app.serviceType === 'web' ? buildPublicUrl(app.subdomain, app.customDomains) : null,
        },
        stats,
        deployments,
        webhookSecret,
        nextCronRuns,
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/apps/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = updateAppSchema.parse(req.body);
      const updated = await deps.appService.updateApp(id, parsed);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.update', updated.slug);
      res.json({
        app: {
          ...updated,
          publicUrl:
            updated.serviceType === 'web'
              ? buildPublicUrl(updated.subdomain, updated.customDomains)
              : null,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/apps/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const app = deps.appService.getApp(id);
      if (!app) {
        res.status(404).json({ error: 'App not found' });
        return;
      }
      await deps.appService.deleteApp(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.delete', app.slug);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/deploy', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const skipBuild = Boolean((req.body as { skipBuild?: boolean } | undefined)?.skipBuild);
      const deployment = await deps.deployService.triggerDeploy(id, {
        trigger: 'manual',
        skipBuild,
        commitMessage: 'Manual deploy from dashboard',
      });
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.deploy', id);
      res.status(202).json({ deployment });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/start', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const app = await deps.deployService.startApp(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.start', app.slug);
      res.json({ app });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/stop', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const app = await deps.deployService.stopApp(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.stop', app.slug);
      res.json({ app });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/restart', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const app = await deps.deployService.restartApp(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.restart', app.slug);
      res.json({ app });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/rollback', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const body = z.object({ deploymentId: z.string().min(1) }).parse(req.body);
      const deployment = await deps.deployService.rollback(id, body.deploymentId);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.rollback', id, body.deploymentId);
      res.status(202).json({ deployment });
    } catch (err) {
      next(err);
    }
  });

  router.get('/apps/:id/deployments', (req, res) => {
    const id = String(req.params.id);
    const deployments = deps.deployService.listDeployments(id, 30);
    res.json({ deployments });
  });

  router.get('/deployments/:deployId', (req, res) => {
    const dep = deps.deployService.getDeployment(String(req.params.deployId));
    if (!dep) {
      res.status(404).json({ error: 'Deployment not found' });
      return;
    }
    res.json({ deployment: dep });
  });

  router.get('/deployments/:deployId/stream', (req, res) => {
    const deployId = String(req.params.deployId);
    const dep = deps.deployService.getDeployment(deployId);
    if (!dep) {
      res.status(404).json({ error: 'Deployment not found' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (eventName: string, data: unknown) => {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    if (dep.logs) {
      for (const line of dep.logs.split('\n')) {
        if (line) sendEvent('log', { line });
      }
    }
    sendEvent('status', { status: dep.status });

    if (dep.status === 'succeeded' || dep.status === 'failed') {
      res.end();
      return;
    }

    const unsubscribe = deps.deployService.subscribeLogs(deployId, (ev) => {
      if (ev.type === 'log' && ev.line) {
        sendEvent('log', { line: ev.line });
      } else if (ev.type === 'status' && ev.status) {
        sendEvent('status', { status: ev.status });
        if (ev.status === 'succeeded' || ev.status === 'failed') {
          cleanup();
          res.end();
        }
      }
    });

    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);

    const cleanup = () => {
      clearInterval(keepalive);
      unsubscribe();
    };

    req.on('close', cleanup);
  });

  router.get('/apps/:id/logs', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const app = deps.appService.getApp(id);
      if (!app) {
        res.status(404).json({ error: 'App not found' });
        return;
      }
      const tail = Number(req.query.tail || 200);
      const logs = app.currentContainerId
        ? await deps.dockerService.getContainerLogs(app.currentContainerId, tail)
        : '';
      res.json({ logs });
    } catch (err) {
      next(err);
    }
  });

  router.get('/apps/:id/logs/stream', async (req, res) => {
    const id = String(req.params.id);
    const app = deps.appService.getApp(id);
    if (!app) {
      res.status(404).json({ error: 'App not found' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendLine = (line: string) => {
      res.write(`event: log\ndata: ${JSON.stringify({ line })}\n\n`);
    };

    if (!app.currentContainerId) {
      sendLine('[No running container for this app]');
      res.end();
      return;
    }

    let stopStream: (() => void) | null = null;
    try {
      stopStream = await deps.dockerService.streamContainerLogs(app.currentContainerId, sendLine, 120);
    } catch (err) {
      sendLine(`[Stream error: ${err instanceof Error ? err.message : String(err)}]`);
      res.end();
      return;
    }

    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      stopStream?.();
    });
  });

  // Environment Variable (.env) GUI endpoints
  router.get('/apps/:id/env', (req, res, next) => {
    try {
      const id = String(req.params.id);
      const app = deps.appService.getApp(id);
      if (!app) {
        res.status(404).json({ error: 'App not found' });
        return;
      }
      const vars = deps.appService.getEnvVars(id);
      res.json({ vars });
    } catch (err) {
      next(err);
    }
  });

  router.put('/apps/:id/env', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = envArraySchema.parse(req.body);
      const vars = deps.appService.replaceAllEnvVars(id, parsed.vars);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.env.update', id, `${vars.length} keys`);

      let deployment = null;
      if (parsed.saveAndRestart) {
        deployment = await deps.deployService.recreateWithCurrentEnv(id);
      }
      res.json({ vars, deployment });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/env/import', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = envImportSchema.parse(req.body);
      const vars = deps.appService.importEnvText(id, parsed.envText, parsed.replaceExisting ?? true);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.env.import', id, `${vars.length} keys`);

      let deployment = null;
      if (parsed.saveAndRestart) {
        deployment = await deps.deployService.recreateWithCurrentEnv(id);
      }
      res.json({ vars, deployment });
    } catch (err) {
      next(err);
    }
  });

  router.get('/apps/:id/env/export', (req, res, next) => {
    try {
      const id = String(req.params.id);
      const app = deps.appService.getApp(id);
      if (!app) {
        res.status(404).json({ error: 'App not found' });
        return;
      }
      const envText = deps.appService.exportEnvText(id);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${app.slug}.env"`);
      res.send(envText);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/apps/:id/env/:key', (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const key = String(req.params.key);
      const vars = deps.appService.deleteEnvVar(id, key);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.env.delete', id, key);
      res.json({ vars });
    } catch (err) {
      next(err);
    }
  });

  // Cron Runs
  router.get('/apps/:id/cron-runs', (req, res) => {
    const id = String(req.params.id);
    const runs = deps.cronService.listCronRuns(id);
    res.json({ runs });
  });

  router.post('/apps/:id/cron-runs/trigger', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const run = await deps.cronService.runCronAppNow(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.cron.trigger', id);
      res.json({ run });
    } catch (err) {
      next(err);
    }
  });

  router.post('/apps/:id/webhook-secret/rotate', (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const webhookSecret = deps.appService.rotateWebhookSecret(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'app.webhook.rotate', id);
      res.json({ webhookSecret });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
