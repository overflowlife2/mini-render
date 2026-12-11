import { describe, expect, it } from 'vitest';
import { buildCaddyConfig, CaddyService } from '../services/caddyService';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';

describe('caddyService', () => {
  it('builds valid Caddy JSON config with panel, apps, discovered routes, and DNS-01 TLS', () => {
    const config = buildCaddyConfig({
      panelHosts: ['panel.mitsuo.duckdns.org'],
      panelDial: 'mini-render:3000',
      appTargets: [
        {
          name: 'LineKakeibo',
          hosts: ['kakeibo.mitsuo.duckdns.org', 'kakeibo.example.com'],
          dial: 'mr-linekakeibo-abc:3000',
        },
      ],
      discoveredTargets: [
        {
          name: 'my-podtube',
          hosts: ['my-podtube.mitsuo.duckdns.org'],
          dial: 'my-podtube:8080',
        },
      ],
      tlsMode: 'dns01_cloudflare',
      acmeEmail: 'mitsuo@example.com',
    });

    const httpApp = (config.apps as Record<string, any>).http;
    const routes = httpApp.servers.mini_render_ingress.routes as Array<any>;
    expect(routes).toHaveLength(4); // panel + 1 app + 1 discovered + /health
    expect(routes[1].match[0].host).toEqual(['kakeibo.mitsuo.duckdns.org', 'kakeibo.example.com']);
    expect(routes[1].handle[1].upstreams[0].dial).toBe('mr-linekakeibo-abc:3000');

    const tlsPolicy = (config.apps as Record<string, any>).tls.automation.policies[0];
    expect(tlsPolicy.issuers[0].challenges.dns.provider.name).toBe('cloudflare');
    expect(tlsPolicy.issuers[0].email).toBe('mitsuo@example.com');
  });

  it('posts generated JSON config to Caddy Admin API on sync()', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org', panel_subdomain: 'panel' });

    const docker = new MockDockerDriver();
    let capturedUrl = '';
    let capturedBody = '';
    const caddy = new CaddyService(db, settings, docker, 'http://caddy:2019', async (url, init) => {
      capturedUrl = url;
      capturedBody = init?.body || '';
      return { ok: true, status: 200, text: async () => '' };
    });

    const status = await caddy.sync();
    expect(status.lastSyncStatus).toBe('ok');
    expect(capturedUrl).toBe('http://caddy:2019/load');
    expect(capturedBody).toContain('panel.mitsuo.duckdns.org');
    db.close();
  });
});
