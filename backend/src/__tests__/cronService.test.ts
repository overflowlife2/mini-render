import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { CaddyService } from '../services/caddyService';
import { AppService } from '../services/appService';
import { DeployService } from '../services/deployService';
import { CronService } from '../services/cronService';

describe('cronService', () => {
  it('skips stopped cron jobs and resumes them only after startApp()', async () => {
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
    expect(appService.getApp(cronApp.id)?.status).toBe('scheduled');

    await cronService.tick(new Date(2026, 11, 11, 8, 0, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(1);

    // Stop cron job -> status must persist as 'stopped' and tick must not run it
    const stopped = await deployService.stopApp(cronApp.id);
    expect(stopped.status).toBe('stopped');

    await cronService.tick(new Date(2026, 11, 11, 8, 1, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(1);

    // Resume cron job -> status becomes 'scheduled' and tick executes again
    const resumed = await deployService.startApp(cronApp.id);
    expect(resumed.status).toBe('scheduled');

    await cronService.tick(new Date(2026, 11, 11, 8, 2, 0));
    await new Promise((r) => setTimeout(r, 50));
    expect(cronService.listCronRuns(cronApp.id)).toHaveLength(2);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
