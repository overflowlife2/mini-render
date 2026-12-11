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
import { MockRedisAdminDriver, RedisService } from '../services/redisService';

describe('redisService', () => {
  it('reconciles persisted Redis ACL users after Redis restarts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-redis-test-'));
    const db = openDatabase(':memory:');
    const masterKey = 'redis-test-master-key';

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
    const redisDriver = new MockRedisAdminDriver();
    const redisService = new RedisService(
      db,
      masterKey,
      redisDriver,
      'redis',
      6379,
      appService,
      deployService,
    );

    const ns = await redisService.createNamespace('session-cache');
    const conn = redisService.getConnectionInfo(ns.id);
    expect(redisDriver.getUser(ns.username)?.password).toBe(conn.password);

    // Simulate Redis container restart wiping in-memory ACLs
    redisDriver.clearAll();
    expect(redisDriver.getUser(ns.username)).toBeUndefined();

    // Control-plane startup reconciliation restores ACL user & prefix
    const restored = await redisService.reconcileUsers();
    expect(restored).toBe(1);
    expect(redisDriver.getUser(ns.username)).toEqual({
      password: conn.password,
      keyPrefix: ns.dbName,
    });

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
