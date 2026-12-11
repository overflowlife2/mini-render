import { Router } from 'express';
import { z } from 'zod';
import type { SettingsService, SystemSettings } from '../services/settingsService';
import type { DdnsService } from '../services/ddnsService';
import type { CaddyService } from '../services/caddyService';
import type { AuthenticatedRequest } from '../middleware/authMiddleware';
import { recordAuditLog, type SqliteDb } from '../db/sqlite';

const updateSettingsSchema = z.object({
  base_domain: z.string().optional(),
  panel_subdomain: z.string().optional(),
  tls_mode: z.enum(['auto', 'dns01_cloudflare', 'dns01_duckdns', 'local_internal', 'disabled']).optional(),
  acme_email: z.string().optional(),
  ddns_provider: z.enum(['none', 'duckdns', 'cloudflare', 'sslip', 'webhook']).optional(),
  ddns_token: z.string().optional(),
  ddns_domain: z.string().optional(),
  ddns_zone_id: z.string().optional(),
  ddns_proxied: z.boolean().optional(),
  ddns_webhook_url: z.string().optional(),
  ddns_webhook_auth: z.string().optional(),
  ddns_interval_sec: z.coerce.number().int().min(60).max(86400).optional(),
  auto_expose_discovered: z.boolean().optional(),
  github_pat: z.string().optional(),
  global_webhook_secret: z.string().optional(),
  pg_external_host: z.string().optional(),
  pg_external_port: z.coerce.number().int().min(1).max(65535).optional(),
});

const ddnsRecordSchema = z.object({
  provider: z.enum(['duckdns', 'cloudflare']),
  hostname: z.string().min(3),
  appId: z.string().nullable().optional(),
});

export function createSettingsRoutes(deps: {
  db: SqliteDb;
  settingsService: SettingsService;
  ddnsService: DdnsService;
  caddyService: CaddyService;
}): Router {
  const router = Router();

  router.get('/settings', (_req, res) => {
    res.json({
      settings: deps.settingsService.getMasked(),
      caddy: deps.caddyService.getStatus(),
    });
  });

  router.put('/settings', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = updateSettingsSchema.parse(req.body);
      const patch: Partial<SystemSettings> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v === undefined) continue;
        // Do not wipe existing secret if user leaves secret input blank unless explicitly cleared
        if (
          (k === 'ddns_token' || k === 'ddns_webhook_auth' || k === 'github_pat' || k === 'global_webhook_secret') &&
          v === ''
        ) {
          continue;
        }
        (patch as Record<string, unknown>)[k] = v;
      }

      deps.settingsService.updateMany(patch);
      const caddy = await deps.caddyService.sync();
      recordAuditLog(deps.db, req.user?.username || 'admin', 'settings.update', 'system');
      res.json({
        settings: deps.settingsService.getMasked(),
        caddy,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/ddns/sync', async (req: AuthenticatedRequest, res, next) => {
    try {
      const result = await deps.ddnsService.syncAll(true);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'ddns.sync', result.provider, result.status);
      res.json({ result, settings: deps.settingsService.getMasked() });
    } catch (err) {
      next(err);
    }
  });

  router.get('/settings/ddns/records', (_req, res) => {
    res.json({ records: deps.ddnsService.listRecords() });
  });

  router.post('/settings/ddns/records', (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = ddnsRecordSchema.parse(req.body);
      const record = deps.ddnsService.createRecord(parsed);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'ddns.record.create', record.hostname);
      res.status(201).json({ record });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/settings/ddns/records/:id', (req: AuthenticatedRequest, res) => {
    const id = String(req.params.id);
    deps.ddnsService.deleteRecord(id);
    recordAuditLog(deps.db, req.user?.username || 'admin', 'ddns.record.delete', id);
    res.json({ ok: true });
  });

  router.get('/settings/caddy/preview', async (_req, res, next) => {
    try {
      const { config, routes } = await deps.caddyService.generateConfig();
      res.json({
        config,
        routes,
        status: deps.caddyService.getStatus(),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/settings/caddy/sync', async (req: AuthenticatedRequest, res, next) => {
    try {
      const status = await deps.caddyService.sync();
      recordAuditLog(deps.db, req.user?.username || 'admin', 'caddy.sync', 'caddy', status.lastSyncStatus);
      res.json({ status });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
