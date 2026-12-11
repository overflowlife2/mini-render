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
import { MockRedisAdminDriver, RealRedisAdminDriver, type RedisClientLike, RedisService } from '../services/redisService';
import { SystemContainerWatcher } from '../services/systemWatcher';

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

  it('persists Redis ACLs via ACL SAVE and tolerates non-aclfile instances cleanly', async () => {
    const calls: string[][] = [];
    const clientOk: RedisClientLike = {
      connect: async () => undefined,
      ping: async () => 'PONG',
      call: async (cmd: string, ...args: string[]) => {
        calls.push([cmd, ...args]);
        return 'OK';
      },
      disconnect: () => undefined,
    };

    const driverOk = new RealRedisAdminDriver('redis', 6379, 'adminpw', () => clientOk);
    await driverOk.createAclUser('rds_app_u', 'secretpw', 'rds_app');
    await driverOk.deleteAclUser('rds_app_u');

    expect(calls).toEqual([
      [
        'ACL',
        'SETUSER',
        'rds_app_u',
        'on',
        'resetpass',
        '>secretpw',
        'resetkeys',
        '~rds_app:*',
        '+@all',
        '-@dangerous',
      ],
      ['ACL', 'SAVE'],
      ['ACL', 'DELUSER', 'rds_app_u'],
      ['ACL', 'SAVE'],
    ]);

    const clientNoFile: RedisClientLike = {
      connect: async () => undefined,
      ping: async () => 'PONG',
      call: async (cmd: string, ...args: string[]) => {
        if (cmd === 'ACL' && args[0] === 'SAVE') {
          throw new Error('ERR This Redis instance is not configured to use an ACL file.');
        }
        return 'OK';
      },
      disconnect: () => undefined,
    };
    const driverNoFile = new RealRedisAdminDriver('redis', 6379, 'adminpw', () => clientNoFile);
    await expect(driverNoFile.createAclUser('rds_app_u', 'secretpw', 'rds_app')).resolves.toBeUndefined();
  });

  it('retries while Redis warms up and auto-reconciles ACL users when mini-render-redis restarts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-redis-restart-'));
    const db = openDatabase(':memory:');
    const masterKey = 'redis-restart-master-key';

    const settings = new SettingsService(db, masterKey);
    const docker = new MockDockerDriver([
      {
        name: 'mini-render-redis',
        image: 'redis:7-alpine',
        ports: [6379],
        labels: { 'mini-render.system': 'true', 'mini-render.role': 'redis' },
      },
    ]);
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

    const inner = new MockRedisAdminDriver();
    let pingsRemainingBeforeReady = 2;
    const warmingDriver = {
      isMock: true,
      ping: async () => {
        if (pingsRemainingBeforeReady > 0) {
          pingsRemainingBeforeReady--;
          return false;
        }
        return inner.ping();
      },
      createAclUser: (u: string, p: string, k: string) => inner.createAclUser(u, p, k),
      deleteAclUser: (u: string) => inner.deleteAclUser(u),
    };

    const redisService = new RedisService(
      db,
      masterKey,
      warmingDriver,
      'redis',
      6379,
      appService,
      deployService,
    );

    const ns = await redisService.createNamespace('cache-db');
    const conn = redisService.getConnectionInfo(ns.id);
    inner.clearAll();
    expect(inner.getUser(ns.username)).toBeUndefined();

    const watcher = new SystemContainerWatcher({
      dockerService: docker,
      onRedisRestart: () => redisService.reconcileUsersWithRetry(5, 5),
    });
    await watcher.start();

    try {
      await docker.restartContainer('mini-render-redis');
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(pingsRemainingBeforeReady).toBe(0);
      expect(inner.getUser(ns.username)).toEqual({
        password: conn.password,
        keyPrefix: ns.dbName,
      });
    } finally {
      watcher.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
