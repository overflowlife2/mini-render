import type { SqliteDb } from '../db/sqlite';
import { decrypt, encrypt } from '../utils/crypto';

export type TlsMode = 'auto' | 'dns01_cloudflare' | 'dns01_duckdns' | 'local_internal' | 'disabled';
export type DdnsProvider = 'none' | 'duckdns' | 'cloudflare' | 'sslip' | 'webhook';

export interface SystemSettings {
  base_domain: string;
  panel_subdomain: string;
  tls_mode: TlsMode;
  acme_email: string;
  ddns_provider: DdnsProvider;
  ddns_token: string;
  ddns_domain: string;
  ddns_zone_id: string;
  ddns_proxied: boolean;
  ddns_webhook_url: string;
  ddns_webhook_auth: string;
  ddns_interval_sec: number;
  ddns_last_ip: string;
  ddns_last_status: string;
  ddns_last_error: string;
  ddns_last_synced_at: string;
  auto_expose_discovered: boolean;
  github_pat: string;
  global_webhook_secret: string;
  pg_external_host: string;
  pg_external_port: number;
}

const SECRET_KEYS = new Set<keyof SystemSettings>([
  'ddns_token',
  'ddns_webhook_auth',
  'github_pat',
  'global_webhook_secret',
]);

const DEFAULT_SETTINGS: SystemSettings = {
  base_domain: '',
  panel_subdomain: 'panel',
  tls_mode: 'auto',
  acme_email: '',
  ddns_provider: 'none',
  ddns_token: '',
  ddns_domain: '',
  ddns_zone_id: '',
  ddns_proxied: false,
  ddns_webhook_url: '',
  ddns_webhook_auth: '',
  ddns_interval_sec: 300,
  ddns_last_ip: '',
  ddns_last_status: 'idle',
  ddns_last_error: '',
  ddns_last_synced_at: '',
  auto_expose_discovered: false,
  github_pat: '',
  global_webhook_secret: '',
  pg_external_host: '',
  pg_external_port: 5432,
};

export type MaskedSystemSettings = Omit<
  SystemSettings,
  'ddns_token' | 'ddns_webhook_auth' | 'github_pat' | 'global_webhook_secret'
> & {
  has_ddns_token: boolean;
  has_ddns_webhook_auth: boolean;
  has_github_pat: boolean;
  has_global_webhook_secret: boolean;
};

export class SettingsService {
  constructor(
    private readonly db: SqliteDb,
    private readonly masterKey: string,
  ) {}

  getRaw(key: keyof SystemSettings): string | undefined {
    const row = this.db
      .prepare('SELECT value, is_secret FROM settings WHERE key = ?')
      .get(key) as { value: string; is_secret: number } | undefined;
    if (!row) return undefined;
    if (row.is_secret === 1 && row.value) {
      try {
        return decrypt(row.value, this.masterKey);
      } catch {
        return '';
      }
    }
    return row.value;
  }

  setRaw(key: keyof SystemSettings, value: string): void {
    const isSecret = SECRET_KEYS.has(key) ? 1 : 0;
    const stored = isSecret === 1 && value !== '' ? encrypt(value, this.masterKey) : value;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO settings (key, value, is_secret, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, is_secret = excluded.is_secret, updated_at = excluded.updated_at`,
      )
      .run(key, stored, isSecret, now);
  }

  getAll(): SystemSettings {
    const rows = this.db.prepare('SELECT key, value, is_secret FROM settings').all() as Array<{
      key: string;
      value: string;
      is_secret: number;
    }>;
    const map = new Map<string, string>();
    for (const row of rows) {
      if (row.is_secret === 1 && row.value) {
        try {
          map.set(row.key, decrypt(row.value, this.masterKey));
        } catch {
          map.set(row.key, '');
        }
      } else {
        map.set(row.key, row.value);
      }
    }

    return {
      base_domain: map.get('base_domain') ?? DEFAULT_SETTINGS.base_domain,
      panel_subdomain: map.get('panel_subdomain') ?? DEFAULT_SETTINGS.panel_subdomain,
      tls_mode: (map.get('tls_mode') as TlsMode) || DEFAULT_SETTINGS.tls_mode,
      acme_email: map.get('acme_email') ?? DEFAULT_SETTINGS.acme_email,
      ddns_provider: (map.get('ddns_provider') as DdnsProvider) || DEFAULT_SETTINGS.ddns_provider,
      ddns_token: map.get('ddns_token') ?? DEFAULT_SETTINGS.ddns_token,
      ddns_domain: map.get('ddns_domain') ?? DEFAULT_SETTINGS.ddns_domain,
      ddns_zone_id: map.get('ddns_zone_id') ?? DEFAULT_SETTINGS.ddns_zone_id,
      ddns_proxied: (map.get('ddns_proxied') ?? 'false') === 'true',
      ddns_webhook_url: map.get('ddns_webhook_url') ?? DEFAULT_SETTINGS.ddns_webhook_url,
      ddns_webhook_auth: map.get('ddns_webhook_auth') ?? DEFAULT_SETTINGS.ddns_webhook_auth,
      ddns_interval_sec: Number(map.get('ddns_interval_sec') ?? DEFAULT_SETTINGS.ddns_interval_sec),
      ddns_last_ip: map.get('ddns_last_ip') ?? DEFAULT_SETTINGS.ddns_last_ip,
      ddns_last_status: map.get('ddns_last_status') ?? DEFAULT_SETTINGS.ddns_last_status,
      ddns_last_error: map.get('ddns_last_error') ?? DEFAULT_SETTINGS.ddns_last_error,
      ddns_last_synced_at: map.get('ddns_last_synced_at') ?? DEFAULT_SETTINGS.ddns_last_synced_at,
      auto_expose_discovered: (map.get('auto_expose_discovered') ?? 'false') === 'true',
      github_pat: map.get('github_pat') ?? DEFAULT_SETTINGS.github_pat,
      global_webhook_secret: map.get('global_webhook_secret') ?? DEFAULT_SETTINGS.global_webhook_secret,
      pg_external_host: map.get('pg_external_host') ?? DEFAULT_SETTINGS.pg_external_host,
      pg_external_port: Number(map.get('pg_external_port') ?? DEFAULT_SETTINGS.pg_external_port),
    };
  }

  getMasked(): MaskedSystemSettings {
    const all = this.getAll();
    const {
      ddns_token,
      ddns_webhook_auth,
      github_pat,
      global_webhook_secret,
      ...rest
    } = all;
    return {
      ...rest,
      has_ddns_token: ddns_token.length > 0,
      has_ddns_webhook_auth: ddns_webhook_auth.length > 0,
      has_github_pat: github_pat.length > 0,
      has_global_webhook_secret: global_webhook_secret.length > 0,
    };
  }

  updateMany(patch: Partial<SystemSettings>): SystemSettings {
    const entries = Object.entries(patch) as Array<[keyof SystemSettings, unknown]>;
    for (const [key, val] of entries) {
      if (val === undefined) continue;
      if (typeof val === 'boolean') {
        this.setRaw(key, val ? 'true' : 'false');
      } else if (typeof val === 'number') {
        this.setRaw(key, String(val));
      } else if (typeof val === 'string') {
        this.setRaw(key, val);
      }
    }
    return this.getAll();
  }
}
