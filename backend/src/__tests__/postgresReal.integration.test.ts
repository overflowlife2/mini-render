import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { RealPostgresAdminDriver, splitPgGucList } from '../services/postgresService';

const PG_TEST_HOST = process.env.PG_TEST_HOST || '';
const PG_TEST_PORT = Number(process.env.PG_TEST_PORT || 5432);
const PG_TEST_USER = process.env.PG_TEST_USER || 'postgres';
const PG_TEST_PASSWORD = process.env.PG_TEST_PASSWORD || 'postgres';

describe.skipIf(!PG_TEST_HOST)('RealPostgresAdminDriver PostgreSQL 16 restore contract', () => {
  it('restores schemas/data from backup while preserving owner, settings, revokes, connlimit, and grantor chains', async () => {
    const adminCfg = {
      host: PG_TEST_HOST,
      port: PG_TEST_PORT,
      user: PG_TEST_USER,
      password: PG_TEST_PASSWORD,
    };
    const driver = new RealPostgresAdminDriver(adminCfg);
    const suffix = crypto.randomBytes(4).toString('hex');
    const dbName = `mr_pg16_${suffix}`;
    const ownerRole = `${dbName}_u`;
    const customOwnerRole = ` mr_owner_${suffix} `;
    const grantorRole = ` mr_grantor_${suffix} `;
    const readerRole = ` mr_reader_${suffix} `;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-pg16-real-'));
    const backupGzPath = path.join(tmpDir, `${dbName}.sql.gz`);

    const connectAdmin = async (database = 'postgres') => {
      const c = new Client({
        host: adminCfg.host,
        port: adminCfg.port,
        user: adminCfg.user,
        password: adminCfg.password,
        database,
      });
      await c.connect();
      return c;
    };

    const qIdent = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

    try {
      await driver.createRoleAndDatabase({
        dbName,
        username: ownerRole,
        password: 'OwnerPass123!',
        extensions: ['uuid-ossp'],
      });

      const pgAdmin = await connectAdmin('postgres');
      try {
        await pgAdmin.query(`CREATE ROLE ${qIdent(customOwnerRole)} WITH LOGIN PASSWORD 'CustomOwner123!'`);
        await pgAdmin.query(`CREATE ROLE ${qIdent(grantorRole)} WITH LOGIN PASSWORD 'GrantPass123!'`);
        await pgAdmin.query(`CREATE ROLE ${qIdent(readerRole)} WITH LOGIN PASSWORD 'ReadPass123!'`);
      } finally {
        await pgAdmin.end();
      }

      const dbAdmin = await connectAdmin(dbName);
      try {
        await dbAdmin.query(`SET LOCAL ROLE ${qIdent(ownerRole)}`);
        await dbAdmin.query(`CREATE SCHEMA app_data`);
        await dbAdmin.query(`CREATE TABLE app_data.v1 (id uuid DEFAULT uuid_generate_v4(), note text)`);
        await dbAdmin.query(`INSERT INTO app_data.v1 (note) VALUES ('from-backup')`);
      } finally {
        await dbAdmin.end();
      }

      await driver.backupToFile(dbName, backupGzPath);

      // Post-backup schema additions and live DB metadata/ACL customizations
      const postDb = await connectAdmin(dbName);
      try {
        await postDb.query(`CREATE TABLE app_data.v2 (id int)`);
        await postDb.query(`UPDATE app_data.v1 SET note = 'mutated-after-backup'`);
      } finally {
        await postDb.end();
      }

      const metaAdmin = await connectAdmin('postgres');
      try {
        await metaAdmin.query(`ALTER DATABASE ${qIdent(dbName)} OWNER TO ${qIdent(customOwnerRole)}`);
        await metaAdmin.query(`ALTER ROLE ${qIdent(ownerRole)} IN DATABASE ${qIdent(dbName)} SET search_path TO 'app_data', 'public'`);
        await metaAdmin.query(`ALTER DATABASE ${qIdent(dbName)} SET timezone TO 'Asia/Tokyo'`);
        await metaAdmin.query(`ALTER DATABASE ${qIdent(dbName)} WITH CONNECTION LIMIT 7`);
        await metaAdmin.query(`GRANT CONNECT ON DATABASE ${qIdent(dbName)} TO ${qIdent(ownerRole)}`);
        await metaAdmin.query(`REVOKE CONNECT ON DATABASE ${qIdent(dbName)} FROM ${qIdent(customOwnerRole)}`);
        await metaAdmin.query(`GRANT CONNECT ON DATABASE ${qIdent(dbName)} TO ${qIdent(grantorRole)} WITH GRANT OPTION`);
        await metaAdmin.query(`SET SESSION AUTHORIZATION '${grantorRole.replace(/'/g, "''")}'`);
        await metaAdmin.query(`GRANT CONNECT ON DATABASE ${qIdent(dbName)} TO ${qIdent(readerRole)}`);
        await metaAdmin.query(`RESET SESSION AUTHORIZATION`);
      } finally {
        await metaAdmin.end();
      }

      await driver.restoreFromFile(dbName, ownerRole, backupGzPath);

      const verifyDb = await connectAdmin(dbName);
      try {
        const tablesRes = await verifyDb.query<{ relname: string }>(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app_data' ORDER BY c.relname`,
        );
        expect(tablesRes.rows.map((r) => r.relname)).toEqual(['v1']);

        const rowsRes = await verifyDb.query<{ note: string }>('SELECT note FROM app_data.v1');
        expect(rowsRes.rows.map((r) => r.note)).toEqual(['from-backup']);
      } finally {
        await verifyDb.end();
      }

      // Live connection as ownerRole verifies copied timezone and unqualified search_path behavior
      const appClient = new Client({
        host: adminCfg.host,
        port: adminCfg.port,
        user: ownerRole,
        password: 'OwnerPass123!',
        database: dbName,
      });
      await appClient.connect();
      try {
        const tzRes = await appClient.query<Record<string, string>>('SHOW timezone');
        expect(Object.values(tzRes.rows[0] || {})[0]).toBe('Asia/Tokyo');

        const unqualifiedRes = await appClient.query<{ note: string }>('SELECT note FROM v1');
        expect(unqualifiedRes.rows.map((r) => r.note)).toEqual(['from-backup']);
      } finally {
        await appClient.end();
      }

      const verifyPg = await connectAdmin('postgres');
      try {
        const dbMetaRes = await verifyPg.query<{ datconnlimit: number; owner_name: string }>(
          'SELECT datconnlimit, pg_get_userbyid(datdba) AS owner_name FROM pg_database WHERE datname = $1',
          [dbName],
        );
        expect(dbMetaRes.rows[0]).toEqual({ datconnlimit: 7, owner_name: customOwnerRole });

        const settingsRes = await verifyPg.query<{ role_name: string | null; set_config: string[] | null }>(
          `SELECT r.rolname AS role_name, rs.setconfig AS set_config
           FROM pg_db_role_setting rs
           JOIN pg_database d ON d.oid = rs.setdatabase
           LEFT JOIN pg_roles r ON r.oid = rs.setrole
           WHERE d.datname = $1`,
          [dbName],
        );
        const findSettingValue = (entries: string[] | null | undefined, paramName: string): string | undefined => {
          const target = paramName.toLowerCase();
          for (const entry of entries || []) {
            const eqIdx = entry.indexOf('=');
            if (eqIdx > 0 && entry.slice(0, eqIdx).toLowerCase() === target) {
              return entry.slice(eqIdx + 1);
            }
          }
          return undefined;
        };

        const roleRow = settingsRes.rows.find((row) => row.role_name === ownerRole);
        const searchPathVal = findSettingValue(roleRow?.set_config, 'search_path');
        expect(searchPathVal).toBeDefined();
        expect(splitPgGucList(searchPathVal!)).toEqual([
          'app_data',
          'public',
        ]);

        const dbRow = settingsRes.rows.find((row) => row.role_name === null);
        expect(findSettingValue(dbRow?.set_config, 'timezone')).toBe('Asia/Tokyo');

        const privRes = await verifyPg.query<{
          custom_owner_connect: boolean;
          app_role_connect: boolean;
          reader_connect: boolean;
        }>(
          `SELECT
             has_database_privilege($1, $4, 'CONNECT') AS custom_owner_connect,
             has_database_privilege($2, $4, 'CONNECT') AS app_role_connect,
             has_database_privilege($3, $4, 'CONNECT') AS reader_connect`,
          [customOwnerRole, ownerRole, readerRole, dbName],
        );
        expect(privRes.rows[0]).toEqual({
          custom_owner_connect: false,
          app_role_connect: true,
          reader_connect: true,
        });

        // Revoking grantor CASCADE must cascade to readerRole, proving exact grantor preservation
        await verifyPg.query(
          `REVOKE CONNECT ON DATABASE ${qIdent(dbName)} FROM ${qIdent(grantorRole)} CASCADE`,
        );
        const afterCascadeRes = await verifyPg.query<{ reader_connect: boolean }>(
          `SELECT has_database_privilege($1, $2, 'CONNECT') AS reader_connect`,
          [readerRole, dbName],
        );
        expect(afterCascadeRes.rows[0]?.reader_connect).toBe(false);
      } finally {
        await verifyPg.end();
      }
    } finally {
      await driver.dropDatabaseAndRole(dbName, ownerRole).catch(() => undefined);
      const cleanup = await connectAdmin('postgres').catch(() => null);
      if (cleanup) {
        await cleanup.query(`DROP ROLE IF EXISTS ${qIdent(readerRole)}`).catch(() => undefined);
        await cleanup.query(`DROP ROLE IF EXISTS ${qIdent(grantorRole)}`).catch(() => undefined);
        await cleanup.query(`DROP ROLE IF EXISTS ${qIdent(customOwnerRole)}`).catch(() => undefined);
        await cleanup.end().catch(() => undefined);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
