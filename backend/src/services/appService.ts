import crypto from 'node:crypto';
import type { SqliteDb } from '../db/sqlite';
import { decrypt, encrypt, generateSecret } from '../utils/crypto';
import { isValidCronExpression } from '../utils/cronParser';
import { isValidEnvKey, parseEnvText, serializeEnvVars } from '../utils/envParser';
import { toSubdomainSlug } from '../utils/slug';
import type { IDockerDriver } from './dockerService';
import type { CaddyService } from './caddyService';

export type ServiceType = 'web' | 'worker' | 'cron';
export type SourceType = 'git' | 'image';

export interface AppRecord {
  id: string;
  name: string;
  slug: string;
  serviceType: ServiceType;
  sourceType: SourceType;
  repoUrl: string;
  branch: string;
  dockerfilePath: string;
  buildContext: string;
  dockerImage: string;
  port: number;
  subdomain: string;
  customDomains: string[];
  healthcheckPath: string;
  memoryLimitMb: number;
  cpuLimit: number;
  cronSchedule: string;
  cronEnabled: boolean;
  autoDeploy: boolean;
  autoPollIntervalSec: number;
  status: string;
  currentContainerId: string;
  currentImageTag: string;
  lastCommitSha: string;
  lastDeployedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAppInput {
  name: string;
  slug?: string;
  serviceType?: ServiceType;
  sourceType?: SourceType;
  repoUrl?: string;
  branch?: string;
  dockerfilePath?: string;
  buildContext?: string;
  dockerImage?: string;
  port?: number;
  subdomain?: string;
  customDomains?: string[];
  healthcheckPath?: string;
  memoryLimitMb?: number;
  cpuLimit?: number;
  cronSchedule?: string;
  autoDeploy?: boolean;
  autoPollIntervalSec?: number;
  initialEnvText?: string;
}

export interface EnvVarItem {
  id: string;
  key: string;
  value: string;
  isSecret: boolean;
  updatedAt: string;
}

export class AppService {
  constructor(
    private readonly db: SqliteDb,
    private readonly masterKey: string,
    private readonly dockerService: IDockerDriver,
    private readonly caddyService: CaddyService,
  ) {}

  listApps(): AppRecord[] {
    const rows = this.db.prepare('SELECT * FROM apps ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapRow(r));
  }

  getApp(id: string): AppRecord | null {
    const row = this.db.prepare('SELECT * FROM apps WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  getAppBySlug(slug: string): AppRecord | null {
    const row = this.db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  createApp(input: CreateAppInput): AppRecord {
    const name = input.name.trim();
    if (!name) throw new Error('App name is required');

    const serviceType: ServiceType = input.serviceType || 'web';
    const sourceType: SourceType = input.sourceType || (input.dockerImage ? 'image' : 'git');
    if (sourceType === 'git' && !input.repoUrl?.trim()) {
      throw new Error('repoUrl is required for git source');
    }
    if (sourceType === 'image' && !input.dockerImage?.trim()) {
      throw new Error('dockerImage is required for image source');
    }
    if (serviceType === 'cron') {
      if (!input.cronSchedule || !isValidCronExpression(input.cronSchedule)) {
        throw new Error('A valid 5-field cronSchedule is required for cron apps');
      }
    }

    const baseSlug = toSubdomainSlug(input.slug || name);
    let slug = baseSlug;
    let suffix = 1;
    while (this.getAppBySlug(slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }

    const subdomain = toSubdomainSlug(input.subdomain || slug);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const webhookSecret = generateSecret(24);
    const webhookSecretEnc = encrypt(webhookSecret, this.masterKey);

    this.db
      .prepare(
        `INSERT INTO apps (
          id, name, slug, service_type, source_type, repo_url, branch,
          dockerfile_path, build_context, docker_image, port, subdomain,
          custom_domains, healthcheck_path, memory_limit_mb, cpu_limit,
          cron_schedule, cron_enabled, auto_deploy, auto_poll_interval_sec, webhook_secret_enc,
          status, current_container_id, current_image_tag, last_commit_sha,
          last_deployed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, '', '', '', NULL, ?, ?)`,
      )
      .run(
        id,
        name,
        slug,
        serviceType,
        sourceType,
        (input.repoUrl || '').trim(),
        (input.branch || 'main').trim(),
        (input.dockerfilePath || 'Dockerfile').trim(),
        (input.buildContext || '.').trim(),
        (input.dockerImage || '').trim(),
        Number(input.port ?? 3000),
        subdomain,
        JSON.stringify((input.customDomains || []).map((d) => d.trim().toLowerCase()).filter(Boolean)),
        (input.healthcheckPath || '').trim(),
        Math.max(64, Number(input.memoryLimitMb ?? 512)),
        Math.max(0.1, Number(input.cpuLimit ?? 1.0)),
        (input.cronSchedule || '').trim(),
        input.autoDeploy !== false ? 1 : 0,
        Math.max(0, Number(input.autoPollIntervalSec ?? 0)),
        webhookSecretEnc,
        serviceType === 'cron' ? 'scheduled' : 'stopped',
        now,
        now,
      );

    if (input.initialEnvText?.trim()) {
      this.importEnvText(id, input.initialEnvText, false);
    }

    const created = this.getApp(id);
    if (!created) throw new Error('Failed to create app');
    return created;
  }

  async updateApp(
    id: string,
    patch: Partial<{
      name: string;
      serviceType: ServiceType;
      repoUrl: string;
      branch: string;
      dockerfilePath: string;
      buildContext: string;
      dockerImage: string;
      port: number;
      subdomain: string;
      customDomains: string[];
      healthcheckPath: string;
      memoryLimitMb: number;
      cpuLimit: number;
      cronSchedule: string;
      autoDeploy: boolean;
      autoPollIntervalSec: number;
    }>,
  ): Promise<AppRecord> {
    const existing = this.getApp(id);
    if (!existing) throw new Error(`App not found: ${id}`);

    const nextServiceType = patch.serviceType ?? existing.serviceType;
    const nextCron = patch.cronSchedule !== undefined ? patch.cronSchedule.trim() : existing.cronSchedule;
    if (nextServiceType === 'cron' && (!nextCron || !isValidCronExpression(nextCron))) {
      throw new Error('A valid 5-field cronSchedule is required for cron apps');
    }

    const now = new Date().toISOString();
    const subdomain =
      patch.subdomain !== undefined ? toSubdomainSlug(patch.subdomain) : existing.subdomain;
    const customDomains =
      patch.customDomains !== undefined
        ? patch.customDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)
        : existing.customDomains;

    this.db
      .prepare(
        `UPDATE apps SET
          name = ?,
          service_type = ?,
          repo_url = ?,
          branch = ?,
          dockerfile_path = ?,
          build_context = ?,
          docker_image = ?,
          port = ?,
          subdomain = ?,
          custom_domains = ?,
          healthcheck_path = ?,
          memory_limit_mb = ?,
          cpu_limit = ?,
          cron_schedule = ?,
          auto_deploy = ?,
          auto_poll_interval_sec = ?,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        nextServiceType,
        patch.repoUrl !== undefined ? patch.repoUrl.trim() : existing.repoUrl,
        patch.branch !== undefined ? patch.branch.trim() : existing.branch,
        patch.dockerfilePath !== undefined ? patch.dockerfilePath.trim() : existing.dockerfilePath,
        patch.buildContext !== undefined ? patch.buildContext.trim() : existing.buildContext,
        patch.dockerImage !== undefined ? patch.dockerImage.trim() : existing.dockerImage,
        patch.port !== undefined ? Number(patch.port) : existing.port,
        subdomain,
        JSON.stringify(customDomains),
        patch.healthcheckPath !== undefined ? patch.healthcheckPath.trim() : existing.healthcheckPath,
        patch.memoryLimitMb !== undefined ? Math.max(64, Number(patch.memoryLimitMb)) : existing.memoryLimitMb,
        patch.cpuLimit !== undefined ? Math.max(0.1, Number(patch.cpuLimit)) : existing.cpuLimit,
        nextCron,
        patch.autoDeploy !== undefined ? (patch.autoDeploy ? 1 : 0) : existing.autoDeploy ? 1 : 0,
        patch.autoPollIntervalSec !== undefined
          ? Math.max(0, Number(patch.autoPollIntervalSec))
          : existing.autoPollIntervalSec,
        now,
        id,
      );

    await this.caddyService.sync();
    const updated = this.getApp(id);
    if (!updated) throw new Error('App disappeared after update');
    return updated;
  }

  async deleteApp(id: string): Promise<void> {
    const existing = this.getApp(id);
    if (!existing) throw new Error(`App not found: ${id}`);

    if (existing.currentContainerId) {
      await this.dockerService.stopAndRemoveContainer(existing.currentContainerId);
    }

    this.db.prepare('DELETE FROM apps WHERE id = ?').run(id);
    await this.caddyService.sync();
  }

  getWebhookSecret(appId: string): string {
    const row = this.db
      .prepare('SELECT webhook_secret_enc FROM apps WHERE id = ?')
      .get(appId) as { webhook_secret_enc: string } | undefined;
    if (!row) throw new Error(`App not found: ${appId}`);
    if (!row.webhook_secret_enc) return '';
    return decrypt(row.webhook_secret_enc, this.masterKey);
  }

  rotateWebhookSecret(appId: string): string {
    const existing = this.getApp(appId);
    if (!existing) throw new Error(`App not found: ${appId}`);
    const nextSecret = generateSecret(24);
    const enc = encrypt(nextSecret, this.masterKey);
    this.db
      .prepare('UPDATE apps SET webhook_secret_enc = ?, updated_at = ? WHERE id = ?')
      .run(enc, new Date().toISOString(), appId);
    return nextSecret;
  }

  getEnvVars(appId: string): EnvVarItem[] {
    const rows = this.db
      .prepare('SELECT id, key, encrypted_value, is_secret, updated_at FROM env_vars WHERE app_id = ? ORDER BY key ASC')
      .all(appId) as Array<{
      id: string;
      key: string;
      encrypted_value: string;
      is_secret: number;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      key: r.key,
      value: decrypt(r.encrypted_value, this.masterKey),
      isSecret: r.is_secret === 1,
      updatedAt: r.updated_at,
    }));
  }

  getDecryptedEnvMap(appId: string): Record<string, string> {
    const items = this.getEnvVars(appId);
    const out: Record<string, string> = {};
    for (const item of items) {
      out[item.key] = item.value;
    }
    return out;
  }

  replaceAllEnvVars(
    appId: string,
    vars: Array<{ key: string; value: string; isSecret?: boolean }>,
  ): EnvVarItem[] {
    const existing = this.getApp(appId);
    if (!existing) throw new Error(`App not found: ${appId}`);

    for (const v of vars) {
      if (!isValidEnvKey(v.key)) {
        throw new Error(`Invalid environment variable key: "${v.key}"`);
      }
    }

    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM env_vars WHERE app_id = ?').run(appId);
      const insert = this.db.prepare(
        'INSERT INTO env_vars (id, app_id, key, encrypted_value, is_secret, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const seen = new Set<string>();
      for (const v of vars) {
        if (seen.has(v.key)) continue;
        seen.add(v.key);
        insert.run(
          crypto.randomUUID(),
          appId,
          v.key,
          encrypt(v.value, this.masterKey),
          v.isSecret !== false ? 1 : 0,
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getEnvVars(appId);
  }

  upsertEnvVar(appId: string, key: string, value: string, isSecret = true): EnvVarItem[] {
    const existing = this.getApp(appId);
    if (!existing) throw new Error(`App not found: ${appId}`);
    if (!isValidEnvKey(key)) {
      throw new Error(`Invalid environment variable key: "${key}"`);
    }

    const now = new Date().toISOString();
    const enc = encrypt(value, this.masterKey);
    this.db
      .prepare(
        `INSERT INTO env_vars (id, app_id, key, encrypted_value, is_secret, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(app_id, key) DO UPDATE SET
           encrypted_value = excluded.encrypted_value,
           is_secret = excluded.is_secret,
           updated_at = excluded.updated_at`,
      )
      .run(crypto.randomUUID(), appId, key, enc, isSecret ? 1 : 0, now);

    return this.getEnvVars(appId);
  }

  deleteEnvVar(appId: string, key: string): EnvVarItem[] {
    this.db.prepare('DELETE FROM env_vars WHERE app_id = ? AND key = ?').run(appId, key);
    return this.getEnvVars(appId);
  }

  importEnvText(appId: string, envText: string, replaceExisting = true): EnvVarItem[] {
    const parsed = parseEnvText(envText);
    if (replaceExisting) {
      return this.replaceAllEnvVars(
        appId,
        parsed.map((p) => ({ key: p.key, value: p.value, isSecret: true })),
      );
    }
    for (const p of parsed) {
      this.upsertEnvVar(appId, p.key, p.value, true);
    }
    return this.getEnvVars(appId);
  }

  exportEnvText(appId: string): string {
    const items = this.getEnvVars(appId);
    return serializeEnvVars(items.map((i) => ({ key: i.key, value: i.value })));
  }

  private mapRow(r: Record<string, unknown>): AppRecord {
    let customDomains: string[] = [];
    try {
      customDomains = JSON.parse(String(r.custom_domains || '[]')) as string[];
    } catch {
      customDomains = [];
    }
    return {
      id: String(r.id),
      name: String(r.name),
      slug: String(r.slug),
      serviceType: String(r.service_type) as ServiceType,
      sourceType: String(r.source_type) as SourceType,
      repoUrl: String(r.repo_url || ''),
      branch: String(r.branch || 'main'),
      dockerfilePath: String(r.dockerfile_path || 'Dockerfile'),
      buildContext: String(r.build_context || '.'),
      dockerImage: String(r.docker_image || ''),
      port: Number(r.port || 3000),
      subdomain: String(r.subdomain || r.slug),
      customDomains,
      healthcheckPath: String(r.healthcheck_path || ''),
      memoryLimitMb: Number(r.memory_limit_mb || 512),
      cpuLimit: Number(r.cpu_limit || 1.0),
      cronSchedule: String(r.cron_schedule || ''),
      cronEnabled: Number(r.cron_enabled ?? 1) === 1,
      autoDeploy: Number(r.auto_deploy) === 1,
      autoPollIntervalSec: Number(r.auto_poll_interval_sec || 0),
      status: String(r.status || 'stopped'),
      currentContainerId: String(r.current_container_id || ''),
      currentImageTag: String(r.current_image_tag || ''),
      lastCommitSha: String(r.last_commit_sha || ''),
      lastDeployedAt: r.last_deployed_at ? String(r.last_deployed_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}
