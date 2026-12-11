import crypto from 'node:crypto';
import type { SqliteDb } from '../db/sqlite';
import type { SettingsService } from './settingsService';
import type { CaddyService } from './caddyService';
import { logger } from '../utils/logger';

export interface HttpResponseLike {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
  json?: () => Promise<unknown>;
}

export type DdnsFetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<HttpResponseLike>;

export interface DdnsRecord {
  id: string;
  provider: string;
  hostname: string;
  appId: string | null;
  lastIp: string;
  lastStatus: string;
  lastError: string;
  lastSyncedAt: string | null;
  enabled: boolean;
}

export interface DdnsSyncResult {
  ip: string;
  provider: string;
  baseDomain: string;
  status: 'ok' | 'skipped' | 'error';
  message: string;
  recordsUpdated: number;
}

const IPV4_REGEX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isValidIpv4(ip: string): boolean {
  return IPV4_REGEX.test(ip.trim());
}

export class DdnsService {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: SqliteDb,
    private readonly settingsService: SettingsService,
    private readonly caddyService: CaddyService,
    private readonly fetcher: DdnsFetchLike = (url, init) => fetch(url, init),
    private readonly demoMode = false,
  ) {}

  async detectPublicIp(): Promise<string> {
    if (this.demoMode) {
      return '203.0.113.42';
    }
    const endpoints = [
      'https://api.ipify.org',
      'https://ifconfig.me/ip',
      'https://checkip.amazonaws.com',
    ];
    for (const url of endpoints) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 4000);
        const res = await this.fetcher(url, { signal: controller.signal }).finally(() => clearTimeout(t));
        if (!res.ok) continue;
        const txt = (await res.text()).trim();
        if (isValidIpv4(txt)) return txt;
      } catch {
        // Try next endpoint
      }
    }
    throw new Error('Failed to detect public IPv4 address from external providers');
  }

  async syncAll(force = false): Promise<DdnsSyncResult> {
    const settings = this.settingsService.getAll();
    const now = new Date().toISOString();

    let ip = '';
    try {
      ip = await this.detectPublicIp();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.settingsService.updateMany({
        ddns_last_status: 'error',
        ddns_last_error: msg,
        ddns_last_synced_at: now,
      });
      return {
        ip: '',
        provider: settings.ddns_provider,
        baseDomain: settings.base_domain,
        status: 'error',
        message: msg,
        recordsUpdated: 0,
      };
    }

    let status: 'ok' | 'skipped' | 'error' = 'ok';
    let message = 'Synced';
    let effectiveBaseDomain = settings.base_domain;

    try {
      if (settings.ddns_provider === 'none') {
        status = 'skipped';
        message = 'DDNS provider is disabled (none)';
      } else if (settings.ddns_provider === 'sslip') {
        const dashed = ip.replace(/\./g, '-');
        effectiveBaseDomain = `${dashed}.sslip.io`;
        if (effectiveBaseDomain !== settings.base_domain) {
          this.settingsService.updateMany({ base_domain: effectiveBaseDomain });
          await this.caddyService.sync();
        }
        message = `sslip.io domain set to ${effectiveBaseDomain}`;
      } else if (settings.ddns_provider === 'duckdns') {
        const sub = settings.ddns_domain.replace(/\.duckdns\.org$/i, '').trim();
        if (!sub || !settings.ddns_token) {
          throw new Error('DuckDNS subdomain and token are required');
        }
        if (!this.demoMode && (force || ip !== settings.ddns_last_ip || settings.ddns_last_status !== 'ok')) {
          const url = `https://www.duckdns.org/update?domains=${encodeURIComponent(sub)}&token=${encodeURIComponent(settings.ddns_token)}&ip=${encodeURIComponent(ip)}`;
          const res = await this.fetcher(url);
          const body = (await res.text()).trim();
          if (!res.ok || body !== 'OK') {
            throw new Error(`DuckDNS update failed (${res.status}): ${body}`);
          }
        }
        const expectedBase = `${sub}.duckdns.org`;
        if (!settings.base_domain) {
          effectiveBaseDomain = expectedBase;
          this.settingsService.updateMany({ base_domain: expectedBase });
          await this.caddyService.sync();
        }
        message = `DuckDNS updated *.${expectedBase} -> ${ip}`;
      } else if (settings.ddns_provider === 'cloudflare') {
        if (!settings.ddns_token || !settings.ddns_zone_id || !settings.base_domain) {
          throw new Error('Cloudflare API token, Zone ID, and base_domain are required');
        }
        if (!this.demoMode && (force || ip !== settings.ddns_last_ip || settings.ddns_last_status !== 'ok')) {
          await this.upsertCloudflareRecord(
            settings.ddns_token,
            settings.ddns_zone_id,
            settings.base_domain,
            ip,
            settings.ddns_proxied,
          );
          await this.upsertCloudflareRecord(
            settings.ddns_token,
            settings.ddns_zone_id,
            `*.${settings.base_domain}`,
            ip,
            settings.ddns_proxied,
          );
        }
        message = `Cloudflare A records (${settings.base_domain}, *.${settings.base_domain}) -> ${ip}`;
      } else if (settings.ddns_provider === 'webhook') {
        if (!settings.ddns_webhook_url) {
          throw new Error('Custom DDNS webhook URL is required');
        }
        if (!this.demoMode && (force || ip !== settings.ddns_last_ip || settings.ddns_last_status !== 'ok')) {
          const resolvedUrl = settings.ddns_webhook_url
            .replace(/\{\{ip\}\}/g, encodeURIComponent(ip))
            .replace(/\{\{domain\}\}/g, encodeURIComponent(settings.base_domain));
          const headers: Record<string, string> = {};
          if (settings.ddns_webhook_auth) {
            headers.Authorization = settings.ddns_webhook_auth;
          }
          const res = await this.fetcher(resolvedUrl, { method: 'GET', headers });
          if (!res.ok) {
            const text = await res.text();
            throw new Error(`Webhook DDNS returned HTTP ${res.status}: ${text}`);
          }
        }
        message = `Custom DDNS webhook synced -> ${ip}`;
      }
    } catch (err) {
      status = 'error';
      message = err instanceof Error ? err.message : String(err);
      logger.warn('DDNS sync error', { error: message });
    }

    // Sync any enabled per-app DDNS records (useful when migrating legacy per-app domains)
    const recordsUpdated = await this.syncPerAppRecords(ip, settings.ddns_token, settings.ddns_zone_id, force);

    this.settingsService.updateMany({
      ddns_last_ip: ip,
      ddns_last_status: status,
      ddns_last_error: status === 'error' ? message : '',
      ddns_last_synced_at: now,
    });

    return {
      ip,
      provider: settings.ddns_provider,
      baseDomain: effectiveBaseDomain,
      status,
      message,
      recordsUpdated,
    };
  }

  private async upsertCloudflareRecord(
    token: string,
    zoneId: string,
    name: string,
    ip: string,
    proxied: boolean,
  ): Promise<void> {
    const baseUrl = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const listRes = await this.fetcher(`${baseUrl}?type=A&name=${encodeURIComponent(name)}`, { headers });
    const listText = await listRes.text();
    if (!listRes.ok) {
      throw new Error(`Cloudflare query failed (${listRes.status}): ${listText}`);
    }
    const listJson = JSON.parse(listText) as {
      success: boolean;
      result?: Array<{ id: string; content: string }>;
      errors?: Array<{ message: string }>;
    };
    if (!listJson.success) {
      throw new Error(listJson.errors?.[0]?.message || 'Cloudflare API error');
    }

    const existing = listJson.result?.[0];
    const body = JSON.stringify({ type: 'A', name, content: ip, ttl: 120, proxied });

    if (existing) {
      if (existing.content === ip) return;
      const putRes = await this.fetcher(`${baseUrl}/${existing.id}`, {
        method: 'PUT',
        headers,
        body,
      });
      if (!putRes.ok) {
        throw new Error(`Cloudflare update failed (${putRes.status}): ${await putRes.text()}`);
      }
    } else {
      const postRes = await this.fetcher(baseUrl, {
        method: 'POST',
        headers,
        body,
      });
      if (!postRes.ok) {
        throw new Error(`Cloudflare create failed (${postRes.status}): ${await postRes.text()}`);
      }
    }
  }

  private async syncPerAppRecords(
    ip: string,
    defaultToken: string,
    defaultZoneId: string,
    force: boolean,
  ): Promise<number> {
    if (this.demoMode) return 0;

    const rows = this.db
      .prepare('SELECT id, provider, hostname, last_ip, last_status, enabled FROM ddns_records WHERE enabled = 1')
      .all() as Array<{
      id: string;
      provider: string;
      hostname: string;
      last_ip: string;
      last_status: string;
      enabled: number;
    }>;

    let count = 0;
    const now = new Date().toISOString();
    for (const r of rows) {
      if (!force && r.last_ip === ip && r.last_status === 'ok') continue;
      try {
        if (r.provider === 'duckdns' && defaultToken) {
          const domain = r.hostname.replace(/\.duckdns\.org$/i, '');
          const res = await this.fetcher(
            `https://www.duckdns.org/update?domains=${encodeURIComponent(domain)}&token=${encodeURIComponent(defaultToken)}&ip=${encodeURIComponent(ip)}`,
          );
          const body = (await res.text()).trim();
          if (!res.ok || body !== 'OK') {
            throw new Error(`DuckDNS ${res.status}: ${body}`);
          }
        } else if (r.provider === 'cloudflare' && defaultToken && defaultZoneId) {
          await this.upsertCloudflareRecord(defaultToken, defaultZoneId, r.hostname, ip, false);
        }
        this.db
          .prepare('UPDATE ddns_records SET last_ip = ?, last_status = ?, last_error = ?, last_synced_at = ? WHERE id = ?')
          .run(ip, 'ok', '', now, r.id);
        count++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.db
          .prepare('UPDATE ddns_records SET last_status = ?, last_error = ?, last_synced_at = ? WHERE id = ?')
          .run('error', msg, now, r.id);
      }
    }
    return count;
  }

  listRecords(): DdnsRecord[] {
    const rows = this.db.prepare('SELECT * FROM ddns_records ORDER BY hostname ASC').all() as Array<{
      id: string;
      provider: string;
      hostname: string;
      app_id: string | null;
      last_ip: string;
      last_status: string;
      last_error: string;
      last_synced_at: string | null;
      enabled: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      hostname: r.hostname,
      appId: r.app_id,
      lastIp: r.last_ip,
      lastStatus: r.last_status,
      lastError: r.last_error,
      lastSyncedAt: r.last_synced_at,
      enabled: r.enabled === 1,
    }));
  }

  createRecord(input: { provider: string; hostname: string; appId?: string | null }): DdnsRecord {
    const id = crypto.randomUUID();
    const hostname = input.hostname.trim().toLowerCase();
    this.db
      .prepare('INSERT INTO ddns_records (id, provider, hostname, app_id, enabled) VALUES (?, ?, ?, ?, 1)')
      .run(id, input.provider, hostname, input.appId || null);
    return {
      id,
      provider: input.provider,
      hostname,
      appId: input.appId || null,
      lastIp: '',
      lastStatus: 'pending',
      lastError: '',
      lastSyncedAt: null,
      enabled: true,
    };
  }

  deleteRecord(id: string): void {
    this.db.prepare('DELETE FROM ddns_records WHERE id = ?').run(id);
  }

  startScheduler(): void {
    this.stopScheduler();
    const intervalSec = Math.max(60, this.settingsService.getAll().ddns_interval_sec || 300);
    this.timer = setInterval(() => {
      void this.syncAll(false);
    }, intervalSec * 1000);
    // Run initial check shortly after boot if provider is configured
    const settings = this.settingsService.getAll();
    if (settings.ddns_provider !== 'none') {
      void this.syncAll(false);
    }
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
