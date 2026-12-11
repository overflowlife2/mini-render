import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMiniRenderApp, type MiniRenderContext } from '../app';
import { loadConfig, type AppConfig } from '../config';
import { getActiveSetupTokenForDisplay } from '../printSetupToken';

describe('API end-to-end integration', () => {
  let ctx: MiniRenderContext;
  let baseUrl: string;
  let server: ReturnType<MiniRenderContext['app']['listen']>;
  let authCookie = '';
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-api-int-'));
    const config: AppConfig = {
      port: 0,
      nodeEnv: 'test',
      dataDir: tmpDir,
      masterKey: 'integration-master-key-32-chars!!',
      jwtSecret: 'integration-jwt-secret-32-chars!!',
      setupToken: '',
      dockerSocket: '/var/run/docker.sock',
      dockerNetwork: 'mini-render-net',
      buildConcurrency: 1,
      caddyAdminUrl: 'http://caddy:2019',
      pgAdminHost: 'postgres',
      pgAdminPort: 5432,
      pgAdminUser: 'postgres',
      pgAdminPassword: 'pg-password',
      pgExternalHost: '',
      pgExternalPort: 5432,
      redisHost: 'redis',
      redisPort: 6379,
      redisPassword: 'redis-password',
      demoMode: true,
    };

    ctx = await createMiniRenderApp(config, {
      caddyFetcher: async () => ({ ok: true, status: 200, text: async () => '' }),
      ddnsFetcher: async () => ({ ok: true, status: 200, text: async () => '203.0.113.42' }),
    });

    await new Promise<void>((resolve) => {
      server = ctx.app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    ctx.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(pathname: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (authCookie) headers.set('cookie', authCookie);
    if (init.body && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    return fetch(`${baseUrl}${pathname}`, { ...init, headers });
  }

  it('requires setup then auth, manages apps/.env/webhooks, discovery, DBaaS, and Caddy preview', async () => {
    // 1. Public health
    const healthRes = await api('/api/health');
    expect(healthRes.status).toBe(200);

    // 2. Unauthenticated request blocked
    const unauthRes = await api('/api/apps');
    expect(unauthRes.status).toBe(401);

    // 3. Initial admin setup
    const setupRes = await api('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ username: 'mitsuo', password: 'password1234' }),
    });
    expect(setupRes.status).toBe(201);
    const setCookie = setupRes.headers.get('set-cookie');
    expect(setCookie).toContain('mr_session=');
    authCookie = setCookie!.split(';')[0];

    // 4. Dashboard & seeded apps
    const dashRes = await api('/api/dashboard');
    expect(dashRes.status).toBe(200);
    const dashJson = (await dashRes.json()) as { counts: { totalApps: number } };
    expect(dashJson.counts.totalApps).toBeGreaterThanOrEqual(5);

    // 5. Create new app + import .env + verify encryption at rest in SQLite
    const createAppRes = await api('/api/apps', {
      method: 'POST',
      body: JSON.stringify({
        name: 'My Test Bot',
        repoUrl: 'https://github.com/mitsuo/my-test-bot',
        port: 4000,
        deployImmediately: true,
      }),
    });
    expect(createAppRes.status).toBe(201);
    const createdApp = ((await createAppRes.json()) as { app: { id: string } }).app;
    await ctx.deployService.waitForAppQueue(createdApp.id);

    const envImportRes = await api(`/api/apps/${createdApp.id}/env/import`, {
      method: 'POST',
      body: JSON.stringify({
        envText: 'SECRET_TOKEN=super-secret-value-999\nPORT=4000\n',
        saveAndRestart: true,
      }),
    });
    expect(envImportRes.status).toBe(200);
    await ctx.deployService.waitForAppQueue(createdApp.id);

    const rawRow = ctx.db
      .prepare('SELECT encrypted_value FROM env_vars WHERE app_id = ? AND key = ?')
      .get(createdApp.id, 'SECRET_TOKEN') as { encrypted_value: string };
    expect(rawRow.encrypted_value).not.toContain('super-secret-value-999');

    // 6. Trigger GitHub webhook with HMAC signature
    const detailRes = await api(`/api/apps/${createdApp.id}`);
    const detailJson = (await detailRes.json()) as { webhookSecret: string };
    const whBody = JSON.stringify({
      ref: 'refs/heads/main',
      repository: { clone_url: 'https://github.com/mitsuo/my-test-bot.git' },
      head_commit: { id: 'abc1234', message: 'webhook test' },
    });
    const sig =
      'sha256=' +
      crypto.createHmac('sha256', detailJson.webhookSecret).update(whBody).digest('hex');

    const whRes = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'push',
        'x-hub-signature-256': sig,
      },
      body: whBody,
    });
    expect(whRes.status).toBe(202);
    await ctx.deployService.waitForAppQueue(createdApp.id);

    // 7. Discovery toggle
    const discRes = await api('/api/discovery');
    const discJson = (await discRes.json()) as { containers: Array<{ containerId: string; containerName: string }> };
    const hatena = discJson.containers.find((c) => c.containerName === 'Re-hatena-bookmark')!;
    const toggleRes = await api(`/api/discovery/${hatena.containerId}`, {
      method: 'PATCH',
      body: JSON.stringify({ exposed: true, subdomain: 'hatena', targetPort: 5000 }),
    });
    expect(toggleRes.status).toBe(200);

    // 8. DBaaS create + branch + link to app
    const createDbRes = await api('/api/databases', {
      method: 'POST',
      body: JSON.stringify({ name: 'test-app-db', engine: 'postgres' }),
    });
    expect(createDbRes.status).toBe(201);
    const dbId = ((await createDbRes.json()) as { database: { id: string } }).database.id;

    const branchRes = await api(`/api/databases/${dbId}/branch`, {
      method: 'POST',
      body: JSON.stringify({ branchName: 'pr-12' }),
    });
    expect(branchRes.status).toBe(201);

    const linkRes = await api(`/api/databases/${dbId}/link`, {
      method: 'POST',
      body: JSON.stringify({ appId: createdApp.id, envKey: 'DATABASE_URL' }),
    });
    expect(linkRes.status).toBe(200);

    // 9. Caddy preview
    const caddyRes = await api('/api/settings/caddy/preview');
    expect(caddyRes.status).toBe(200);
    const caddyJson = (await caddyRes.json()) as { routes: Array<{ hosts: string[] }> };
    expect(caddyJson.routes.some((r) => r.hosts.includes('hatena.mitsuo-oci.duckdns.org'))).toBe(true);
  });

  it('requires a one-time setup token for initial admin registration when demoMode is false', async () => {
    const startApp = async (explicitSetupToken = '') => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-setup-guard-'));
      const testCtx = await createMiniRenderApp(
        {
          port: 0,
          nodeEnv: 'production',
          dataDir,
          masterKey: 'guard-master-key-32-characters!!',
          jwtSecret: 'guard-jwt-secret-32-characters!!',
          setupToken: explicitSetupToken,
          dockerSocket: '/var/run/docker.sock',
          dockerNetwork: 'mini-render-net',
          buildConcurrency: 1,
          caddyAdminUrl: 'unix:///var/run/caddy/admin.sock',
          pgAdminHost: 'postgres',
          pgAdminPort: 5432,
          pgAdminUser: 'postgres',
          pgAdminPassword: 'pg-password',
          pgExternalHost: '',
          pgExternalPort: 5432,
          redisHost: 'redis',
          redisPort: 6379,
          redisPassword: 'redis-password',
          demoMode: false,
        },
        {
          dockerDriver: ctx.dockerService,
          caddyFetcher: async () => ({ ok: true, status: 200, text: async () => '' }),
          ddnsFetcher: async () => ({ ok: true, status: 200, text: async () => '203.0.113.42' }),
        },
      );
      let srv!: ReturnType<MiniRenderContext['app']['listen']>;
      await new Promise<void>((resolve) => {
        srv = testCtx.app.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = srv.address() as AddressInfo;
      return {
        testCtx,
        srv,
        dataDir,
        url: `http://127.0.0.1:${addr.port}`,
      };
    };

    // Case A: Auto-generated setup-token file on disk
    const fileCase = await startApp('');
    try {
      const tokenPath = path.join(fileCase.dataDir, 'setup-token');
      expect(fs.existsSync(tokenPath)).toBe(true);
      const generatedToken = fs.readFileSync(tokenPath, 'utf8').trim();
      expect(generatedToken.length).toBeGreaterThanOrEqual(32);

      const statusRes = await fetch(`${fileCase.url}/api/auth/status`);
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toEqual({ needsSetup: true, requiresSetupToken: true });

      const missingTokenRes = await fetch(`${fileCase.url}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'attacker', password: 'password1234' }),
      });
      expect(missingTokenRes.status).toBe(403);

      const wrongTokenRes = await fetch(`${fileCase.url}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'attacker',
          password: 'password1234',
          setupToken: 'wrong-token-value',
        }),
      });
      expect(wrongTokenRes.status).toBe(403);

      const validSetupRes = await fetch(`${fileCase.url}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'mitsuo',
          password: 'password1234',
          setupToken: generatedToken,
        }),
      });
      expect(validSetupRes.status).toBe(201);
      expect(fs.existsSync(tokenPath)).toBe(false);

      const afterStatus = await fetch(`${fileCase.url}/api/auth/status`);
      expect(await afterStatus.json()).toEqual({ needsSetup: false, requiresSetupToken: false });

      const repeatRes = await fetch(`${fileCase.url}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'attacker2',
          password: 'password1234',
          setupToken: generatedToken,
        }),
      });
      expect(repeatRes.status).toBe(409);
    } finally {
      fileCase.testCtx.shutdown();
      await new Promise<void>((resolve) => fileCase.srv.close(() => resolve()));
      fs.rmSync(fileCase.dataDir, { recursive: true, force: true });
    }

    // Case B: Explicit SETUP_TOKEN env var
    const envCase = await startApp('explicit-env-setup-secret-123');
    try {
      const wrongEnvRes = await fetch(`${envCase.url}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'attacker',
          password: 'password1234',
          setupToken: 'not-matching',
        }),
      });
      expect(wrongEnvRes.status).toBe(403);

      const okEnvRes = await fetch(`${envCase.url}/api/auth/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'mitsuo',
          password: 'password1234',
          setupToken: 'explicit-env-setup-secret-123',
        }),
      });
      expect(okEnvRes.status).toBe(201);
    } finally {
      envCase.testCtx.shutdown();
      await new Promise<void>((resolve) => envCase.srv.close(() => resolve()));
      fs.rmSync(envCase.dataDir, { recursive: true, force: true });
    }
    // Case C: Shared SETUP_TOKEN resolution matches between loadConfig()/AuthService and printSetupToken CLI
    const edgeValues = [
      { raw: '  change-me-foo  ', expectSource: 'file' as const },
      { raw: '   ', expectSource: 'file' as const },
      { raw: '', expectSource: 'file' as const },
      { raw: '  my token with spaces  ', expectSource: 'env' as const, expected: 'my token with spaces' },
    ];

    for (const edge of edgeValues) {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-tok-sync-'));
      const envObj: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        DATA_DIR: dataDir,
        MASTER_KEY: 'sync-master-key-32-characters!!!!',
        JWT_SECRET: 'sync-jwt-secret-32-characters!!!!',
        SETUP_TOKEN: edge.raw,
        DEMO_MODE: 'false',
      };
      const cfg = loadConfig(envObj);
      const testCtx = await createMiniRenderApp(cfg, {
        dockerDriver: ctx.dockerService,
        caddyFetcher: async () => ({ ok: true, status: 200, text: async () => '' }),
        ddnsFetcher: async () => ({ ok: true, status: 200, text: async () => '203.0.113.42' }),
      });
      let srv!: ReturnType<MiniRenderContext['app']['listen']>;
      await new Promise<void>((resolve) => {
        srv = testCtx.app.listen(0, '127.0.0.1', () => resolve());
      });
      try {
        const displayed = getActiveSetupTokenForDisplay(envObj);
        expect(displayed.source).toBe(edge.expectSource);
        if (edge.expected) {
          expect(displayed.token).toBe(edge.expected);
        }

        const addr = srv.address() as AddressInfo;
        const setupRes = await fetch(`http://127.0.0.1:${addr.port}/api/auth/setup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'mitsuo',
            password: 'password1234',
            setupToken: displayed.token,
          }),
        });
        expect(setupRes.status).toBe(201);
      } finally {
        testCtx.shutdown();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    }
  });
});
