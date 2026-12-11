import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { CaddyService } from '../services/caddyService';
import { AppService } from '../services/appService';
import { DeployService } from '../services/deployService';
import { CronService } from '../services/cronService';

describe('cronService', () => {
  it('skips stopped cron jobs even after GitHub auto-deploy webhooks and resumes only after startApp()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cron-test-'));
    const db = openDatabase(':memory:');
    const masterKey = 'cron-test-master-key';

    const settings = new SettingsService(db, masterKey);
    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));
    const appService = new AppService(db, masterKey, docker, caddy);
    const deployService = new DeployService(
      db,
      appService,
      docker,
      caddy,
      settings,
      tmpDir,
      'mini-render-net',
      1,
      true,
    );
    const cronService = new CronService(db, appService, docker, 'mini-render-net');

    const cronApp = appService.createApp({
      name: 'smbc-kinkabu-daily',
      serviceType: 'cron',
      repoUrl: 'https://github.com/mitsuo/smbc-kinkabu-daily',
      cronSchedule: '* * * * *',
    });

    await deployService.triggerDeploy(cronApp.id, { trigger: 'manual' });
    await deployService.waitForAppQueue(cronApp.id);
    const firstBuiltApp = appService.getApp(cronApp.id)!;
    expect(firstBuiltApp.status).toBe('scheduled');
    expect(firstBuiltApp.cronEnabled).toBe(true);

    await cronService.tick(new Date(2026, 11, 11, 8, 0, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(1);

    // Stop cron job -> status must persist as 'stopped' and cronEnabled = false
    const stopped = await deployService.stopApp(cronApp.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.cronEnabled).toBe(false);

    await cronService.tick(new Date(2026, 11, 11, 8, 1, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(1);

    // Deliver a valid GitHub push webhook while cron is stopped -> image updates, but schedule stays paused!
    const secret = appService.getWebhookSecret(cronApp.id);
    const payload = {
      ref: 'refs/heads/main',
      repository: { html_url: 'https://github.com/mitsuo/smbc-kinkabu-daily' },
      head_commit: { id: 'deadbeef1234', message: 'update cron script' },
    };
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    const whRes = await deployService.handleGithubWebhook(rawBody, sig, 'push', payload);
    expect(whRes.status).toBe('ok');
    expect(whRes.deploymentIds).toHaveLength(1);
    await deployService.waitForAppQueue(cronApp.id);

    const afterWebhookApp = appService.getApp(cronApp.id)!;
    expect(afterWebhookApp.currentImageTag).not.toBe(firstBuiltApp.currentImageTag);
    expect(afterWebhookApp.cronEnabled).toBe(false);
    expect(afterWebhookApp.status).toBe('stopped');

    await cronService.tick(new Date(2026, 11, 11, 8, 2, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(1);

    // Resume cron job -> status becomes 'scheduled', cronEnabled = true, and tick executes new image
    const resumed = await deployService.startApp(cronApp.id);
    expect(resumed.status).toBe('scheduled');
    expect(resumed.cronEnabled).toBe(true);

    await cronService.tick(new Date(2026, 11, 11, 8, 3, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(2);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates legacy apps table without cron_enabled and preserves stopped cron state', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-cron-mig-'));
    const dbPath = path.join(tmpDir, 'legacy.sqlite');

    // Create a legacy DB lacking cron_enabled
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        service_type TEXT NOT NULL DEFAULT 'web',
        status TEXT NOT NULL DEFAULT 'stopped'
      );
      INSERT INTO apps (id, name, slug, service_type, status) VALUES ('c1', 'legacy-cron', 'legacy-cron', 'cron', 'stopped');
      INSERT INTO apps (id, name, slug, service_type, status) VALUES ('c2', 'active-cron', 'active-cron', 'cron', 'scheduled');
    `);
    rawDb.close();

    const migrated = openDatabase(dbPath);
    const c1 = migrated.prepare('SELECT cron_enabled FROM apps WHERE id = ?').get('c1') as { cron_enabled: number };
    const c2 = migrated.prepare('SELECT cron_enabled FROM apps WHERE id = ?').get('c2') as { cron_enabled: number };
    expect(c1.cron_enabled).toBe(0);
    expect(c2.cron_enabled).toBe(1);
    migrated.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
