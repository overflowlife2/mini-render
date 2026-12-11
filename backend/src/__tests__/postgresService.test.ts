import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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
  RealPostgresAdminDriver,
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

    // Cross-database backup restore/delete must be rejected
    await expect(pgService.restoreBackup(branch.id, backup.id)).rejects.toThrow(/Backup not found/);
    expect(() => pgService.deleteBackup(backup.id, branch.id)).toThrow(/Backup not found/);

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
    expect(sql).toContain('FROM pg_namespace n');
    expect(sql).not.toContain("n.nspname = 'public'");
    expect(sql).toContain("EXECUTE format('ALTER SCHEMA %I OWNER TO %I', schema_rec.nspname, 'mr_kakeibo_u')");
    expect(sql).toContain("EXECUTE format('GRANT ALL ON SCHEMA %I TO %I', schema_rec.nspname, 'mr_kakeibo_u')");
    expect(sql).toContain('ALTER TABLE %I.%I OWNER TO %I');
    expect(sql).toContain('ALTER SEQUENCE %I.%I OWNER TO %I');
    expect(sql).toContain('ALTER ROUTINE %I.%I(%s) OWNER TO %I');
    expect(sql).toContain('ALTER TYPE %I.%I OWNER TO %I');
    expect(sql).toContain('GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I TO %I');

    expect(() => buildRestoreOwnershipSql('bad;DROP TABLE users;--')).toThrow();
    expect(() =>
      buildRestorePsqlArgs({ host: 'postgres', port: 5432, user: 'postgres', password: 'pw' }, 'bad db!'),
    ).toThrow();
  });

  it('rejects truncated gzip backups before invoking psql, and stages complete sql + ownership on valid restore', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-real-restore-'));
    const validSql = 'DROP TABLE IF EXISTS demo;\nCREATE TABLE demo (id int);\nINSERT INTO demo VALUES (1);\n';
    const validGz = zlib.gzipSync(Buffer.from(validSql, 'utf8'));

    const truncatedPath = path.join(tmpDir, 'truncated.sql.gz');
    fs.writeFileSync(truncatedPath, validGz.subarray(0, validGz.length - 8));

    const validPath = path.join(tmpDir, 'valid.sql.gz');
    fs.writeFileSync(validPath, validGz);

    const spawnCalls: Array<{ cmd: string; args: string[]; stagedSql: string }> = [];
    const fakeSpawn = ((cmd: string, args: string[]) => {
      const fIdx = args.indexOf('-f');
      const stagedSql = fIdx >= 0 ? fs.readFileSync(args[fIdx + 1], 'utf8') : '';
      spawnCalls.push({ cmd, args, stagedSql });

      const proc = new EventEmitter() as EventEmitter & {
        stderr: PassThrough;
        stdout: PassThrough;
      };
      proc.stderr = new PassThrough();
      proc.stdout = new PassThrough();
      setImmediate(() => proc.emit('close', 0));
      return proc;
    }) as unknown as typeof import('node:child_process').spawn;

    const driver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      fakeSpawn,
    );

    // 1. Truncated gzip MUST fail decompression before psql is ever spawned
    await expect(driver.restoreFromFile('mr_app', 'mr_app_u', truncatedPath)).rejects.toThrow(
      /unexpected end of file/i,
    );
    expect(spawnCalls).toHaveLength(0);

    // 2. Valid gzip stages full SQL + ownership SQL and passes -f to single-transaction psql
    await driver.restoreFromFile('mr_app', 'mr_app_u', validPath);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).toBe('psql');
    expect(spawnCalls[0].args).toContain('--single-transaction');
    expect(spawnCalls[0].args).toContain('ON_ERROR_STOP=1');
    expect(spawnCalls[0].args).toContain('-f');
    expect(spawnCalls[0].stagedSql).toContain('INSERT INTO demo VALUES (1);');
    expect(spawnCalls[0].stagedSql).toContain('ALTER TABLE');

    // 3. Failing pg_dump in backupToFile leaves no partial .sql.gz or .tmp file on disk
    const failBackupSpawn = (() => {
      const proc = new EventEmitter() as EventEmitter & {
        stderr: PassThrough;
        stdout: PassThrough;
      };
      proc.stderr = new PassThrough();
      proc.stdout = new PassThrough();
      setImmediate(() => {
        proc.stdout.write('-- partial dump\n');
        proc.stdout.end();
        proc.stderr.write('pg_dump: simulated server disconnect');
        proc.emit('close', 1);
      });
      return proc;
    }) as unknown as typeof import('node:child_process').spawn;

    const failDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      failBackupSpawn,
    );
    const outPath = path.join(tmpDir, 'out', 'failed-backup.sql.gz');
    await expect(failDriver.backupToFile('mr_app', outPath)).rejects.toThrow(/pg_dump exited with code 1/);
    expect(fs.existsSync(outPath)).toBe(false);
    expect(fs.existsSync(`${outPath}.tmp`)).toBe(false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
