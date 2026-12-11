import { Router } from 'express';
import { z } from 'zod';
import type { DiscoveryService } from '../services/discoveryService';
import type { SettingsService } from '../services/settingsService';
import type { AppService } from '../services/appService';
import type { DeployService } from '../services/deployService';
import type { AuthenticatedRequest } from '../middleware/authMiddleware';
import { recordAuditLog, type SqliteDb } from '../db/sqlite';

const patchDiscoverySchema = z.object({
  exposed: z.boolean().optional(),
  subdomain: z.string().min(1).max(63).optional(),
  targetPort: z.coerce.number().int().min(1).max(65535).optional(),
  customDomains: z.array(z.string()).optional(),
});

export function createDiscoveryRoutes(deps: {
  db: SqliteDb;
  discoveryService: DiscoveryService;
  settingsService: SettingsService;
  appService: AppService;
  deployService: DeployService;
}): Router {
  const router = Router();

  const withUrls = <T extends { subdomain: string; customDomains: string[]; exposed: boolean }>(
    items: T[],
  ) => {
    const baseDomain = deps.settingsService.getAll().base_domain.trim();
    return items.map((d) => ({
      ...d,
      publicUrl:
        d.exposed && d.subdomain && baseDomain
          ? `https://${d.subdomain}.${baseDomain}`
          : d.exposed && d.customDomains.length > 0
            ? `https://${d.customDomains[0]}`
            : null,
    }));
  };

  router.get('/discovery', (_req, res) => {
    const containers = withUrls(deps.discoveryService.listDiscovered());
    res.json({ containers });
  });

  router.post('/discovery/scan', async (_req, res, next) => {
    try {
      const containers = withUrls(await deps.discoveryService.scanAndReconcile());
      res.json({ containers });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/discovery/:containerId', async (req: AuthenticatedRequest, res, next) => {
    try {
      const containerId = String(req.params.containerId);
      const parsed = patchDiscoverySchema.parse(req.body);
      const updated = await deps.discoveryService.setContainerExposure(containerId, parsed);
      recordAuditLog(
        deps.db,
        req.user?.username || 'admin',
        'discovery.update',
        updated.containerName,
        `exposed=${updated.exposed}`,
      );
      res.json({ container: withUrls([updated])[0] });
    } catch (err) {
      next(err);
    }
  });

  router.post('/discovery/:containerId/adopt', async (req: AuthenticatedRequest, res, next) => {
    try {
      const containerId = String(req.params.containerId);
      const found = deps.discoveryService
        .listDiscovered()
        .find((c) => c.containerId === containerId);
      if (!found) {
        res.status(404).json({ error: 'Discovered container not found' });
        return;
      }

      const app = deps.appService.createApp({
        name: found.containerName,
        serviceType: 'web',
        sourceType: 'image',
        dockerImage: found.image,
        port: found.targetPort || found.detectedPorts[0] || 3000,
        subdomain: found.subdomain || found.containerName,
        customDomains: found.customDomains,
      });

      deps.db
        .prepare('UPDATE discovered_containers SET managed_by_app_id = ?, exposed = 0 WHERE container_id = ?')
        .run(app.id, containerId);

      const deployment = await deps.deployService.triggerDeploy(app.id, {
        trigger: 'manual',
        commitMessage: `Adopted from discovered container ${found.containerName}`,
      });

      recordAuditLog(deps.db, req.user?.username || 'admin', 'discovery.adopt', found.containerName, app.id);
      res.status(201).json({ app, deployment });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
