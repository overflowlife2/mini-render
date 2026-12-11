import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCaddyConfig,
  CaddyService,
  DEFAULT_CADDY_ADMIN_LISTEN,
  resolveCaddyAdminListen,
} from '../services/caddyService';
import { DEFAULT_CADDY_ADMIN_URL, resolveCaddyAdminUrl } from '../config';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { SystemContainerWatcher } from '../services/systemWatcher';

describe('caddyService', () => {
  it('builds valid Caddy JSON config with restricted Unix socket admin API by default', () => {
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

    expect((config.admin as { listen: string }).listen).toBe(DEFAULT_CADDY_ADMIN_LISTEN);
    expect((config.admin as { listen: string }).listen).toBe('unix//var/run/caddy/admin.sock|0600');

    const httpApp = (config.apps as Record<string, any>).http;
    const routes = httpApp.servers.mini_render_ingress.routes as Array<any>;
    expect(routes).toHaveLength(4); // panel + 1 app + 1 discovered + /health
    expect(routes[1].match[0].host).toEqual(['kakeibo.mitsuo.duckdns.org', 'kakeibo.example.com']);
    expect(routes[1].handle[1].upstreams[0].dial).toBe('mr-linekakeibo-abc:3000');

    const tlsPolicy = (config.apps as Record<string, any>).tls.automation.policies[0];
    expect(tlsPolicy.issuers[0].challenges.dns.provider.name).toBe('cloudflare');
    expect(tlsPolicy.issuers[0].email).toBe('mitsuo@example.com');
  });

  it('resolves unix:// URLs to 0600 Unix socket listen addresses and migrates legacy caddy:2019', () => {
    expect(resolveCaddyAdminListen('unix:///var/run/caddy/admin.sock')).toBe(
      'unix//var/run/caddy/admin.sock|0600',
    );
    expect(resolveCaddyAdminListen('http://0.0.0.0:2019')).toBe('127.0.0.1:2019');
    expect(resolveCaddyAdminUrl(undefined, false)).toBe(DEFAULT_CADDY_ADMIN_URL);
    expect(resolveCaddyAdminUrl('http://caddy:2019', true)).toBe(DEFAULT_CADDY_ADMIN_URL);
    expect(resolveCaddyAdminUrl('http://127.0.0.1:2019', true)).toBe('http://127.0.0.1:2019');
  });

  it('posts generated JSON config over Unix domain socket / named pipe on sync()', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org', panel_subdomain: 'panel' });
    const docker = new MockDockerDriver();

    const sockPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\mini-render-caddy-test-${crypto.randomUUID()}`
        : path.join(os.tmpdir(), `mr-caddy-${crypto.randomUUID()}.sock`);

    let receivedPath = '';
    let receivedHost = '';
    let receivedOrigin: string | undefined = 'unexpected';
    let receivedBody = '';

    const server = http.createServer((req, res) => {
      receivedPath = req.url || '';
      receivedHost = req.headers.host || '';
      receivedOrigin = req.headers.origin;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const caddy = new CaddyService(db, settings, docker, `unix://${sockPath}`);
      const status = await caddy.sync();
      expect(status.lastSyncStatus).toBe('ok');
      expect(receivedPath).toBe('/load');
      expect(receivedHost).toBe('localhost');
      expect(receivedOrigin).toBeUndefined();
      expect(receivedBody).toContain('panel.mitsuo.duckdns.org');
      const parsed = JSON.parse(receivedBody) as { admin: { listen: string } };
      expect(parsed.admin.listen).toBe(`unix/${sockPath}|0600`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== 'win32' && fs.existsSync(sockPath)) {
        fs.unlinkSync(sockPath);
      }
      db.close();
    }
  });

  it('preserves HTTP fallback to control panel when base_domain is empty for initial setup', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    const docker = new MockDockerDriver();

    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));

    const { config, routes } = await caddy.generateConfig();
    const serverCfg = (config.apps as Record<string, any>).http.servers.mini_render_ingress;
    expect(serverCfg.listen).toEqual([':80']);
    expect(serverCfg.automatic_https).toEqual({ disable: true });
    expect(serverCfg.routes).toHaveLength(2); // /health + fallback panel proxy
    expect(serverCfg.routes[0].match[0].path).toEqual(['/health']);
    expect(serverCfg.routes[1].match).toBeUndefined();
    expect(serverCfg.routes[1].handle[1].upstreams[0].dial).toBe('mini-render:3000');
    expect(routes[0].hosts).toEqual(['*']);

    // Once base_domain is set, catch-all fallback is replaced by host-matched HTTPS route
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org', panel_subdomain: 'panel' });
    const configured = await caddy.generateConfig();
    const configuredServer = (configured.config.apps as Record<string, any>).http.servers.mini_render_ingress;
    expect(configuredServer.listen).toEqual([':80', ':443']);
    expect(configuredServer.routes.some((r: Record<string, unknown>) => r.match === undefined)).toBe(false);

    db.close();
  });

  it('retries initial Caddy sync while Unix socket is warming up', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    const docker = new MockDockerDriver();

    let attempts = 0;
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => {
      attempts++;
      if (attempts < 3) {
        throw new Error('connect ENOENT /var/run/caddy/admin.sock');
      }
      return { ok: true, status: 200, text: async () => '' };
    });

    const status = await caddy.syncWithRetry(5, 5);
    expect(attempts).toBe(3);
    expect(status.lastSyncStatus).toBe('ok');
    db.close();
  });

  it('automatically resyncs routes when mini-render-caddy emits a Docker start event', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org', panel_subdomain: 'panel' });
    const docker = new MockDockerDriver([
      {
        name: 'mini-render-caddy',
        image: 'caddy:2-alpine',
        ports: [80, 443],
        labels: { 'mini-render.system': 'true', 'mini-render.role': 'caddy' },
      },
    ]);

    let attempts = 0;
    const pushedBodies: string[] = [];
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async (_url, init) => {
      attempts++;
      if (attempts === 1) {
        throw new Error('connect ENOENT /var/run/caddy/admin.sock');
      }
      pushedBodies.push(init?.body || '');
      return { ok: true, status: 200, text: async () => '' };
    });

    const watcher = new SystemContainerWatcher({
      dockerService: docker,
      onCaddyRestart: () => caddy.syncWithRetry(3, 5),
    });
    await watcher.start();

    try {
      await docker.restartContainer('mini-render-caddy');
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(attempts).toBe(2);
      expect(pushedBodies).toHaveLength(1);
      expect(pushedBodies[0]).toContain('panel.mitsuo.duckdns.org');
      expect(caddy.getStatus().lastSyncStatus).toBe('ok');
    } finally {
      watcher.stop();
      db.close();
    }
  });

  it('migrates legacy TCP admin autosave.json to Unix socket before running caddy --resume', () => {
    const shBin =
      process.platform === 'win32'
        ? fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\sh.exe')
          ? 'C:\\Program Files\\Git\\usr\\bin\\sh.exe'
          : 'sh'
        : 'sh';
    const startScriptPath = path.resolve(__dirname, '../../../caddy/start-caddy.sh');
    expect(fs.existsSync(startScriptPath)).toBe(true);
    expect(fs.readFileSync(startScriptPath, 'utf8')).not.toContain('\r');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-caddy-migrate-'));
    try {
      const toPosix = (p: string) =>
        process.platform === 'win32'
          ? p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)
          : p;

      const argsLogPath = path.join(tmpDir, 'caddy-args.txt');
      const fakeCaddyPath = path.join(tmpDir, 'fake-caddy.sh');
      const nodeBinPosix = toPosix(process.execPath);
      const argsLogPosix = toPosix(argsLogPath);
      const fakeCaddyScript = [
        '#!/bin/sh',
        'set -eu',
        'if [ "${1:-}" = "validate" ]; then',
        '  cfg=""',
        '  shift',
        '  while [ "$#" -gt 0 ]; do',
        '    if [ "$1" = "--config" ]; then cfg="$2"; shift 2; else shift; fi',
        '  done',
        `  exec "${nodeBinPosix}" -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));if(!d||typeof d!=='object')process.exit(1);" "$cfg"`,
        'fi',
        `printf '%s\\n' "$*" > "${argsLogPosix}"`,
        '',
      ].join('\n');
      fs.writeFileSync(fakeCaddyPath, fakeCaddyScript, { encoding: 'utf8', mode: 0o755 });

      const bootstrapPath = path.join(tmpDir, 'Caddyfile');
      fs.writeFileSync(bootstrapPath, ':80 {\n  respond "ok" 200\n}\n', 'utf8');

      const sockFile = path.join(tmpDir, 'admin.sock');
      const autosavePath = path.join(tmpDir, 'autosave.json');
      const scriptPosix = toPosix(startScriptPath);
      const fakeCaddyPosix = toPosix(fakeCaddyPath);
      const sockPosix = toPosix(sockFile);
      const expectedListen = `unix/${sockPosix}|0600`;

      const runStart = () => {
        const testPath =
          process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Git\\usr\\bin')
            ? `C:\\Program Files\\Git\\usr\\bin${path.delimiter}${process.env.PATH || ''}`
            : process.env.PATH || '';
        execFileSync(shBin, [scriptPosix], {
          env: {
            ...process.env,
            PATH: testPath,
            CADDY_AUTOSAVE_PATH: toPosix(autosavePath),
            CADDY_ADMIN_SOCK: sockPosix,
            CADDY_BOOTSTRAP_CONFIG: toPosix(bootstrapPath),
            CADDY_BIN: fakeCaddyPosix,
          },
          stdio: 'pipe',
        });
      };

      // Case 1: Minified legacy TCP admin + nested "/admin" route untouched + stale socket deleted
      fs.writeFileSync(sockFile, 'stale', 'utf8');
      fs.writeFileSync(
        autosavePath,
        JSON.stringify({
          admin: { listen: '0.0.0.0:2019' },
          apps: {
            http: {
              servers: {
                s: { routes: [{ match: [{ path: ['/admin'] }], handle: [{ handler: 'reverse_proxy' }] }] },
              },
            },
          },
        }),
        'utf8',
      );
      runStart();
      expect(fs.existsSync(sockFile)).toBe(false);
      const migrated1 = JSON.parse(fs.readFileSync(autosavePath, 'utf8'));
      expect(migrated1.admin).toEqual({ listen: expectedListen });
      expect(migrated1.apps.http.servers.s.routes[0].match[0].path).toEqual(['/admin']);
      expect(fs.readFileSync(argsLogPath, 'utf8')).toContain('--resume');

      // Case 2: Multi-line formatted JSON with nested objects inside "admin"
      fs.writeFileSync(
        autosavePath,
        JSON.stringify(
          {
            admin: {
              listen: ':2019',
              config: { persist: true },
              enforce_origin: true,
            },
            apps: { http: { servers: { srv0: { listen: [':443'] } } } },
          },
          null,
          2,
        ),
        'utf8',
      );
      runStart();
      const migrated2 = JSON.parse(fs.readFileSync(autosavePath, 'utf8'));
      expect(migrated2.admin).toEqual({ listen: expectedListen });
      expect(migrated2.apps.http.servers.srv0.listen).toEqual([':443']);

      // Case 3: Legacy autosave omitting "admin" completely injects Unix socket block
      fs.writeFileSync(
        autosavePath,
        JSON.stringify({ apps: { http: { servers: { srv0: { listen: [':80'] } } } } }),
        'utf8',
      );
      runStart();
      const migrated3 = JSON.parse(fs.readFileSync(autosavePath, 'utf8'));
      expect(migrated3.admin).toEqual({ listen: expectedListen });
      expect(migrated3.apps.http.servers.srv0.listen).toEqual([':80']);

      // Case 4: Corrupt/unvalidatable autosave.json is quarantined to autosave.json.legacy
      fs.writeFileSync(autosavePath, '{"admin":{"listen":":2019"}, BROKEN_JSON', 'utf8');
      runStart();
      expect(fs.existsSync(autosavePath)).toBe(false);
      expect(fs.existsSync(`${autosavePath}.legacy`)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
