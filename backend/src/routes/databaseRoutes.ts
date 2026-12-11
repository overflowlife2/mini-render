import fs from 'node:fs';
import { Router } from 'express';
import { z } from 'zod';
import type { PostgresService } from '../services/postgresService';
import type { RedisService } from '../services/redisService';
import type { AuthenticatedRequest } from '../middleware/authMiddleware';
import { recordAuditLog, type SqliteDb } from '../db/sqlite';

const createDbSchema = z.object({
  name: z.string().min(1).max(64),
  engine: z.enum(['postgres', 'redis']).default('postgres'),
  extensions: z.array(z.string()).optional(),
  backupSchedule: z.string().optional(),
  externalEnabled: z.boolean().optional(),
});

const branchDbSchema = z.object({
  branchName: z.string().min(1).max(40),
});

const linkDbSchema = z.object({
  appId: z.string().min(1),
  envKey: z.string().min(1).max(64).optional(),
  restartApp: z.boolean().optional(),
});

const querySchema = z.object({
  sql: z.string().min(1).max(50000),
});

export function createDatabaseRoutes(deps: {
  db: SqliteDb;
  postgresService: PostgresService;
  redisService: RedisService;
}): Router {
  const router = Router();

  router.get('/databases', (_req, res) => {
    const databases = deps.postgresService.listDatabases();
    res.json({ databases });
  });

  router.post('/databases', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = createDbSchema.parse(req.body);
      const created =
        parsed.engine === 'redis'
          ? await deps.redisService.createNamespace(parsed.name)
          : await deps.postgresService.createDatabase({
              name: parsed.name,
              extensions: parsed.extensions,
              backupSchedule: parsed.backupSchedule,
              externalEnabled: parsed.externalEnabled,
            });
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.create', `${created.engine}:${created.dbName}`);
      res.status(201).json({ database: created });
    } catch (err) {
      next(err);
    }
  });

  router.get('/databases/:id', (req, res) => {
    const id = String(req.params.id);
    const dbRec = deps.postgresService.getDatabase(id);
    if (!dbRec) {
      res.status(404).json({ error: 'Database not found' });
      return;
    }
    const connection =
      dbRec.engine === 'redis'
        ? deps.redisService.getConnectionInfo(id)
        : deps.postgresService.getConnectionInfo(id);
    const backups = dbRec.engine === 'postgres' ? deps.postgresService.listBackups(id) : [];
    res.json({ database: dbRec, connection, backups });
  });

  router.delete('/databases/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const dbRec = deps.postgresService.getDatabase(id);
      if (!dbRec) {
        res.status(404).json({ error: 'Database not found' });
        return;
      }
      if (dbRec.engine === 'redis') {
        await deps.redisService.deleteNamespace(id);
      } else {
        await deps.postgresService.deleteDatabase(id);
      }
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.delete', dbRec.dbName);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/databases/:id/branch', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = branchDbSchema.parse(req.body);
      const branched = await deps.postgresService.branchDatabase(id, parsed.branchName);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.branch', branched.dbName, `from=${id}`);
      res.status(201).json({ database: branched });
    } catch (err) {
      next(err);
    }
  });

  router.post('/databases/:id/link', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = linkDbSchema.parse(req.body);
      const dbRec = deps.postgresService.getDatabase(id);
      if (!dbRec) {
        res.status(404).json({ error: 'Database not found' });
        return;
      }
      const envKey = parsed.envKey || (dbRec.engine === 'redis' ? 'REDIS_URL' : 'DATABASE_URL');
      if (dbRec.engine === 'redis') {
        await deps.redisService.linkToApp(id, parsed.appId, envKey, parsed.restartApp ?? false);
      } else {
        await deps.postgresService.linkToApp(id, parsed.appId, envKey, parsed.restartApp ?? false);
      }
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.link', dbRec.dbName, `app=${parsed.appId}`);
      res.json({ ok: true, envKey });
    } catch (err) {
      next(err);
    }
  });

  router.get('/databases/:id/schema', async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const schema = await deps.postgresService.inspectSchema(id);
      res.json(schema);
    } catch (err) {
      next(err);
    }
  });

  router.post('/databases/:id/query', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const parsed = querySchema.parse(req.body);
      const result = await deps.postgresService.runQuery(id, parsed.sql);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.query', id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/databases/:id/backups', (req, res) => {
    const id = String(req.params.id);
    const backups = deps.postgresService.listBackups(id);
    res.json({ backups });
  });

  router.post('/databases/:id/backups', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const backup = await deps.postgresService.createBackup(id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.backup.create', backup.filename);
      res.status(201).json({ backup });
    } catch (err) {
      next(err);
    }
  });

  router.get('/databases/:id/backups/:backupId/download', (req, res, next) => {
    try {
      const id = String(req.params.id);
      const backupId = String(req.params.backupId);
      const { filePath, filename } = deps.postgresService.getBackupFilePath(backupId, id);
      if (!fs.existsSync(filePath)) {
        res.status(404).json({ error: 'Backup file not found on disk' });
        return;
      }
      res.download(filePath, filename);
    } catch (err) {
      next(err);
    }
  });

  router.post('/databases/:id/backups/:backupId/restore', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const backupId = String(req.params.backupId);
      await deps.postgresService.restoreBackup(id, backupId);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.backup.restore', id, backupId);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/databases/:id/backups/:backupId', (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id);
      const backupId = String(req.params.backupId);
      deps.postgresService.deleteBackup(backupId, id);
      recordAuditLog(deps.db, req.user?.username || 'admin', 'db.backup.delete', backupId);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
