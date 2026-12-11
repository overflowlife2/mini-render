import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { CaddyService } from '../services/caddyService';
import { DdnsService } from '../services/ddnsService';

describe('ddnsService', () => {
  it('updates DuckDNS and sets base_domain automatically when empty', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({
      ddns_provider: 'duckdns',
      ddns_domain: 'mitsuo-oci',
      ddns_token: 'duck-secret-token',
    });

    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'http://caddy:2019', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));

    const calls: string[] = [];
    const ddns = new DdnsService(
      db,
      settings,
      caddy,
      async (url) => {
        calls.push(url);
        if (url.includes('api.ipify.org')) {
          return { ok: true, status: 200, text: async () => '198.51.100.25' };
        }
        if (url.includes('duckdns.org/update')) {
          return { ok: true, status: 200, text: async () => 'OK' };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
      },
      false,
    );

    const result = await ddns.syncAll(true);
    expect(result.status).toBe('ok');
    expect(result.ip).toBe('198.51.100.25');
    expect(result.baseDomain).toBe('mitsuo-oci.duckdns.org');
    expect(calls.some((u) => u.includes('domains=mitsuo-oci') && u.includes('ip=198.51.100.25'))).toBe(true);
    expect(settings.getAll().base_domain).toBe('mitsuo-oci.duckdns.org');
    db.close();
  });

  it('supports sslip.io zero-config domain derivation', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({ ddns_provider: 'sslip' });

    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'http://caddy:2019', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));

    const ddns = new DdnsService(
      db,
      settings,
      caddy,
      async () => ({ ok: true, status: 200, text: async () => '203.0.113.99' }),
      false,
    );

    const res = await ddns.syncAll(true);
    expect(res.status).toBe('ok');
    expect(res.baseDomain).toBe('203-0-113-99.sslip.io');
    db.close();
  });

  it('suppresses per-app DDNS external requests in demo mode even with tokens and enabled records', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({
      ddns_provider: 'duckdns',
      ddns_domain: 'mitsuo-oci',
      ddns_token: 'real-duck-token',
      ddns_zone_id: 'real-zone-id',
      base_domain: 'mitsuo-oci.duckdns.org',
    });

    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));

    let fetchCount = 0;
    const ddns = new DdnsService(
      db,
      settings,
      caddy,
      async () => {
        fetchCount++;
        return { ok: true, status: 200, text: async () => 'OK' };
      },
      true,
    );

    ddns.createRecord({ provider: 'duckdns', hostname: 'legacy-app.duckdns.org' });
    ddns.createRecord({ provider: 'cloudflare', hostname: 'legacy-cf.example.com' });

    const res = await ddns.syncAll(true);
    expect(res.status).toBe('ok');
    expect(res.recordsUpdated).toBe(0);
    expect(fetchCount).toBe(0);
    db.close();
  });
});
