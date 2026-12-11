import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Client, type QueryResult } from 'pg';
import type { SqliteDb } from '../db/sqlite';
import { decrypt, encrypt, generateDbPassword } from '../utils/crypto';
import { isValidPgIdentifier, toPgIdentifier } from '../utils/slug';
import { isValidCronExpression } from '../utils/cronParser';
import type { AppService } from './appService';
import type { DeployService } from './deployService';
import type { SettingsService } from './settingsService';
import { logger } from '../utils/logger';

export const ALLOWED_PG_EXTENSIONS = new Set([
  'uuid-ossp',
  'pgcrypto',
  'pg_trgm',
  'citext',
  'hstore',
  'pg_stat_statements',
  'vector',
]);

export interface TableColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
}

export interface TableSchemaInfo {
  tableName: string;
  estimatedRows: number;
  totalSizeBytes: number;
  columns: TableColumnInfo[];
}

export interface DatabaseSchemaResult {
  sizeBytes: number;
  tables: TableSchemaInfo[];
}

export interface QueryExecutionResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  durationMs: number;
  command: string;
}

export interface ManagedDatabaseRecord {
  id: string;
  name: string;
  engine: 'postgres' | 'redis';
  dbName: string;
  username: string;
  parentId: string | null;
  extensions: string[];
  externalEnabled: boolean;
  backupSchedule: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
}

export interface DatabaseConnectionInfo {
  id: string;
  name: string;
  engine: 'postgres' | 'redis';
  host: string;
  port: number;
  dbName: string;
  username: string;
  password: string;
  internalUrl: string;
  externalUrl: string | null;
}

export interface DbBackupRecord {
  id: string;
  databaseId: string;
  filename: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
}

export interface IPostgresAdminDriver {
  readonly isMock: boolean;
  ping(): Promise<boolean>;
  createRoleAndDatabase(opts: {
    dbName: string;
    username: string;
    password: string;
    extensions: string[];
  }): Promise<void>;
  cloneDatabase(opts: {
    sourceDbName: string;
    targetDbName: string;
    targetUsername: string;
    targetPassword: string;
    extensions: string[];
  }): Promise<void>;
  dropDatabaseAndRole(dbName: string, username: string): Promise<void>;
  getDatabaseMetrics(dbName: string): Promise<{ sizeBytes: number }>;
  listTables(dbName: string, username: string, password: string): Promise<TableSchemaInfo[]>;
  executeQueryAsRole(
    dbName: string,
    username: string,
    password: string,
    sql: string,
  ): Promise<QueryExecutionResult>;
  backupToFile(dbName: string, outputGzPath: string): Promise<number>;
  restoreFromFile(dbName: string, username: string, inputGzPath: string): Promise<void>;
}

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function quotePgIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(ident)) {
    throw new Error(`Unsafe PostgreSQL identifier: "${ident}"`);
  }
  return `"${ident}"`;
}

export interface PgConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface PgAdminClientLike {
  connect(): Promise<unknown>;
  query(sql: string, params?: unknown[]): Promise<Pick<QueryResult, 'rows' | 'rowCount'>>;
  end(): Promise<void>;
}

export interface DbRoleSettingRow {
  roleName: string | null;
  setConfig: string[] | null;
}

export interface DbAclEntry {
  grantorName?: string | null;
  granteeName: string | null;
  privilegeType: string;
  isGrantable: boolean;
}

export interface DbMetadataCopyInput {
  ownerName?: string | null;
  connectionLimit: number | null;
  aclEntries: DbAclEntry[];
  hasExplicitAcl?: boolean;
}

const ALLOWED_DB_PRIVILEGES = new Set(['CONNECT', 'CREATE', 'TEMPORARY']);

interface NormalizedDbAclEntry {
  grantorName: string | null;
  granteeName: string | null;
  privilegeType: string;
  isGrantable: boolean;
  ord: number;
}

function orderDbAclEntries(entries: DbAclEntry[], ownerName: string | null): NormalizedDbAclEntry[] {
  const remaining: NormalizedDbAclEntry[] = [];
  entries.forEach((entry, idx) => {
    const priv = entry.privilegeType.trim().toUpperCase();
    if (!ALLOWED_DB_PRIVILEGES.has(priv)) return;
    remaining.push({
      grantorName:
        entry.grantorName && entry.grantorName.length > 0 ? entry.grantorName : null,
      granteeName: entry.granteeName ?? null,
      privilegeType: priv,
      isGrantable: Boolean(entry.isGrantable),
      ord: idx,
    });
  });

  const ordered: NormalizedDbAclEntry[] = [];
  const grantableHolders = new Map<string, Set<string>>();
  for (const priv of ALLOWED_DB_PRIVILEGES) {
    const set = new Set<string>();
    if (ownerName) set.add(ownerName);
    grantableHolders.set(priv, set);
  }

  let pool = remaining;
  let wave = 0;
  while (pool.length > 0) {
    const ready: NormalizedDbAclEntry[] = [];
    const nextPool: NormalizedDbAclEntry[] = [];

    for (const item of pool) {
      const isOwnerGrant = !item.grantorName || (ownerName !== null && item.grantorName === ownerName);
      const holders = grantableHolders.get(item.privilegeType)!;
      const canGrant = wave === 0 ? isOwnerGrant : Boolean(item.grantorName && holders.has(item.grantorName));
      if (canGrant) {
        ready.push(item);
      } else {
        nextPool.push(item);
      }
    }

    if (ready.length === 0) {
      if (wave === 0) {
        wave++;
        continue;
      }
      break;
    }

    // Emit WITH GRANT OPTION grants before regular grants within the same delegation wave
    ready.sort((a, b) => Number(b.isGrantable) - Number(a.isGrantable) || a.ord - b.ord);
    for (const item of ready) {
      ordered.push(item);
      if (item.isGrantable && item.granteeName) {
        grantableHolders.get(item.privilegeType)!.add(item.granteeName);
      }
    }

    pool = nextPool;
    wave++;
  }

  // Append any remaining entries (e.g. inherited GRANT OPTION via role membership) in original order
  for (const item of pool) {
    ordered.push(item);
  }

  return ordered;
}

export function buildCopyDbMetadataSql(targetDbName: string, meta: DbMetadataCopyInput): string[] {
  if (!isValidPgIdentifier(targetDbName)) {
    throw new Error(`Invalid PostgreSQL database identifier: "${targetDbName}"`);
  }
  const quotedDb = quotePgIdent(targetDbName);
  const ownerName = meta.ownerName && meta.ownerName.length > 0 ? meta.ownerName : null;
  const stmts: string[] = [];

  if (
    typeof meta.connectionLimit === 'number' &&
    Number.isInteger(meta.connectionLimit) &&
    meta.connectionLimit >= 0
  ) {
    stmts.push(`ALTER DATABASE ${quotedDb} WITH CONNECTION LIMIT ${meta.connectionLimit}`);
  }

  if (meta.hasExplicitAcl || meta.aclEntries.length > 0) {
    stmts.push(`REVOKE ALL ON DATABASE ${quotedDb} FROM PUBLIC`);
    if (ownerName) {
      stmts.push(`REVOKE ALL ON DATABASE ${quotedDb} FROM ${quotePgDoubleIdent(ownerName)}`);
    }

    const seen = new Set<string>();
    const ordered = orderDbAclEntries(meta.aclEntries, ownerName);
    for (const entry of ordered) {
      const dedupKey = `${entry.grantorName ?? ''}\0${entry.granteeName ?? ''}\0${entry.privilegeType}\0${entry.isGrantable}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const grantStmt =
        entry.granteeName === null
          ? `GRANT ${entry.privilegeType} ON DATABASE ${quotedDb} TO PUBLIC`
          : `GRANT ${entry.privilegeType} ON DATABASE ${quotedDb} TO ${quotePgDoubleIdent(entry.granteeName)}${
              entry.isGrantable ? ' WITH GRANT OPTION' : ''
            }`;

      if (entry.grantorName && (!ownerName || entry.grantorName !== ownerName)) {
        stmts.push(`SET LOCAL SESSION AUTHORIZATION ${escapeSqlLiteral(entry.grantorName)}`);
        stmts.push(grantStmt);
        stmts.push('SET LOCAL SESSION AUTHORIZATION DEFAULT');
      } else {
        stmts.push(grantStmt);
      }
    }
  }

  return stmts;
}

const GUC_LIST_QUOTE_PARAMS = new Set([
  'local_preload_libraries',
  'output_plugin_libraries',
  'search_path',
  'session_preload_libraries',
  'shared_preload_libraries',
  'temp_tablespaces',
  'unix_socket_directories',
]);

function quotePgDoubleIdent(ident: string): string {
  if (!ident || ident.includes('\0')) {
    throw new Error('Invalid PostgreSQL identifier');
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

function quotePgConfigParam(param: string): string {
  const parts = param.split('.');
  if (parts.length === 0 || parts.some((p) => !p)) {
    throw new Error(`Invalid PostgreSQL configuration parameter: "${param}"`);
  }
  return parts.map(quotePgDoubleIdent).join('.');
}

export function splitPgGucList(raw: string): string[] {
  const out: string[] = [];
  const len = raw.length;
  let i = 0;

  while (i < len) {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) {
      i++;
    }
    if (i >= len) break;

    if (raw[i] === '"') {
      i++;
      let item = '';
      while (i < len) {
        if (raw[i] === '"') {
          if (i + 1 < len && raw[i + 1] === '"') {
            item += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        item += raw[i++];
      }
      out.push(item);
      while (i < len && raw[i] !== ',') i++;
      if (i < len && raw[i] === ',') i++;
    } else {
      let item = '';
      while (i < len && raw[i] !== ',') {
        item += raw[i++];
      }
      const trimmed = item.trim();
      if (trimmed.length > 0) {
        out.push(trimmed);
      }
      if (i < len && raw[i] === ',') i++;
    }
  }

  return out;
}

export function buildCopyDbRoleSettingsSql(targetDbName: string, rows: DbRoleSettingRow[]): string[] {
  if (!isValidPgIdentifier(targetDbName)) {
    throw new Error(`Invalid PostgreSQL database identifier: "${targetDbName}"`);
  }
  const stmts: string[] = [];
  const quotedDb = quotePgIdent(targetDbName);

  for (const row of rows) {
    for (const entry of row.setConfig || []) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx <= 0) continue;
      const paramName = entry.slice(0, eqIdx).trim();
      const rawValue = entry.slice(eqIdx + 1);
      if (!paramName) continue;

      let valueSql: string;
      if (GUC_LIST_QUOTE_PARAMS.has(paramName.toLowerCase())) {
        const items = splitPgGucList(rawValue);
        valueSql = items.length > 0 ? items.map(escapeSqlLiteral).join(', ') : "''";
      } else {
        valueSql = escapeSqlLiteral(rawValue);
      }

      const quotedParam = quotePgConfigParam(paramName);
      if (row.roleName === null) {
        stmts.push(`ALTER DATABASE ${quotedDb} SET ${quotedParam} TO ${valueSql}`);
      } else {
        stmts.push(
          `ALTER ROLE ${quotePgDoubleIdent(row.roleName)} IN DATABASE ${quotedDb} SET ${quotedParam} TO ${valueSql}`,
        );
      }
    }
  }

  return stmts;
}

export function buildRestoreStagingDbNames(dbName: string): {
  stagingDbName: string;
  oldDbName: string;
} {
  if (!isValidPgIdentifier(dbName)) {
    throw new Error(`Invalid PostgreSQL database identifier: "${dbName}"`);
  }
  const suffix = crypto.randomBytes(4).toString('hex');
  const base = dbName.slice(0, 35).replace(/_+$/, '') || 'db';
  return {
    stagingDbName: `${base}_rst_${suffix}`,
    oldDbName: `${base}_old_${suffix}`,
  };
}

export function buildRestorePsqlArgs(adminCfg: PgConnectionConfig, dbName: string): string[] {
  if (!isValidPgIdentifier(dbName)) {
    throw new Error(`Invalid PostgreSQL database identifier: "${dbName}"`);
  }
  return [
    '-h',
    adminCfg.host,
    '-p',
    String(adminCfg.port),
    '-U',
    adminCfg.user,
    '-d',
    dbName,
    '--single-transaction',
    '-v',
    'ON_ERROR_STOP=1',
  ];
}

export function buildRestoreOwnershipSql(username: string): string {
  if (!isValidPgIdentifier(username)) {
    throw new Error(`Invalid PostgreSQL role identifier: "${username}"`);
  }
  const litRole = escapeSqlLiteral(username);
  return `
DO $$
DECLARE
  schema_rec record;
  rec record;
BEGIN
  FOR schema_rec IN
    SELECT n.nspname
    FROM pg_namespace n
    WHERE n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\'
      AND n.nspname <> 'information_schema'
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_namespace'::regclass
          AND d.objid = n.oid
          AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO %I', schema_rec.nspname, ${litRole});
    EXECUTE format('GRANT ALL ON SCHEMA %I TO %I', schema_rec.nspname, ${litRole});

    FOR rec IN
      SELECT c.relkind, c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = schema_rec.nspname
        AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_class'::regclass
            AND d.objid = c.oid
            AND d.deptype = 'e'
        )
    LOOP
      IF rec.relkind IN ('r', 'p') THEN
        EXECUTE format('ALTER TABLE %I.%I OWNER TO %I', schema_rec.nspname, rec.relname, ${litRole});
      ELSIF rec.relkind = 'S' THEN
        EXECUTE format('ALTER SEQUENCE %I.%I OWNER TO %I', schema_rec.nspname, rec.relname, ${litRole});
      ELSIF rec.relkind = 'v' THEN
        EXECUTE format('ALTER VIEW %I.%I OWNER TO %I', schema_rec.nspname, rec.relname, ${litRole});
      ELSIF rec.relkind = 'm' THEN
        EXECUTE format('ALTER MATERIALIZED VIEW %I.%I OWNER TO %I', schema_rec.nspname, rec.relname, ${litRole});
      ELSIF rec.relkind = 'f' THEN
        EXECUTE format('ALTER FOREIGN TABLE %I.%I OWNER TO %I', schema_rec.nspname, rec.relname, ${litRole});
      END IF;
    END LOOP;

    FOR rec IN
      SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = schema_rec.nspname
        AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_proc'::regclass
            AND d.objid = p.oid
            AND d.deptype = 'e'
        )
    LOOP
      EXECUTE format('ALTER ROUTINE %I.%I(%s) OWNER TO %I', schema_rec.nspname, rec.proname, rec.args, ${litRole});
    END LOOP;

    FOR rec IN
      SELECT t.typname
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = schema_rec.nspname
        AND (
          t.typtype IN ('e', 'd')
          OR (
            t.typtype = 'c'
            AND NOT EXISTS (
              SELECT 1 FROM pg_class rc
              WHERE rc.reltype = t.oid
                AND rc.relkind IN ('r', 'p', 'v', 'm', 'f')
            )
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_type'::regclass
            AND d.objid = t.oid
            AND d.deptype = 'e'
        )
    LOOP
      EXECUTE format('ALTER TYPE %I.%I OWNER TO %I', schema_rec.nspname, rec.typname, ${litRole});
    END LOOP;

    EXECUTE format('GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I TO %I', schema_rec.nspname, ${litRole});
    EXECUTE format('GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I TO %I', schema_rec.nspname, ${litRole});
    EXECUTE format('GRANT ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA %I TO %I', schema_rec.nspname, ${litRole});
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT ALL ON TABLES TO %I', ${litRole}, schema_rec.nspname, ${litRole});
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT ALL ON SEQUENCES TO %I', ${litRole}, schema_rec.nspname, ${litRole});
    EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT ALL ON FUNCTIONS TO %I', ${litRole}, schema_rec.nspname, ${litRole});
  END LOOP;
END $$;
`.trim();
}

export class RealPostgresAdminDriver implements IPostgresAdminDriver {
  readonly isMock = false;

  constructor(
    private readonly adminCfg: PgConnectionConfig,
    private readonly spawnFn: typeof spawn = spawn,
    private readonly adminClientFactory?: (database: string) => PgAdminClientLike,
  ) {}

  private async withAdminClient<T>(
    database: string,
    fn: (client: PgAdminClientLike) => Promise<T>,
  ): Promise<T> {
    const client: PgAdminClientLike = this.adminClientFactory
      ? this.adminClientFactory(database)
      : new Client({
          host: this.adminCfg.host,
          port: this.adminCfg.port,
          user: this.adminCfg.user,
          password: this.adminCfg.password,
          database,
          connectionTimeoutMillis: 5000,
        });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async ping(): Promise<boolean> {
    try {
      await this.withAdminClient('postgres', async (client) => {
        await client.query('SELECT 1');
      });
      return true;
    } catch {
      return false;
    }
  }

  async createRoleAndDatabase(opts: {
    dbName: string;
    username: string;
    password: string;
    extensions: string[];
  }): Promise<void> {
    if (!isValidPgIdentifier(opts.dbName) || !isValidPgIdentifier(opts.username)) {
      throw new Error('Invalid PostgreSQL identifier');
    }

    await this.withAdminClient('postgres', async (client) => {
      const roleCheck = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [opts.username]);
      if (roleCheck.rowCount === 0) {
        await client.query(
          `CREATE ROLE ${quotePgIdent(opts.username)} WITH LOGIN PASSWORD ${escapeSqlLiteral(opts.password)} NOSUPERUSER NOCREATEDB NOCREATEROLE`,
        );
      } else {
        await client.query(
          `ALTER ROLE ${quotePgIdent(opts.username)} WITH PASSWORD ${escapeSqlLiteral(opts.password)}`,
        );
      }

      const dbCheck = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [opts.dbName]);
      if (dbCheck.rowCount === 0) {
        await client.query(
          `CREATE DATABASE ${quotePgIdent(opts.dbName)} OWNER ${quotePgIdent(opts.username)}`,
        );
      }
      await client.query(`REVOKE ALL ON DATABASE ${quotePgIdent(opts.dbName)} FROM PUBLIC`);
      await client.query(
        `GRANT ALL PRIVILEGES ON DATABASE ${quotePgIdent(opts.dbName)} TO ${quotePgIdent(opts.username)}`,
      );
    });

    await this.withAdminClient(opts.dbName, async (client) => {
      await client.query(`ALTER SCHEMA public OWNER TO ${quotePgIdent(opts.username)}`);
      await client.query(`GRANT ALL ON SCHEMA public TO ${quotePgIdent(opts.username)}`);
      for (const ext of opts.extensions) {
        if (!ALLOWED_PG_EXTENSIONS.has(ext)) {
          throw new Error(`Disallowed PostgreSQL extension: ${ext}`);
        }
        await client.query(`CREATE EXTENSION IF NOT EXISTS ${quotePgIdent(ext)}`);
      }
    });
  }

  async cloneDatabase(opts: {
    sourceDbName: string;
    targetDbName: string;
    targetUsername: string;
    targetPassword: string;
    extensions: string[];
  }): Promise<void> {
    await this.createRoleAndDatabase({
      dbName: opts.targetDbName,
      username: opts.targetUsername,
      password: opts.targetPassword,
      extensions: opts.extensions,
    });

    // Two-phase staging: complete pg_dump to temp file first so a mid-dump crash
    // never sends premature EOF to `psql --single-transaction` and commits partial data.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-pg-clone-'));
    const tempSqlPath = path.join(tempDir, 'clone.sql');
    try {
      await new Promise<void>((resolve, reject) => {
        const dump = this.spawnFn(
          'pg_dump',
          [
            '-h',
            this.adminCfg.host,
            '-p',
            String(this.adminCfg.port),
            '-U',
            this.adminCfg.user,
            '--no-owner',
            '--no-acl',
            opts.sourceDbName,
          ],
          { env: { ...process.env, PGPASSWORD: this.adminCfg.password } },
        );

        let errOut = '';
        dump.stderr.on('data', (c) => {
          errOut += c.toString();
        });

        const out = fs.createWriteStream(tempSqlPath);
        const pipePromise = pipeline(dump.stdout, out);
        const exitPromise = new Promise<void>((resExit, rejExit) => {
          dump.on('error', rejExit);
          dump.on('close', (code) => {
            if (code === 0) resExit();
            else rejExit(new Error(`pg_dump exited with code ${code}: ${errOut}`));
          });
        });

        Promise.all([pipePromise, exitPromise]).then(() => resolve()).catch(reject);
      });

      fs.appendFileSync(tempSqlPath, `\n${buildRestoreOwnershipSql(opts.targetUsername)}\n`, 'utf8');
      await this.runPsqlFile(opts.targetDbName, tempSqlPath);
    } catch (err) {
      await this.dropDatabaseAndRole(opts.targetDbName, opts.targetUsername).catch(() => undefined);
      throw err;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async dropDatabaseAndRole(dbName: string, username: string): Promise<void> {
    if (!isValidPgIdentifier(dbName) || !isValidPgIdentifier(username)) {
      throw new Error('Invalid PostgreSQL identifier');
    }
    await this.withAdminClient('postgres', async (client) => {
      await client.query(
        'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await client.query(`DROP DATABASE IF EXISTS ${quotePgIdent(dbName)}`);
      await client.query(`DROP ROLE IF EXISTS ${quotePgIdent(username)}`);
    });
  }

  async getDatabaseMetrics(dbName: string): Promise<{ sizeBytes: number }> {
    return this.withAdminClient('postgres', async (client) => {
      const res = await client.query('SELECT pg_database_size($1) AS size_bytes', [dbName]);
      return { sizeBytes: Number(res.rows[0]?.size_bytes || 0) };
    });
  }

  async listTables(dbName: string, username: string, password: string): Promise<TableSchemaInfo[]> {
    const client = new Client({
      host: this.adminCfg.host,
      port: this.adminCfg.port,
      user: username,
      password,
      database: dbName,
      connectionTimeoutMillis: 5000,
    });
    await client.connect();
    try {
      const tablesRes = await client.query<{
        table_name: string;
        estimated_rows: string;
        total_size_bytes: string;
      }>(`
        SELECT
          c.relname AS table_name,
          GREATEST(c.reltuples::bigint, 0)::text AS estimated_rows,
          pg_total_relation_size(c.oid)::text AS total_size_bytes
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        ORDER BY c.relname ASC
      `);

      const colsRes = await client.query<{
        table_name: string;
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(`
        SELECT
          table_name,
          column_name,
          data_type,
          is_nullable,
          column_default
        FROM information_schema.columns
        WHERE table_schema = 'public'
        ORDER BY table_name ASC, ordinal_position ASC
      `);

      const colsByTable = new Map<string, TableColumnInfo[]>();
      for (const row of colsRes.rows) {
        const list = colsByTable.get(row.table_name) || [];
        list.push({
          name: row.column_name,
          dataType: row.data_type,
          nullable: row.is_nullable === 'YES',
          defaultValue: row.column_default,
        });
        colsByTable.set(row.table_name, list);
      }

      return tablesRes.rows.map((t) => ({
        tableName: t.table_name,
        estimatedRows: Number(t.estimated_rows || 0),
        totalSizeBytes: Number(t.total_size_bytes || 0),
        columns: colsByTable.get(t.table_name) || [],
      }));
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async executeQueryAsRole(
    dbName: string,
    username: string,
    password: string,
    sql: string,
  ): Promise<QueryExecutionResult> {
    const start = Date.now();
    const client = new Client({
      host: this.adminCfg.host,
      port: this.adminCfg.port,
      user: username,
      password,
      database: dbName,
      connectionTimeoutMillis: 5000,
    });
    await client.connect();
    try {
      await client.query('SET statement_timeout = 10000');
      const result = await client.query(sql);
      const lastResult: QueryResult = Array.isArray(result) ? result[result.length - 1] : result;
      return {
        columns: lastResult.fields.map((f: { name: string }) => f.name),
        rows: lastResult.rows.slice(0, 500) as Array<Record<string, unknown>>,
        rowCount: lastResult.rowCount ?? lastResult.rows.length,
        durationMs: Date.now() - start,
        command: lastResult.command || 'QUERY',
      };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async backupToFile(dbName: string, outputGzPath: string): Promise<number> {
    if (!isValidPgIdentifier(dbName)) {
      throw new Error(`Invalid PostgreSQL database identifier: "${dbName}"`);
    }
    fs.mkdirSync(path.dirname(outputGzPath), { recursive: true });
    const tmpGzPath = `${outputGzPath}.tmp`;
    try {
      const dump = this.spawnFn(
        'pg_dump',
        [
          '-h',
          this.adminCfg.host,
          '-p',
          String(this.adminCfg.port),
          '-U',
          this.adminCfg.user,
          '--no-owner',
          '--no-acl',
          dbName,
        ],
        { env: { ...process.env, PGPASSWORD: this.adminCfg.password } },
      );

      let stderr = '';
      dump.stderr.on('data', (c) => {
        stderr += c.toString();
      });

      const gzip = zlib.createGzip();
      const out = fs.createWriteStream(tmpGzPath);
      const outClosed = new Promise<void>((resolve) => {
        if (out.closed) resolve();
        else out.once('close', () => resolve());
      });

      const pipePromise = pipeline(dump.stdout, gzip, out);
      const exitPromise = new Promise<void>((resExit, rejExit) => {
        dump.on('error', (spawnErr) => {
          if (dump.stdout && !dump.stdout.destroyed) {
            dump.stdout.destroy();
          }
          if (!out.closed) {
            out.destroy();
          }
          rejExit(spawnErr);
        });
        dump.on('close', (code) => {
          if (code === 0) {
            resExit();
          } else {
            if (dump.stdout && !dump.stdout.destroyed) {
              dump.stdout.destroy();
            }
            rejExit(new Error(`pg_dump exited with code ${code}: ${stderr}`));
          }
        });
      });

      const [exitRes, pipeRes] = await Promise.allSettled([exitPromise, pipePromise]);
      if (!out.closed) {
        out.destroy();
      }
      await outClosed;

      if (exitRes.status === 'rejected') {
        throw exitRes.reason;
      }
      if (pipeRes.status === 'rejected') {
        throw pipeRes.reason;
      }

      fs.renameSync(tmpGzPath, outputGzPath);
      return fs.statSync(outputGzPath).size;
    } catch (err) {
      fs.rmSync(tmpGzPath, { force: true });
      throw err;
    }
  }

  /**
   * Restores a `.sql.gz` backup into a clean staging database and swaps it into place atomically.
   *
   * Restore contract:
   * - Restored from backup snapshot: schemas, tables, sequences, views, routines, types, extensions, data.
   * - Preserved from the pre-restore live database (copied inside the `BEGIN ... COMMIT` swap transaction):
   *   database owner (`datdba`), connection limit (`datconnlimit`), database ACLs (`datacl`, including
   *   revoked owner/PUBLIC grants and `grantor` delegation chains), and DB/role runtime settings (`pg_db_role_setting`).
   */
  async restoreFromFile(dbName: string, username: string, inputGzPath: string): Promise<void> {
    if (!isValidPgIdentifier(dbName) || !isValidPgIdentifier(username)) {
      throw new Error('Invalid PostgreSQL identifier');
    }
    if (!fs.existsSync(inputGzPath)) {
      throw new Error(`Backup file not found: ${inputGzPath}`);
    }

    // Stage & verify full gzip decompression to a temporary SQL file BEFORE touching PostgreSQL,
    // so a truncated/corrupt gzip archive never modifies any database state.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-pg-restore-'));
    const tempSqlPath = path.join(tempDir, 'restore.sql');
    const { stagingDbName, oldDbName } = buildRestoreStagingDbNames(dbName);
    let stagingCreated = false;

    try {
      await pipeline(
        fs.createReadStream(inputGzPath),
        zlib.createGunzip(),
        fs.createWriteStream(tempSqlPath),
      );

      fs.appendFileSync(tempSqlPath, `\n${buildRestoreOwnershipSql(username)}\n`, 'utf8');

      // 1. Provision a clean empty staging DB so older backups restore cleanly even if newer
      //    tables/objects were later added to custom schemas (e.g. app_data) on the live DB.
      await this.withAdminClient('postgres', async (client) => {
        await client.query(
          `CREATE DATABASE ${quotePgIdent(stagingDbName)} OWNER ${quotePgIdent(username)}`,
        );
        stagingCreated = true;
        await client.query(`REVOKE ALL ON DATABASE ${quotePgIdent(stagingDbName)} FROM PUBLIC`);
        await client.query(
          `GRANT ALL PRIVILEGES ON DATABASE ${quotePgIdent(stagingDbName)} TO ${quotePgIdent(username)}`,
        );
      });

      await this.withAdminClient(stagingDbName, async (client) => {
        await client.query(`ALTER SCHEMA public OWNER TO ${quotePgIdent(username)}`);
        await client.query(`GRANT ALL ON SCHEMA public TO ${quotePgIdent(username)}`);
      });

      // 2. Restore into the isolated staging database inside a single transaction
      await this.runPsqlFile(stagingDbName, tempSqlPath);

      // 3. Swap the verified staging database into place atomically in a single transaction
      await this.withAdminClient('postgres', async (client) => {
        const maxSwapAttempts = 3;
        for (let attempt = 1; attempt <= maxSwapAttempts; attempt++) {
          await client.query('BEGIN');
          try {
            await client.query(`ALTER DATABASE ${quotePgIdent(dbName)} WITH ALLOW_CONNECTIONS = false`);

            await client.query(
              'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
              [dbName],
            );
            await client.query(
              'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
              [stagingDbName],
            );

            // Preserve DB-level and role-in-DB runtime settings (e.g. search_path) onto staging DB OID before swap
            const settingsRes = await client.query(
              `SELECT
                 r.rolname AS role_name,
                 rs.setconfig AS set_config
               FROM pg_db_role_setting rs
               JOIN pg_database d ON d.oid = rs.setdatabase
               LEFT JOIN pg_roles r ON r.oid = rs.setrole
               WHERE d.datname = $1
                 AND (rs.setrole = 0 OR r.rolname IS NOT NULL)`,
              [dbName],
            );
            const settingRows: DbRoleSettingRow[] = (
              settingsRes.rows as Array<{ role_name?: string | null; set_config?: unknown }>
            ).map((row) => ({
              roleName: row.role_name ?? null,
              setConfig: Array.isArray(row.set_config) ? row.set_config.map(String) : null,
            }));
            for (const stmt of buildCopyDbRoleSettingsSql(stagingDbName, settingRows)) {
              await client.query(stmt);
            }

            // Preserve DB connection limit (datconnlimit) and database-level ACLs (datacl, including grantor) before swap
            const dbMetaRes = await client.query(
              `SELECT
                 datconnlimit,
                 datacl IS NOT NULL AS has_explicit_acl,
                 pg_get_userbyid(datdba) AS owner_name
               FROM pg_database
               WHERE datname = $1`,
              [dbName],
            );
            const dbMetaRow = dbMetaRes.rows[0] as
              | {
                  datconnlimit?: number | null;
                  has_explicit_acl?: boolean;
                  owner_name?: string | null;
                }
              | undefined;
            const rawConnLimit = dbMetaRow?.datconnlimit;
            const connectionLimit =
              rawConnLimit !== null && rawConnLimit !== undefined ? Number(rawConnLimit) : null;
            const hasExplicitAcl = Boolean(dbMetaRow?.has_explicit_acl);
            const ownerName =
              dbMetaRow?.owner_name && dbMetaRow.owner_name.length > 0
                ? dbMetaRow.owner_name
                : username;

            if (ownerName !== username) {
              await client.query(`REVOKE ALL ON DATABASE ${quotePgIdent(stagingDbName)} FROM ${quotePgIdent(username)}`);
              await client.query(
                `ALTER DATABASE ${quotePgIdent(stagingDbName)} OWNER TO ${quotePgDoubleIdent(ownerName)}`,
              );
            }

            const aclRes = await client.query(
              `SELECT
                 pg_get_userbyid(a.grantor) AS grantor_name,
                 CASE WHEN a.grantee = 0 THEN NULL ELSE r.rolname END AS grantee_name,
                 a.privilege_type,
                 a.is_grantable
               FROM pg_database d
               CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba)))
                 WITH ORDINALITY AS a(grantor, grantee, privilege_type, is_grantable, ord)
               LEFT JOIN pg_roles r ON r.oid = a.grantee
               WHERE d.datname = $1
                 AND (a.grantee = 0 OR r.rolname IS NOT NULL)
               ORDER BY a.ord ASC`,
              [dbName],
            );
            const aclEntries: DbAclEntry[] = (
              aclRes.rows as Array<{
                grantor_name?: string | null;
                grantee_name?: string | null;
                privilege_type?: string;
                is_grantable?: boolean;
              }>
            ).map((row) => ({
              grantorName: row.grantor_name ?? null,
              granteeName: row.grantee_name ?? null,
              privilegeType: String(row.privilege_type || ''),
              isGrantable: Boolean(row.is_grantable),
            }));
            for (const stmt of buildCopyDbMetadataSql(stagingDbName, {
              ownerName,
              connectionLimit: Number.isFinite(connectionLimit) ? connectionLimit : null,
              aclEntries,
              hasExplicitAcl,
            })) {
              await client.query(stmt);
            }

            await client.query(
              `ALTER DATABASE ${quotePgIdent(dbName)} RENAME TO ${quotePgIdent(oldDbName)}`,
            );
            await client.query(
              `ALTER DATABASE ${quotePgIdent(stagingDbName)} RENAME TO ${quotePgIdent(dbName)}`,
            );

            await client.query('COMMIT');
            stagingCreated = false;
            break;
          } catch (swapErr) {
            await client.query('ROLLBACK').catch(() => undefined);
            const errCode = (swapErr as { code?: string } | null)?.code;
            const errMsg = swapErr instanceof Error ? swapErr.message : String(swapErr);
            const isBusy = errCode === '55006' || /is being accessed by other users/i.test(errMsg);
            if (isBusy && attempt < maxSwapAttempts) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              continue;
            }
            throw swapErr;
          }
        }

        // Best-effort cleanup of replaced pre-restore database (outside transaction block)
        try {
          await client.query(
            'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [oldDbName],
          );
          await client.query(`DROP DATABASE IF EXISTS ${quotePgIdent(oldDbName)}`);
        } catch (cleanupErr) {
          logger.warn('Failed to drop superseded database after restore swap', {
            oldDbName,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        }
      });
    } catch (err) {
      if (stagingCreated) {
        await this.withAdminClient('postgres', async (client) => {
          await client.query(
            'SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
            [stagingDbName],
          );
          await client.query(`DROP DATABASE IF EXISTS ${quotePgIdent(stagingDbName)}`);
        }).catch(() => undefined);
      }
      throw err;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private async runPsqlFile(dbName: string, sqlFilePath: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const psql = this.spawnFn(
        'psql',
        [...buildRestorePsqlArgs(this.adminCfg, dbName), '-f', sqlFilePath],
        { env: { ...process.env, PGPASSWORD: this.adminCfg.password } },
      );

      let stderr = '';
      psql.stderr.on('data', (c) => {
        stderr += c.toString();
      });
      psql.on('error', reject);
      psql.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`psql restore exited with code ${code}: ${stderr}`));
      });
    });
  }
}

interface MockTableData {
  owner: string;
  columns: TableColumnInfo[];
  rows: Array<Record<string, unknown>>;
}

interface MockDbState {
  dbName: string;
  username: string;
  password: string;
  extensions: string[];
  tables: Map<string, MockTableData>;
}

export class MockPostgresAdminDriver implements IPostgresAdminDriver {
  readonly isMock = true;
  private readonly dbs = new Map<string, MockDbState>();

  seedSampleTables(dbName: string): void {
    const state = this.dbs.get(dbName);
    if (!state) return;
    state.tables.set('users', {
      owner: state.username,
      columns: [
        { name: 'id', dataType: 'uuid', nullable: false, defaultValue: 'gen_random_uuid()' },
        { name: 'display_name', dataType: 'text', nullable: false, defaultValue: null },
        { name: 'created_at', dataType: 'timestamptz', nullable: false, defaultValue: 'now()' },
      ],
      rows: [
        { id: '11111111-1111-1111-1111-111111111111', display_name: 'mitsuo', created_at: '2026-11-01T10:00:00Z' },
        { id: '22222222-2222-2222-2222-222222222222', display_name: 'lupi', created_at: '2026-11-02T12:30:00Z' },
      ],
    });
    state.tables.set('expenses', {
      owner: state.username,
      columns: [
        { name: 'id', dataType: 'integer', nullable: false, defaultValue: null },
        { name: 'category', dataType: 'text', nullable: false, defaultValue: null },
        { name: 'amount_jpy', dataType: 'integer', nullable: false, defaultValue: null },
        { name: 'spent_at', dataType: 'date', nullable: false, defaultValue: null },
      ],
      rows: [
        { id: 1, category: 'Server / OCI', amount_jpy: 0, spent_at: '2026-12-01' },
        { id: 2, category: 'Coffee', amount_jpy: 480, spent_at: '2026-12-10' },
        { id: 3, category: 'Lunch', amount_jpy: 950, spent_at: '2026-12-11' },
      ],
    });
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async createRoleAndDatabase(opts: {
    dbName: string;
    username: string;
    password: string;
    extensions: string[];
  }): Promise<void> {
    for (const ext of opts.extensions) {
      if (!ALLOWED_PG_EXTENSIONS.has(ext)) {
        throw new Error(`Disallowed PostgreSQL extension: ${ext}`);
      }
    }
    this.dbs.set(opts.dbName, {
      dbName: opts.dbName,
      username: opts.username,
      password: opts.password,
      extensions: [...opts.extensions],
      tables: new Map(),
    });
  }

  async cloneDatabase(opts: {
    sourceDbName: string;
    targetDbName: string;
    targetUsername: string;
    targetPassword: string;
    extensions: string[];
  }): Promise<void> {
    const source = this.dbs.get(opts.sourceDbName);
    const clonedTables = new Map<string, MockTableData>();
    if (source) {
      for (const [tName, tData] of source.tables.entries()) {
        clonedTables.set(tName, {
          owner: opts.targetUsername,
          columns: tData.columns.map((c) => ({ ...c })),
          rows: tData.rows.map((r) => ({ ...r })),
        });
      }
    }
    this.dbs.set(opts.targetDbName, {
      dbName: opts.targetDbName,
      username: opts.targetUsername,
      password: opts.targetPassword,
      extensions: [...opts.extensions],
      tables: clonedTables,
    });
  }

  async dropDatabaseAndRole(dbName: string): Promise<void> {
    this.dbs.delete(dbName);
  }

  async getDatabaseMetrics(dbName: string): Promise<{ sizeBytes: number }> {
    const state = this.dbs.get(dbName);
    const tableCount = state?.tables.size || 0;
    return { sizeBytes: 8_388_608 + tableCount * 65_536 };
  }

  async listTables(dbName: string): Promise<TableSchemaInfo[]> {
    const state = this.dbs.get(dbName);
    if (!state) return [];
    const out: TableSchemaInfo[] = [];
    for (const [tableName, data] of state.tables.entries()) {
      out.push({
        tableName,
        estimatedRows: data.rows.length,
        totalSizeBytes: 16_384 + data.rows.length * 512,
        columns: data.columns,
      });
    }
    return out.sort((a, b) => a.tableName.localeCompare(b.tableName));
  }

  async executeQueryAsRole(
    dbName: string,
    _username: string,
    _password: string,
    sql: string,
  ): Promise<QueryExecutionResult> {
    const state = this.dbs.get(dbName);
    if (!state) {
      throw new Error(`Database "${dbName}" does not exist`);
    }
    const trimmed = sql.trim().replace(/;+$/, '');
    const selectMatch = trimmed.match(/^SELECT\s+\*\s+FROM\s+"?([a-zA-Z0-9_]+)"?(?:\s+LIMIT\s+(\d+))?/i);
    if (selectMatch) {
      const tableName = selectMatch[1];
      const limit = selectMatch[2] ? Number(selectMatch[2]) : 50;
      const table = state.tables.get(tableName);
      if (!table) {
        throw new Error(`relation "${tableName}" does not exist`);
      }
      const rows = table.rows.slice(0, limit);
      return {
        columns: table.columns.map((c) => c.name),
        rows,
        rowCount: rows.length,
        durationMs: 2,
        command: 'SELECT',
      };
    }

    if (/^SELECT\s+1$/i.test(trimmed)) {
      return {
        columns: ['?column?'],
        rows: [{ '?column?': 1 }],
        rowCount: 1,
        durationMs: 1,
        command: 'SELECT',
      };
    }

    if (/^SELECT\s+version\(\)/i.test(trimmed)) {
      return {
        columns: ['version'],
        rows: [{ version: 'PostgreSQL 16.6 (Mock/Demo Mode)' }],
        rowCount: 1,
        durationMs: 1,
        command: 'SELECT',
      };
    }

    return {
      columns: ['status'],
      rows: [{ status: 'OK (executed in demo mode)' }],
      rowCount: 1,
      durationMs: 2,
      command: trimmed.split(/\s+/)[0]?.toUpperCase() || 'QUERY',
    };
  }

  async backupToFile(dbName: string, outputGzPath: string): Promise<number> {
    fs.mkdirSync(path.dirname(outputGzPath), { recursive: true });
    const state = this.dbs.get(dbName);
    const payload = JSON.stringify(
      {
        dbName,
        exportedAt: new Date().toISOString(),
        tables: state
          ? Array.from(state.tables.entries()).map(([name, t]) => ({ name, ...t }))
          : [],
      },
      null,
      2,
    );
    const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'));
    fs.writeFileSync(outputGzPath, gz);
    return gz.length;
  }

  getTableOwners(dbName: string): Record<string, string> {
    const state = this.dbs.get(dbName);
    if (!state) return {};
    const out: Record<string, string> = {};
    for (const [tName, tData] of state.tables.entries()) {
      out[tName] = tData.owner;
    }
    return out;
  }

  addTable(
    dbName: string,
    tableName: string,
    columns: TableColumnInfo[] = [{ name: 'id', dataType: 'integer', nullable: false, defaultValue: null }],
    rows: Array<Record<string, unknown>> = [],
  ): void {
    const state = this.dbs.get(dbName);
    if (!state) throw new Error(`Database "${dbName}" does not exist`);
    state.tables.set(tableName, { owner: state.username, columns, rows });
  }

  /**
   * Restores a `.sql.gz` backup into a clean staging database and swaps it into place atomically.
   *
   * Restore contract:
   * - Restored from backup snapshot: schemas, tables, sequences, views, routines, types, extensions, data.
   * - Preserved from the pre-restore live database (copied inside the `BEGIN ... COMMIT` swap transaction):
   *   database owner (`datdba`), connection limit (`datconnlimit`), database ACLs (`datacl`, including
   *   revoked owner/PUBLIC grants and `grantor` delegation chains), and DB/role runtime settings (`pg_db_role_setting`).
   */
  async restoreFromFile(dbName: string, username: string, inputGzPath: string): Promise<void> {
    if (!isValidPgIdentifier(dbName) || !isValidPgIdentifier(username)) {
      throw new Error('Invalid PostgreSQL identifier');
    }
    if (!fs.existsSync(inputGzPath)) {
      throw new Error(`Backup file not found: ${inputGzPath}`);
    }
    const state = this.dbs.get(dbName);
    if (!state) {
      throw new Error(`Database "${dbName}" does not exist`);
    }

    const snapshot = new Map<string, MockTableData>();
    for (const [tName, tData] of state.tables.entries()) {
      snapshot.set(tName, {
        owner: tData.owner,
        columns: tData.columns.map((c) => ({ ...c })),
        rows: tData.rows.map((r) => ({ ...r })),
      });
    }

    try {
      const raw = zlib.gunzipSync(fs.readFileSync(inputGzPath)).toString('utf8');
      const parsed = JSON.parse(raw) as {
        simulateFailure?: boolean;
        tables?: Array<{ name: string; columns: TableColumnInfo[]; rows: Array<Record<string, unknown>> }>;
      };
      if (!Array.isArray(parsed.tables)) {
        throw new Error('Invalid backup payload: missing tables array');
      }
      state.tables.clear();
      for (const t of parsed.tables) {
        if (!t.name || !Array.isArray(t.columns) || !Array.isArray(t.rows)) {
          throw new Error(`Corrupted table entry in backup: ${t.name || 'unknown'}`);
        }
        state.tables.set(t.name, {
          owner: username,
          columns: t.columns,
          rows: t.rows,
        });
      }
      if (parsed.simulateFailure) {
        throw new Error('Simulated mid-restore failure');
      }
    } catch (err) {
      // Atomic rollback to previous tables
      state.tables = snapshot;
      throw err;
    }
  }
}

export class PostgresService {
  constructor(
    private readonly db: SqliteDb,
    private readonly masterKey: string,
    private readonly driver: IPostgresAdminDriver,
    private readonly pgHost: string,
    private readonly pgPort: number,
    private readonly dataDir: string,
    private readonly settingsService: SettingsService,
    private readonly appService: AppService,
    private readonly deployService: DeployService,
  ) {}

  async ping(): Promise<boolean> {
    return this.driver.ping();
  }

  listDatabases(engine?: 'postgres' | 'redis'): ManagedDatabaseRecord[] {
    const sql = engine
      ? 'SELECT * FROM managed_databases WHERE engine = ? ORDER BY created_at DESC'
      : 'SELECT * FROM managed_databases ORDER BY created_at DESC';
    const rows = (engine ? this.db.prepare(sql).all(engine) : this.db.prepare(sql).all()) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapRow(r));
  }

  getDatabase(id: string): ManagedDatabaseRecord | null {
    const row = this.db.prepare('SELECT * FROM managed_databases WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  async createDatabase(input: {
    name: string;
    extensions?: string[];
    backupSchedule?: string;
    externalEnabled?: boolean;
  }): Promise<ManagedDatabaseRecord> {
    const name = input.name.trim();
    if (!name) throw new Error('Database name is required');

    const extensions = (input.extensions || ['uuid-ossp', 'pgcrypto']).filter((e) =>
      ALLOWED_PG_EXTENSIONS.has(e),
    );
    if (input.backupSchedule && !isValidCronExpression(input.backupSchedule)) {
      throw new Error('Invalid cron expression for backupSchedule');
    }

    const baseIdent = toPgIdentifier(name, 'mr_');
    let dbName = baseIdent;
    let suffix = 1;
    while (this.db.prepare('SELECT 1 FROM managed_databases WHERE db_name = ?').get(dbName)) {
      dbName = `${baseIdent.slice(0, 40)}_${suffix++}`;
    }
    const username = `${dbName.slice(0, 42)}_u`;
    const password = generateDbPassword(28);

    await this.driver.createRoleAndDatabase({
      dbName,
      username,
      password,
      extensions,
    });

    const metrics = await this.driver.getDatabaseMetrics(dbName).catch(() => ({ sizeBytes: 0 }));
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO managed_databases (
          id, name, engine, db_name, username, encrypted_password,
          parent_id, extensions, external_enabled, backup_schedule,
          size_bytes, status, created_at
        ) VALUES (?, ?, 'postgres', ?, ?, ?, NULL, ?, ?, ?, ?, 'ready', ?)`,
      )
      .run(
        id,
        name,
        dbName,
        username,
        encrypt(password, this.masterKey),
        JSON.stringify(extensions),
        input.externalEnabled ? 1 : 0,
        (input.backupSchedule || '').trim(),
        metrics.sizeBytes,
        now,
      );

    return this.getDatabase(id)!;
  }

  async branchDatabase(parentId: string, branchName: string): Promise<ManagedDatabaseRecord> {
    const parent = this.getDatabase(parentId);
    if (!parent || parent.engine !== 'postgres') {
      throw new Error(`Parent PostgreSQL database not found: ${parentId}`);
    }
    const cleanBranch = branchName.trim();
    if (!cleanBranch) throw new Error('Branch name is required');

    const fullName = `${parent.name} (${cleanBranch})`;
    const baseIdent = toPgIdentifier(`${parent.dbName.replace(/^mr_/, '')}_${cleanBranch}`, 'mr_');
    let targetDbName = baseIdent;
    let suffix = 1;
    while (this.db.prepare('SELECT 1 FROM managed_databases WHERE db_name = ?').get(targetDbName)) {
      targetDbName = `${baseIdent.slice(0, 40)}_${suffix++}`;
    }
    const targetUsername = `${targetDbName.slice(0, 42)}_u`;
    const targetPassword = generateDbPassword(28);

    await this.driver.cloneDatabase({
      sourceDbName: parent.dbName,
      targetDbName,
      targetUsername,
      targetPassword,
      extensions: parent.extensions,
    });

    const metrics = await this.driver.getDatabaseMetrics(targetDbName).catch(() => ({ sizeBytes: 0 }));
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO managed_databases (
          id, name, engine, db_name, username, encrypted_password,
          parent_id, extensions, external_enabled, backup_schedule,
          size_bytes, status, created_at
        ) VALUES (?, ?, 'postgres', ?, ?, ?, ?, ?, ?, '', ?, 'ready', ?)`,
      )
      .run(
        id,
        fullName,
        targetDbName,
        targetUsername,
        encrypt(targetPassword, this.masterKey),
        parent.id,
        JSON.stringify(parent.extensions),
        parent.externalEnabled ? 1 : 0,
        metrics.sizeBytes,
        now,
      );

    return this.getDatabase(id)!;
  }

  getConnectionInfo(id: string): DatabaseConnectionInfo {
    const row = this.db.prepare('SELECT * FROM managed_databases WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row || row.engine !== 'postgres') {
      throw new Error(`PostgreSQL database not found: ${id}`);
    }
    const password = decrypt(String(row.encrypted_password), this.masterKey);
    const dbName = String(row.db_name);
    const username = String(row.username);
    const encPass = encodeURIComponent(password);

    const internalUrl = `postgresql://${username}:${encPass}@${this.pgHost}:${this.pgPort}/${dbName}`;
    const settings = this.settingsService.getAll();
    const externalHost = settings.pg_external_host.trim();
    const externalPort = settings.pg_external_port || 5432;
    const externalUrl =
      Number(row.external_enabled) === 1 && externalHost
        ? `postgresql://${username}:${encPass}@${externalHost}:${externalPort}/${dbName}`
        : null;

    return {
      id: String(row.id),
      name: String(row.name),
      engine: 'postgres',
      host: this.pgHost,
      port: this.pgPort,
      dbName,
      username,
      password,
      internalUrl,
      externalUrl,
    };
  }

  async linkToApp(
    dbId: string,
    appId: string,
    envKey = 'DATABASE_URL',
    restartApp = false,
  ): Promise<void> {
    const info = this.getConnectionInfo(dbId);
    this.appService.upsertEnvVar(appId, envKey, info.internalUrl, true);
    if (restartApp) {
      await this.deployService.recreateWithCurrentEnv(appId);
    }
  }

  async inspectSchema(dbId: string): Promise<DatabaseSchemaResult> {
    const conn = this.getConnectionInfo(dbId);
    const metrics = await this.driver.getDatabaseMetrics(conn.dbName);
    this.db.prepare('UPDATE managed_databases SET size_bytes = ? WHERE id = ?').run(metrics.sizeBytes, dbId);
    const tables = await this.driver.listTables(conn.dbName, conn.username, conn.password);
    return { sizeBytes: metrics.sizeBytes, tables };
  }

  async runQuery(dbId: string, sql: string): Promise<QueryExecutionResult> {
    if (!sql.trim()) {
      throw new Error('SQL query cannot be empty');
    }
    const conn = this.getConnectionInfo(dbId);
    return this.driver.executeQueryAsRole(conn.dbName, conn.username, conn.password, sql);
  }

  listBackups(dbId: string): DbBackupRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM db_backups WHERE database_id = ? ORDER BY created_at DESC')
      .all(dbId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      databaseId: String(r.database_id),
      filename: String(r.filename),
      sizeBytes: Number(r.size_bytes || 0),
      status: String(r.status),
      createdAt: String(r.created_at),
    }));
  }

  async createBackup(dbId: string): Promise<DbBackupRecord> {
    const dbRec = this.getDatabase(dbId);
    if (!dbRec || dbRec.engine !== 'postgres') {
      throw new Error(`PostgreSQL database not found: ${dbId}`);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `${dbRec.dbName}-${stamp}.sql.gz`;
    const filePath = path.join(this.dataDir, 'backups', dbRec.dbName, filename);
    const sizeBytes = await this.driver.backupToFile(dbRec.dbName, filePath);

    const backupId = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO db_backups (id, database_id, filename, size_bytes, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(backupId, dbId, filename, sizeBytes, 'completed', now);

    // Keep last 10 backups per database
    const allBackups = this.listBackups(dbId);
    for (const stale of allBackups.slice(10)) {
      this.deleteBackup(stale.id);
    }

    return {
      id: backupId,
      databaseId: dbId,
      filename,
      sizeBytes,
      status: 'completed',
      createdAt: now,
    };
  }

  getBackupFilePath(
    backupId: string,
    expectedDatabaseId?: string,
  ): { filePath: string; filename: string } {
    const row = (
      expectedDatabaseId
        ? this.db
            .prepare(
              `SELECT b.filename, d.db_name
               FROM db_backups b
               JOIN managed_databases d ON d.id = b.database_id
               WHERE b.id = ? AND b.database_id = ?`,
            )
            .get(backupId, expectedDatabaseId)
        : this.db
            .prepare(
              `SELECT b.filename, d.db_name
               FROM db_backups b
               JOIN managed_databases d ON d.id = b.database_id
               WHERE b.id = ?`,
            )
            .get(backupId)
    ) as { filename: string; db_name: string } | undefined;
    if (!row) throw new Error(`Backup not found: ${backupId}`);
    return {
      filename: row.filename,
      filePath: path.join(this.dataDir, 'backups', row.db_name, row.filename),
    };
  }

  async restoreBackup(dbId: string, backupId: string): Promise<void> {
    const dbRec = this.getDatabase(dbId);
    if (!dbRec || dbRec.engine !== 'postgres') {
      throw new Error(`PostgreSQL database not found: ${dbId}`);
    }
    const { filePath } = this.getBackupFilePath(backupId, dbId);
    await this.driver.restoreFromFile(dbRec.dbName, dbRec.username, filePath);
  }

  deleteBackup(backupId: string, expectedDatabaseId?: string): void {
    const { filePath } = this.getBackupFilePath(backupId, expectedDatabaseId);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    if (expectedDatabaseId) {
      this.db
        .prepare('DELETE FROM db_backups WHERE id = ? AND database_id = ?')
        .run(backupId, expectedDatabaseId);
    } else {
      this.db.prepare('DELETE FROM db_backups WHERE id = ?').run(backupId);
    }
  }

  async deleteDatabase(dbId: string): Promise<void> {
    const dbRec = this.getDatabase(dbId);
    if (!dbRec || dbRec.engine !== 'postgres') {
      throw new Error(`PostgreSQL database not found: ${dbId}`);
    }

    // Delete backup files from disk
    for (const b of this.listBackups(dbId)) {
      this.deleteBackup(b.id);
    }

    await this.driver.dropDatabaseAndRole(dbRec.dbName, dbRec.username);
    this.db.prepare('DELETE FROM managed_databases WHERE id = ?').run(dbId);
  }

  private mapRow(r: Record<string, unknown>): ManagedDatabaseRecord {
    let extensions: string[] = [];
    try {
      extensions = JSON.parse(String(r.extensions || '[]')) as string[];
    } catch {
      extensions = [];
    }
    return {
      id: String(r.id),
      name: String(r.name),
      engine: String(r.engine) as 'postgres' | 'redis',
      dbName: String(r.db_name),
      username: String(r.username),
      parentId: r.parent_id ? String(r.parent_id) : null,
      extensions,
      externalEnabled: Number(r.external_enabled) === 1,
      backupSchedule: String(r.backup_schedule || ''),
      sizeBytes: Number(r.size_bytes || 0),
      status: String(r.status || 'ready'),
      createdAt: String(r.created_at),
    };
  }
}
