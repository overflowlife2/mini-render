import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { CaddyService } from '../services/caddyService';
import { AppService } from '../services/appService';
import { DeployService } from '../services/deployService';
import {
  buildRestoreOwnershipSql,
  buildRestorePsqlArgs,
  MockPostgresAdminDriver,
  PostgresService,
} from '../services/postgresService';

describe('postgresService (DBaaS)', () => {
  it('creates isolated DB, clones a Neon-style branch, links to app, inspects tables, and runs backups', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-pg-test-'));
    const db = openDatabase(':memory:');
    const masterKey = 'master-key-for-pg-tests';

    const settings = new SettingsService(db, masterKey);
    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'http://caddy:2019', async () => ({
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
    const pgDriver = new MockPostgresAdminDriver();
    const pgService = new PostgresService(
      db,
      masterKey,
      pgDriver,
      'postgres',
      5432,
      tmpDir,
      settings,
      appService,
      deployService,
    );

    const prod = await pgService.createDatabase({ name: 'LineKakeibo Prod' });
    expect(prod.dbName).toBe('mr_linekakeibo_prod');
    pgDriver.seedSampleTables(prod.dbName);

    const branch = await pgService.branchDatabase(prod.id, 'staging');
    expect(branch.parentId).toBe(prod.id);

    const schema = await pgService.inspectSchema(branch.id);
    expect(schema.tables.map((t) => t.tableName)).toContain('expenses');

    const queryRes = await pgService.runQuery(branch.id, 'SELECT * FROM "expenses" LIMIT 10;');
    expect(queryRes.rowCount).toBe(3);

    const app = appService.createApp({
      name: 'LineKakeibo',
      repoUrl: 'https://github.com/mitsuo/LineKakeibo',
    });
    await pgService.linkToApp(prod.id, app.id, 'DATABASE_URL', false);
    const envMap = appService.getDecryptedEnvMap(app.id);
    expect(envMap.DATABASE_URL).toContain(`@postgres:5432/${prod.dbName}`);

    const backup = await pgService.createBackup(prod.id);
    expect(backup.sizeBytes).toBeGreaterThan(0);
    await pgService.restoreBackup(prod.id, backup.id);
    expect(pgDriver.getTableOwners(prod.dbName)).toEqual({
      users: prod.username,
      expenses: prod.username,
    });

    // Mid-restore failure rolls back cleanly without dropping existing tables
    const brokenPath = path.join(tmpDir, 'backups', prod.dbName, 'broken.sql.gz');
    fs.writeFileSync(
      brokenPath,
      zlib.gzipSync(
        Buffer.from(
          JSON.stringify({
            simulateFailure: true,
            tables: [{ name: 'partial_table', columns: [], rows: [] }],
          }),
        ),
      ),
    );
    await expect(pgDriver.restoreFromFile(prod.dbName, prod.username, brokenPath)).rejects.toThrow(
      'Simulated mid-restore failure',
    );
    const afterFailedRestore = await pgService.inspectSchema(prod.id);
    expect(afterFailedRestore.tables.map((t) => t.tableName)).toEqual(['expenses', 'users']);

    await pgService.deleteDatabase(branch.id);
    expect(pgService.getDatabase(branch.id)).toBeNull();

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('builds single-transaction psql args and ownership restoration SQL safely', () => {
    const args = buildRestorePsqlArgs(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      'mr_kakeibo',
    );
    expect(args).toContain('--single-transaction');
    expect(args).toContain('ON_ERROR_STOP=1');

    const sql = buildRestoreOwnershipSql('mr_kakeibo_u');
    expect(sql).toContain('ALTER SCHEMA public OWNER TO "mr_kakeibo_u"');
    expect(sql).toContain('ALTER TABLE public.%I OWNER TO %I');
    expect(sql).toContain('ALTER SEQUENCE public.%I OWNER TO %I');
    expect(sql).toContain('ALTER ROUTINE public.%I(%s) OWNER TO %I');
    expect(sql).toContain('GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO "mr_kakeibo_u"');

    expect(() => buildRestoreOwnershipSql('bad;DROP TABLE users;--')).toThrow();
    expect(() =>
      buildRestorePsqlArgs({ host: 'postgres', port: 5432, user: 'postgres', password: 'pw' }, 'bad db!'),
    ).toThrow();
  });
});
