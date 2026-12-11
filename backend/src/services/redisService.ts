import crypto from 'node:crypto';
import Redis from 'ioredis';
import type { SqliteDb } from '../db/sqlite';
import { decrypt, encrypt, generateDbPassword } from '../utils/crypto';
import { toPgIdentifier } from '../utils/slug';
import { logger } from '../utils/logger';
import type { AppService } from './appService';
import type { DeployService } from './deployService';
import type { DatabaseConnectionInfo, ManagedDatabaseRecord } from './postgresService';

export interface RedisClientLike {
  connect(): Promise<unknown>;
  ping(): Promise<string>;
  call(command: string, ...args: string[]): Promise<unknown>;
  disconnect(): void;
}

export interface IRedisAdminDriver {
  readonly isMock: boolean;
  ping(): Promise<boolean>;
  createAclUser(username: string, password: string, keyPrefix: string): Promise<void>;
  deleteAclUser(username: string): Promise<void>;
}

export class RealRedisAdminDriver implements IRedisAdminDriver {
  readonly isMock = false;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly adminPassword: string,
    private readonly clientFactory?: () => RedisClientLike,
  ) {}

  private createClient(): RedisClientLike {
    if (this.clientFactory) {
      return this.clientFactory();
    }
    return new Redis({
      host: this.host,
      port: this.port,
      password: this.adminPassword || undefined,
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 4000,
    });
  }

  private async persistAcl(client: RedisClientLike): Promise<void> {
    try {
      await client.call('ACL', 'SAVE');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('not configured to use an acl file')) {
        logger.debug('Redis ACL SAVE skipped because Redis was started without aclfile');
        return;
      }
      throw err;
    }
  }

  async ping(): Promise<boolean> {
    const client = this.createClient();
    try {
      await client.connect();
      const pong = await client.ping();
      return pong === 'PONG';
    } catch {
      return false;
    } finally {
      client.disconnect();
    }
  }

  async createAclUser(username: string, password: string, keyPrefix: string): Promise<void> {
    const client = this.createClient();
    try {
      await client.connect();
      await client.call(
        'ACL',
        'SETUSER',
        username,
        'on',
        'resetpass',
        `>${password}`,
        'resetkeys',
        `~${keyPrefix}:*`,
        '+@all',
        '-@dangerous',
      );
      await this.persistAcl(client);
    } finally {
      client.disconnect();
    }
  }

  async deleteAclUser(username: string): Promise<void> {
    const client = this.createClient();
    try {
      await client.connect();
      await client.call('ACL', 'DELUSER', username);
      await this.persistAcl(client);
    } finally {
      client.disconnect();
    }
  }
}

export class MockRedisAdminDriver implements IRedisAdminDriver {
  readonly isMock = true;
  private readonly users = new Map<string, { password: string; keyPrefix: string }>();

  async ping(): Promise<boolean> {
    return true;
  }

  async createAclUser(username: string, password: string, keyPrefix: string): Promise<void> {
    this.users.set(username, { password, keyPrefix });
  }

  async deleteAclUser(username: string): Promise<void> {
    this.users.delete(username);
  }

  getUser(username: string): { password: string; keyPrefix: string } | undefined {
    return this.users.get(username);
  }

  clearAll(): void {
    this.users.clear();
  }
}

export class RedisService {
  constructor(
    private readonly db: SqliteDb,
    private readonly masterKey: string,
    private readonly driver: IRedisAdminDriver,
    private readonly redisHost: string,
    private readonly redisPort: number,
    private readonly appService: AppService,
    private readonly deployService: DeployService,
  ) {}

  async ping(): Promise<boolean> {
    return this.driver.ping();
  }

  async reconcileUsers(): Promise<number> {
    const rows = this.db
      .prepare("SELECT db_name, username, encrypted_password FROM managed_databases WHERE engine = 'redis'")
      .all() as Array<{ db_name: string; username: string; encrypted_password: string }>;

    let synced = 0;
    for (const row of rows) {
      try {
        const password = decrypt(row.encrypted_password, this.masterKey);
        await this.driver.createAclUser(row.username, password, row.db_name);
        synced++;
      } catch (err) {
        logger.warn('Failed to reconcile Redis ACL user on startup', {
          username: row.username,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return synced;
  }

  async reconcileUsersWithRetry(maxAttempts = 10, delayMs = 1000): Promise<number> {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM managed_databases WHERE engine = 'redis'")
      .get() as { cnt: number };
    if (Number(row.cnt) === 0) {
      return 0;
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (await this.driver.ping()) {
        break;
      }
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    return this.reconcileUsers();
  }

  async createNamespace(name: string): Promise<ManagedDatabaseRecord> {
    const clean = name.trim();
    if (!clean) throw new Error('Redis namespace name is required');

    const base = toPgIdentifier(clean, 'rds_');
    let dbName = base;
    let suffix = 1;
    while (this.db.prepare('SELECT 1 FROM managed_databases WHERE db_name = ?').get(dbName)) {
      dbName = `${base.slice(0, 40)}_${suffix++}`;
    }
    const username = `${dbName}_u`;
    const password = generateDbPassword(28);

    await this.driver.createAclUser(username, password, dbName);

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO managed_databases (
          id, name, engine, db_name, username, encrypted_password,
          parent_id, extensions, external_enabled, backup_schedule,
          size_bytes, status, created_at
        ) VALUES (?, ?, 'redis', ?, ?, ?, NULL, '[]', 0, '', 0, 'ready', ?)`,
      )
      .run(id, clean, dbName, username, encrypt(password, this.masterKey), now);

    return {
      id,
      name: clean,
      engine: 'redis',
      dbName,
      username,
      parentId: null,
      extensions: [],
      externalEnabled: false,
      backupSchedule: '',
      sizeBytes: 0,
      status: 'ready',
      createdAt: now,
    };
  }

  getConnectionInfo(id: string): DatabaseConnectionInfo {
    const row = this.db.prepare('SELECT * FROM managed_databases WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row || row.engine !== 'redis') {
      throw new Error(`Redis namespace not found: ${id}`);
    }
    const password = decrypt(String(row.encrypted_password), this.masterKey);
    const username = String(row.username);
    const dbName = String(row.db_name);
    const encPass = encodeURIComponent(password);

    return {
      id: String(row.id),
      name: String(row.name),
      engine: 'redis',
      host: this.redisHost,
      port: this.redisPort,
      dbName,
      username,
      password,
      internalUrl: `redis://${username}:${encPass}@${this.redisHost}:${this.redisPort}`,
      externalUrl: null,
    };
  }

  async linkToApp(
    id: string,
    appId: string,
    envKey = 'REDIS_URL',
    restartApp = false,
  ): Promise<void> {
    const info = this.getConnectionInfo(id);
    this.appService.upsertEnvVar(appId, envKey, info.internalUrl, true);
    if (restartApp) {
      await this.deployService.recreateWithCurrentEnv(appId);
    }
  }

  async deleteNamespace(id: string): Promise<void> {
    const row = this.db.prepare('SELECT username, engine FROM managed_databases WHERE id = ?').get(id) as
      | { username: string; engine: string }
      | undefined;
    if (!row || row.engine !== 'redis') {
      throw new Error(`Redis namespace not found: ${id}`);
    }
    await this.driver.deleteAclUser(row.username);
    this.db.prepare('DELETE FROM managed_databases WHERE id = ?').run(id);
  }
}
