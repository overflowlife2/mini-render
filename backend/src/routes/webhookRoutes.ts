import { Router, type Request } from 'express';
import type { DeployService } from '../services/deployService';
import { recordAuditLog, type SqliteDb } from '../db/sqlite';

export interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export function createWebhookRoutes(deployService: DeployService, db: SqliteDb): Router {
  const router = Router();

  router.post('/webhooks/github', async (req: RequestWithRawBody, res, next) => {
    try {
      const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8');
      const sigHeader = req.headers['x-hub-signature-256'] as string | undefined;
      const eventHeader = req.headers['x-github-event'] as string | undefined;
      const payload = (req.body || {}) as Record<string, unknown>;

      const result = await deployService.handleGithubWebhook(
        rawBody,
        sigHeader,
        eventHeader,
        payload,
      );

      if (result.status === 'unauthorized') {
        res.status(401).json({ error: 'Invalid webhook signature' });
        return;
      }

      if (result.deploymentIds.length > 0) {
        recordAuditLog(
          db,
          'github-webhook',
          'deploy.webhook',
          String((payload.repository as { full_name?: string } | undefined)?.full_name || 'repo'),
          `Queued ${result.deploymentIds.length} deployment(s)`,
        );
      }

      res.status(result.status === 'ok' && result.deploymentIds.length > 0 ? 202 : 200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
