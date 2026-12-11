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
  buildCopyDbMetadataSql,
  buildCopyDbRoleSettingsSql,
  buildRestoreOwnershipSql,
  buildRestorePsqlArgs,
  buildRestoreStagingDbNames,
  MockPostgresAdminDriver,
  type PgAdminClientLike,
  PostgresService,
  RealPostgresAdminDriver,
  splitPgGucList,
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

    // Simulate a schema migration adding a new table after the backup was created
    pgDriver.addTable(prod.dbName, 'post_backup_audit');
    expect((await pgService.inspectSchema(prod.id)).tables.map((t) => t.tableName)).toContain(
      'post_backup_audit',
    );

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

    expect(splitPgGucList('"$user", app_data, "my,schema", public')).toEqual([
      '$user',
      'app_data',
      'my,schema',
      'public',
    ]);
    expect(
      buildCopyDbRoleSettingsSql('mr_kakeibo_rst_12345678', [
        { roleName: 'mr_kakeibo_u', setConfig: ['search_path="$user", app_data, public'] },
        { roleName: null, setConfig: ['timezone=Asia/Tokyo', 'app.env=prod=1', 'search_path='] },
      ]),
    ).toEqual([
      `ALTER ROLE "mr_kakeibo_u" IN DATABASE "mr_kakeibo_rst_12345678" SET "search_path" TO '$user', 'app_data', 'public'`,
      `ALTER DATABASE "mr_kakeibo_rst_12345678" SET "timezone" TO 'Asia/Tokyo'`,
      `ALTER DATABASE "mr_kakeibo_rst_12345678" SET "app"."env" TO 'prod=1'`,
      `ALTER DATABASE "mr_kakeibo_rst_12345678" SET "search_path" TO ''`,
    ]);

    // Preserves revoked owner CONNECT and topological grantor delegation chains
    expect(
      buildCopyDbMetadataSql('mr_kakeibo_rst_12345678', {
        ownerName: 'mr_kakeibo_u',
        hasExplicitAcl: true,
        connectionLimit: 7,
        aclEntries: [
          // Intentionally list delegated grant BEFORE owner's WITH GRANT OPTION to test ordering
          {
            grantorName: 'delegator_role',
            granteeName: 'readonly_role',
            privilegeType: 'CONNECT',
            isGrantable: false,
          },
          {
            grantorName: 'delegator_role',
            granteeName: 'readonly_role',
            privilegeType: 'CONNECT',
            isGrantable: false,
          },
          {
            grantorName: 'mr_kakeibo_u',
            granteeName: 'delegator_role',
            privilegeType: 'CONNECT',
            isGrantable: true,
          },
          {
            grantorName: 'mr_kakeibo_u',
            granteeName: 'mr_kakeibo_u',
            privilegeType: 'CREATE',
            isGrantable: false,
          },
          {
            grantorName: 'mr_kakeibo_u',
            granteeName: null,
            privilegeType: 'TEMPORARY',
            isGrantable: false,
          },
        ],
      }),
    ).toEqual([
      `ALTER DATABASE "mr_kakeibo_rst_12345678" WITH CONNECTION LIMIT 7`,
      `REVOKE ALL ON DATABASE "mr_kakeibo_rst_12345678" FROM PUBLIC`,
      `REVOKE ALL ON DATABASE "mr_kakeibo_rst_12345678" FROM "mr_kakeibo_u"`,
      `GRANT CONNECT ON DATABASE "mr_kakeibo_rst_12345678" TO "delegator_role" WITH GRANT OPTION`,
      `GRANT CREATE ON DATABASE "mr_kakeibo_rst_12345678" TO "mr_kakeibo_u"`,
      `GRANT TEMPORARY ON DATABASE "mr_kakeibo_rst_12345678" TO PUBLIC`,
      `SET LOCAL SESSION AUTHORIZATION 'delegator_role'`,
      `GRANT CONNECT ON DATABASE "mr_kakeibo_rst_12345678" TO "readonly_role"`,
      `SET LOCAL SESSION AUTHORIZATION DEFAULT`,
    ]);

    // All privileges explicitly revoked ({}): REVOKE ALL runs and no GRANTs are emitted
    expect(
      buildCopyDbMetadataSql('mr_kakeibo_rst_12345678', {
        ownerName: 'mr_kakeibo_u',
        hasExplicitAcl: true,
        connectionLimit: -1,
        aclEntries: [],
      }),
    ).toEqual([
      `REVOKE ALL ON DATABASE "mr_kakeibo_rst_12345678" FROM PUBLIC`,
      `REVOKE ALL ON DATABASE "mr_kakeibo_rst_12345678" FROM "mr_kakeibo_u"`,
    ]);
    expect(
      buildCopyDbMetadataSql('mr_kakeibo_rst_12345678', { connectionLimit: 0, aclEntries: [] }),
    ).toEqual([`ALTER DATABASE "mr_kakeibo_rst_12345678" WITH CONNECTION LIMIT 0`]);

    // Quoted PostgreSQL role names with leading/trailing spaces must NOT be trimmed
    expect(
      buildCopyDbMetadataSql('mr_kakeibo_rst_12345678', {
        ownerName: ' lead_owner ',
        hasExplicitAcl: true,
        connectionLimit: -1,
        aclEntries: [
          {
            grantorName: ' lead_owner ',
            granteeName: ' lead_grantor ',
            privilegeType: 'CONNECT',
            isGrantable: true,
          },
          {
            grantorName: ' lead_grantor ',
            granteeName: ' lead_reader ',
            privilegeType: 'CONNECT',
            isGrantable: false,
          },
        ],
      }),
    ).toEqual([
      `REVOKE ALL ON DATABASE "mr_kakeibo_rst_12345678" FROM PUBLIC`,
      `REVOKE ALL ON DATABASE "mr_kakeibo_rst_12345678" FROM " lead_owner "`,
      `GRANT CONNECT ON DATABASE "mr_kakeibo_rst_12345678" TO " lead_grantor " WITH GRANT OPTION`,
      `SET LOCAL SESSION AUTHORIZATION ' lead_grantor '`,
      `GRANT CONNECT ON DATABASE "mr_kakeibo_rst_12345678" TO " lead_reader "`,
      `SET LOCAL SESSION AUTHORIZATION DEFAULT`,
    ]);
  });

  it('stages restore in a clean empty DB, swaps atomically, and rolls back cleanly on failures', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-real-restore-'));
    const validSql = 'CREATE SCHEMA app_data;\nCREATE TABLE app_data.items (id int);\nINSERT INTO app_data.items VALUES (1);\n';
    const validGz = zlib.gzipSync(Buffer.from(validSql, 'utf8'));

    const truncatedPath = path.join(tmpDir, 'truncated.sql.gz');
    fs.writeFileSync(truncatedPath, validGz.subarray(0, validGz.length - 8));

    const validPath = path.join(tmpDir, 'valid.sql.gz');
    fs.writeFileSync(validPath, validGz);

    const names = buildRestoreStagingDbNames('mr_very_long_application_database_name_for_pg');
    expect(names.stagingDbName.length).toBeLessThanOrEqual(48);
    expect(names.oldDbName.length).toBeLessThanOrEqual(48);

    const createAdminRecorder = (failOnQuery?: (sql: string, callIndex: number) => Error | null) => {
      const queries: Array<{ db: string; sql: string; params?: unknown[] }> = [];
      let callCount = 0;
      const factory = (database: string): PgAdminClientLike => ({
        connect: async () => undefined,
        query: async (sql: string, params?: unknown[]) => {
          const idx = callCount++;
          queries.push({ db: database, sql, params });
          if (failOnQuery) {
            const err = failOnQuery(sql, idx);
            if (err) throw err;
          }
          if (sql.includes('FROM pg_db_role_setting')) {
            return {
              rows: [
                { role_name: 'mr_app_u', set_config: ['search_path=app_data, public'] },
                { role_name: null, set_config: ['timezone=Asia/Tokyo'] },
              ],
              rowCount: 2,
            };
          }
          if (sql.includes('datconnlimit') && sql.includes('FROM pg_database')) {
            return {
              rows: [{ datconnlimit: 7, has_explicit_acl: true, owner_name: 'mr_app_u' }],
              rowCount: 1,
            };
          }
          if (sql.includes('aclexplode(')) {
            return {
              rows: [
                // Owner CONNECT intentionally revoked; only CREATE remains
                {
                  grantor_name: 'mr_app_u',
                  grantee_name: 'mr_app_u',
                  privilege_type: 'CREATE',
                  is_grantable: false,
                },
                {
                  grantor_name: 'mr_app_u',
                  grantee_name: 'delegator_role',
                  privilege_type: 'CONNECT',
                  is_grantable: true,
                },
                {
                  grantor_name: 'delegator_role',
                  grantee_name: 'readonly_role',
                  privilege_type: 'CONNECT',
                  is_grantable: false,
                },
              ],
              rowCount: 3,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        end: async () => undefined,
      });
      return { queries, factory };
    };

    const spawnCalls: Array<{ cmd: string; args: string[]; stagedSql: string }> = [];
    const makeSpawn = (psqlExitCode = 0) =>
      ((cmd: string, args: string[]) => {
        const fIdx = args.indexOf('-f');
        const stagedSql = fIdx >= 0 ? fs.readFileSync(args[fIdx + 1], 'utf8') : '';
        spawnCalls.push({ cmd, args, stagedSql });

        const proc = new EventEmitter() as EventEmitter & {
          stderr: PassThrough;
          stdout: PassThrough;
        };
        proc.stderr = new PassThrough();
        proc.stdout = new PassThrough();
        setImmediate(() => {
          if (cmd === 'pg_dump') {
            proc.stdout.write('-- clean pg_dump output\n');
            proc.stdout.end();
          }
          if (cmd === 'psql' && psqlExitCode !== 0) {
            proc.stderr.write('psql: simulated schema conflict');
          }
          proc.emit('close', cmd === 'psql' ? psqlExitCode : 0);
        });
        return proc;
      }) as unknown as typeof import('node:child_process').spawn;

    // 1. Truncated gzip MUST fail decompression before any DB client or psql spawn
    const truncRecorder = createAdminRecorder();
    const truncDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      makeSpawn(0),
      truncRecorder.factory,
    );
    await expect(truncDriver.restoreFromFile('mr_app', 'mr_app_u', truncatedPath)).rejects.toThrow(
      /unexpected end of file/i,
    );
    expect(spawnCalls).toHaveLength(0);
    expect(truncRecorder.queries).toHaveLength(0);

    // 2. Valid gzip restores into clean staging DB, runs ownership SQL, swaps atomically, and drops old DB
    const okRecorder = createAdminRecorder();
    const okDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      makeSpawn(0),
      okRecorder.factory,
    );
    await okDriver.restoreFromFile('mr_app', 'mr_app_u', validPath);

    expect(spawnCalls).toHaveLength(1);
    const psqlArgs = spawnCalls[0].args;
    expect(spawnCalls[0].cmd).toBe('psql');
    expect(psqlArgs).toContain('--single-transaction');
    expect(psqlArgs).toContain('ON_ERROR_STOP=1');
    const targetDbArg = psqlArgs[psqlArgs.indexOf('-d') + 1];
    expect(targetDbArg).toMatch(/^mr_app_rst_[0-9a-f]{8}$/);
    expect(spawnCalls[0].stagedSql).toContain('INSERT INTO app_data.items VALUES (1);');
    expect(spawnCalls[0].stagedSql).toContain('ALTER SCHEMA %I OWNER TO %I');

    const sqlLog = okRecorder.queries.map((q) => `[${q.db}] ${q.sql}`);
    expect(sqlLog.some((s) => s.includes(`CREATE DATABASE "${targetDbArg}" OWNER "mr_app_u"`))).toBe(true);
    expect(sqlLog.some((s) => s.startsWith(`[${targetDbArg}] ALTER SCHEMA public OWNER TO "mr_app_u"`))).toBe(
      true,
    );

    const beginIdx = sqlLog.findIndex((s) => s === '[postgres] BEGIN');
    const disallowIdx = sqlLog.findIndex((s) =>
      s.includes('ALTER DATABASE "mr_app" WITH ALLOW_CONNECTIONS = false'),
    );
    const renameOldIdx = sqlLog.findIndex((s) =>
      /ALTER DATABASE "mr_app" RENAME TO "mr_app_old_[0-9a-f]{8}"/.test(s),
    );
    const renameStagingIdx = sqlLog.findIndex((s) =>
      s.includes(`ALTER DATABASE "${targetDbArg}" RENAME TO "mr_app"`),
    );
    const commitIdx = sqlLog.findIndex((s) => s === '[postgres] COMMIT');
    const dropOldIdx = sqlLog.findIndex((s) =>
      /DROP DATABASE IF EXISTS "mr_app_old_[0-9a-f]{8}"/.test(s),
    );

    expect(beginIdx).toBeGreaterThan(-1);
    expect(disallowIdx).toBeGreaterThan(beginIdx);
    const copyRoleSettingIdx = sqlLog.findIndex((s) =>
      s.includes(
        `ALTER ROLE "mr_app_u" IN DATABASE "${targetDbArg}" SET "search_path" TO 'app_data', 'public'`,
      ),
    );
    const copyDbSettingIdx = sqlLog.findIndex((s) =>
      s.includes(`ALTER DATABASE "${targetDbArg}" SET "timezone" TO 'Asia/Tokyo'`),
    );
    const copyConnLimitIdx = sqlLog.findIndex((s) =>
      s.includes(`ALTER DATABASE "${targetDbArg}" WITH CONNECTION LIMIT 7`),
    );
    const revokeOwnerIdx = sqlLog.findIndex((s) =>
      s.includes(`REVOKE ALL ON DATABASE "${targetDbArg}" FROM "mr_app_u"`),
    );
    const delegatorGrantIdx = sqlLog.findIndex((s) =>
      s.includes(
        `GRANT CONNECT ON DATABASE "${targetDbArg}" TO "delegator_role" WITH GRANT OPTION`,
      ),
    );
    const setAuthIdx = sqlLog.findIndex((s) =>
      s.includes(`SET LOCAL SESSION AUTHORIZATION 'delegator_role'`),
    );
    const copyReadonlyGrantIdx = sqlLog.findIndex((s) =>
      s.includes(`GRANT CONNECT ON DATABASE "${targetDbArg}" TO "readonly_role"`),
    );
    const resetAuthIdx = sqlLog.findIndex((s) =>
      s.includes(`SET LOCAL SESSION AUTHORIZATION DEFAULT`),
    );
    expect(copyRoleSettingIdx).toBeGreaterThan(disallowIdx);
    expect(copyDbSettingIdx).toBeGreaterThan(disallowIdx);
    expect(copyConnLimitIdx).toBeGreaterThan(disallowIdx);
    expect(revokeOwnerIdx).toBeGreaterThan(copyConnLimitIdx);
    expect(delegatorGrantIdx).toBeGreaterThan(revokeOwnerIdx);
    expect(setAuthIdx).toBeGreaterThan(delegatorGrantIdx);
    expect(copyReadonlyGrantIdx).toBeGreaterThan(setAuthIdx);
    expect(resetAuthIdx).toBeGreaterThan(copyReadonlyGrantIdx);
    // Revoked owner CONNECT must stay revoked inside the swap transaction
    expect(
      sqlLog
        .slice(disallowIdx, commitIdx)
        .some((s) => s.includes(`GRANT CONNECT ON DATABASE "${targetDbArg}" TO "mr_app_u"`)),
    ).toBe(false);
    expect(renameOldIdx).toBeGreaterThan(copyRoleSettingIdx);
    expect(renameOldIdx).toBeGreaterThan(copyDbSettingIdx);
    expect(renameOldIdx).toBeGreaterThan(resetAuthIdx);
    expect(renameStagingIdx).toBeGreaterThan(renameOldIdx);
    expect(commitIdx).toBeGreaterThan(renameStagingIdx);
    expect(dropOldIdx).toBeGreaterThan(commitIdx);

    // 3. Failing psql drops staging DB and never touches live database
    const failPsqlRecorder = createAdminRecorder();
    const failPsqlDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      makeSpawn(2),
      failPsqlRecorder.factory,
    );
    await expect(failPsqlDriver.restoreFromFile('mr_app', 'mr_app_u', validPath)).rejects.toThrow(
      /psql restore exited with code 2/,
    );
    const failPsqlLog = failPsqlRecorder.queries.map((q) => q.sql);
    expect(failPsqlLog.some((s) => s.includes('ALLOW_CONNECTIONS = false'))).toBe(false);
    expect(failPsqlLog.some((s) => /DROP DATABASE IF EXISTS "mr_app_rst_[0-9a-f]{8}"/.test(s))).toBe(true);

    // 4. Connection loss on second RENAME rolls back transaction (leaving original DB intact) and drops staging DB
    const failSwapRecorder = createAdminRecorder((sql) =>
      /RENAME TO "mr_app"$/.test(sql) ? new Error('Connection terminated unexpectedly') : null,
    );
    const failSwapDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      makeSpawn(0),
      failSwapRecorder.factory,
    );
    await expect(failSwapDriver.restoreFromFile('mr_app', 'mr_app_u', validPath)).rejects.toThrow(
      /Connection terminated unexpectedly/,
    );
    const swapRollbackLog = failSwapRecorder.queries.map((q) => q.sql);
    expect(swapRollbackLog).toContain('BEGIN');
    expect(swapRollbackLog).toContain('ROLLBACK');
    expect(swapRollbackLog).not.toContain('COMMIT');
    expect(swapRollbackLog.some((s) => /RENAME TO "mr_app"$/.test(s))).toBe(true);
    // Must not issue manual post-rename-back recovery because ROLLBACK atomically restores original DB
    expect(swapRollbackLog.some((s) => /ALTER DATABASE "mr_app_old_[0-9a-f]{8}" RENAME TO "mr_app"/.test(s))).toBe(
      false,
    );
    expect(swapRollbackLog.some((s) => /DROP DATABASE IF EXISTS "mr_app_rst_[0-9a-f]{8}"/.test(s))).toBe(true);

    // 4b. Busy database race (SQLSTATE 55006) rolls back and retries swap cleanly
    let sawBusyOnce = false;
    const busyRetryRecorder = createAdminRecorder((sql) => {
      if (!sawBusyOnce && /RENAME TO "mr_app_old_/.test(sql)) {
        sawBusyOnce = true;
        const err = new Error('database "mr_app" is being accessed by other users') as Error & {
          code?: string;
        };
        err.code = '55006';
        return err;
      }
      return null;
    });
    const busyRetryDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      makeSpawn(0),
      busyRetryRecorder.factory,
    );
    await expect(busyRetryDriver.restoreFromFile('mr_app', 'mr_app_u', validPath)).resolves.toBeUndefined();
    const busyLog = busyRetryRecorder.queries.map((q) => q.sql);
    expect(busyLog.filter((s) => s === 'BEGIN')).toHaveLength(2);
    expect(busyLog.filter((s) => s === 'ROLLBACK')).toHaveLength(1);
    expect(busyLog.filter((s) => s === 'COMMIT')).toHaveLength(1);

    // 5. backupToFile omits --clean/--if-exists and keeps --no-owner --no-acl
    const dumpArgsList: string[][] = [];
    const dumpSpawn = ((cmd: string, args: string[]) => {
      dumpArgsList.push(args);
      const proc = new EventEmitter() as EventEmitter & {
        stderr: PassThrough;
        stdout: PassThrough;
      };
      proc.stderr = new PassThrough();
      proc.stdout = new PassThrough();
      setImmediate(() => {
        proc.stdout.write('-- clean pg_dump output\n');
        proc.stdout.end();
        proc.emit('close', 0);
      });
      return proc;
    }) as unknown as typeof import('node:child_process').spawn;
    const dumpDriver = new RealPostgresAdminDriver(
      { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
      dumpSpawn,
    );
    const backupGzPath = path.join(tmpDir, 'out', 'clean-backup.sql.gz');
    await dumpDriver.backupToFile('mr_app', backupGzPath);
    expect(dumpArgsList[0]).toContain('--no-owner');
    expect(dumpArgsList[0]).toContain('--no-acl');
    expect(dumpArgsList[0]).not.toContain('--clean');
    expect(dumpArgsList[0]).not.toContain('--if-exists');

    // 6. Failing pg_dump in backupToFile waits for write stream close and leaves no partial .sql.gz or .tmp file
    const makeFailBackupSpawn = (endStdoutBeforeClose: boolean) =>
      (() => {
        const proc = new EventEmitter() as EventEmitter & {
          stderr: PassThrough;
          stdout: PassThrough;
        };
        proc.stderr = new PassThrough();
        proc.stdout = new PassThrough();
        setImmediate(() => {
          proc.stdout.write('-- partial dump\n');
          if (endStdoutBeforeClose) {
            proc.stdout.end();
          }
          proc.stderr.write('pg_dump: simulated server disconnect');
          proc.emit('close', 1);
        });
        return proc;
      }) as unknown as typeof import('node:child_process').spawn;

    for (const endStdout of [true, false]) {
      const failDriver = new RealPostgresAdminDriver(
        { host: 'postgres', port: 5432, user: 'postgres', password: 'pw' },
        makeFailBackupSpawn(endStdout),
      );
      const outPath = path.join(tmpDir, 'out', `failed-backup-${String(endStdout)}.sql.gz`);
      await expect(failDriver.backupToFile('mr_app', outPath)).rejects.toThrow(
        /pg_dump exited with code 1/,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fs.existsSync(outPath)).toBe(false);
      expect(fs.existsSync(`${outPath}.tmp`)).toBe(false);
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
