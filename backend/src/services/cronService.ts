import crypto from 'node:crypto';
import type { SqliteDb } from '../db/sqlite';
import type { AppService } from './appService';
import type { IDockerDriver } from './dockerService';
import { isValidCronExpression, matchesCron } from '../utils/cronParser';
import { toContainerName } from '../utils/slug';
import { logger } from '../utils/logger';

export interface CronRunRecord {
  id: string;
  appId: string;
  status: 'running' | 'succeeded' | 'failed';
  exitCode: number | null;
  logs: string;
  startedAt: string;
  finishedAt: string | null;
}

export type BackupTriggerFn = (databaseId: string) => Promise<void>;

export class CronService {
  private timer: NodeJS.Timeout | null = null;
  private alignTimeout: NodeJS.Timeout | null = null;
  private backupHandler: BackupTriggerFn | null = null;
  private lastTickMinuteKey = '';

  constructor(
    private readonly db: SqliteDb,
    private readonly appService: AppService,
    private readonly dockerService: IDockerDriver,
    private readonly dockerNetwork: string,
  ) {}

  setBackupHandler(handler: BackupTriggerFn): void {
    this.backupHandler = handler;
  }

  listCronRuns(appId: string, limit = 25): CronRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM cron_runs WHERE app_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(appId, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      appId: String(r.app_id),
      status: String(r.status) as 'running' | 'succeeded' | 'failed',
      exitCode: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
      logs: String(r.logs || ''),
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : null,
    }));
  }

  async runCronAppNow(appId: string): Promise<CronRunRecord> {
    const app = this.appService.getApp(appId);
    if (!app) throw new Error(`App not found: ${appId}`);
    if (app.serviceType !== 'cron') {
      throw new Error('Only cron apps can be executed as one-shot cron runs');
    }

    const image = app.currentImageTag || app.dockerImage;
    if (!image) {
      throw new Error('Cron app has no built or configured image yet; deploy it first');
    }

    const runId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO cron_runs (id, app_id, status, exit_code, logs, started_at, finished_at)
         VALUES (?, ?, 'running', NULL, '', ?, NULL)`,
      )
      .run(runId, appId, startedAt);

    try {
      const env = this.appService.getDecryptedEnvMap(appId);
      const res = await this.dockerService.runOneShotContainer({
        name: toContainerName(app.slug, `cron-${runId.slice(0, 6)}`),
        image,
        env,
        labels: {
          'mini-render.managed': 'true',
          'mini-render.app-id': app.id,
          'mini-render.cron-run-id': runId,
        },
        network: this.dockerNetwork,
        memoryLimitMb: app.memoryLimitMb,
        cpuLimit: app.cpuLimit,
      });

      const finishedAt = new Date().toISOString();
      const status = res.exitCode === 0 ? 'succeeded' : 'failed';
      this.db
        .prepare('UPDATE cron_runs SET status = ?, exit_code = ?, logs = ?, finished_at = ? WHERE id = ?')
        .run(status, res.exitCode, res.logs, finishedAt, runId);

      return {
        id: runId,
        appId,
        status,
        exitCode: res.exitCode,
        logs: res.logs,
        startedAt,
        finishedAt,
      };
    } catch (err) {
      const finishedAt = new Date().toISOString();
      const msg = err instanceof Error ? err.message : String(err);
      this.db
        .prepare('UPDATE cron_runs SET status = ?, exit_code = ?, logs = ?, finished_at = ? WHERE id = ?')
        .run('failed', -1, msg, finishedAt, runId);
      return {
        id: runId,
        appId,
        status: 'failed',
        exitCode: -1,
        logs: msg,
        startedAt,
        finishedAt,
      };
    }
  }

  async tick(now: Date = new Date()): Promise<void> {
    const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
    if (minuteKey === this.lastTickMinuteKey) return;
    this.lastTickMinuteKey = minuteKey;

    const cronApps = this.appService
      .listApps()
      .filter(
        (a) =>
          a.serviceType === 'cron' &&
          a.cronEnabled &&
          a.status === 'scheduled' &&
          a.cronSchedule &&
          (a.currentImageTag || a.dockerImage),
      );

    for (const app of cronApps) {
      if (isValidCronExpression(app.cronSchedule) && matchesCron(app.cronSchedule, now)) {
        void this.runCronAppNow(app.id).catch((err) => {
          logger.error('Scheduled cron run failed', {
            app: app.slug,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }

    if (this.backupHandler) {
      const dbs = this.db
        .prepare("SELECT id, backup_schedule FROM managed_databases WHERE engine = 'postgres' AND backup_schedule != ''")
        .all() as Array<{ id: string; backup_schedule: string }>;

      for (const d of dbs) {
        if (isValidCronExpression(d.backup_schedule) && matchesCron(d.backup_schedule, now)) {
          void this.backupHandler(d.id).catch((err) => {
            logger.error('Scheduled DB backup failed', {
              databaseId: d.id,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
    }
  }

  start(): void {
    this.stop();
    const now = new Date();
    const msUntilNextMinute = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 50;
    this.alignTimeout = setTimeout(() => {
      void this.tick(new Date());
      this.timer = setInterval(() => {
        void this.tick(new Date());
      }, 60_000);
    }, Math.max(100, msUntilNextMinute));
  }

  stop(): void {
    if (this.alignTimeout) {
      clearTimeout(this.alignTimeout);
      this.alignTimeout = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
