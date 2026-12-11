import http from 'node:http';
import type { SqliteDb } from '../db/sqlite';
import type { SettingsService, TlsMode } from './settingsService';
import type { IDockerDriver } from './dockerService';
import { logger } from '../utils/logger';

export const DEFAULT_CADDY_ADMIN_LISTEN = 'unix//var/run/caddy/admin.sock|0600';

export function resolveCaddyAdminListen(caddyAdminUrl: string): string {
  const trimmed = caddyAdminUrl.trim();
  if (!trimmed || trimmed.startsWith('unix://')) {
    const raw = trimmed ? trimmed.slice('unix://'.length) : '/var/run/caddy/admin.sock';
    const socketPath = raw.split('|')[0] || '/var/run/caddy/admin.sock';
    return `unix/${socketPath}|0600`;
  }
  try {
    const parsed = new URL(trimmed);
    const port = parsed.port || '2019';
    const host = parsed.hostname === '0.0.0.0' ? '127.0.0.1' : parsed.hostname;
    return `${host}:${port}`;
  } catch {
    return DEFAULT_CADDY_ADMIN_LISTEN;
  }
}

export function parseUnixLoadUrl(url: string): { socketPath: string; requestPath: string } {
  const withoutScheme = url.slice('unix://'.length);
  const pipeIdx = withoutScheme.indexOf('|');
  const clean = pipeIdx >= 0 ? withoutScheme.slice(0, pipeIdx) : withoutScheme;
  if (clean.endsWith('/load')) {
    return { socketPath: clean.slice(0, -'/load'.length), requestPath: '/load' };
  }
  return { socketPath: clean, requestPath: '/load' };
}

export function createDefaultCaddyFetcher(): FetchLike {
  return async (url, init) => {
    if (!url.startsWith('unix://')) {
      return fetch(url, init);
    }

    const { socketPath, requestPath } = parseUnixLoadUrl(url);
    const body = init?.body || '';
    const bodyBuf = Buffer.from(body, 'utf8');

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: requestPath,
          method: init?.method || 'POST',
          headers: {
            'Content-Type': 'application/json',
            Host: 'localhost',
            'Content-Length': String(bodyBuf.length),
            ...(init?.headers || {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('end', () => {
            const textBody = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 500;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              text: async () => textBody,
            });
          });
        },
      );

      const onAbort = () => {
        req.destroy(new Error('Caddy Unix socket request aborted'));
      };
      if (init?.signal) {
        if (init.signal.aborted) {
          onAbort();
          return;
        }
        init.signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('error', (err) => {
        reject(err);
      });
      req.write(bodyBuf);
      req.end();
    });
  };
}

export interface CaddyRouteTarget {
  hosts: string[];
  dial: string;
  sourceType: 'panel' | 'app' | 'discovered';
  label: string;
}

export interface CaddyConfigInput {
  panelHosts: string[];
  panelDial: string;
  appTargets: Array<{ name: string; hosts: string[]; dial: string }>;
  discoveredTargets: Array<{ name: string; hosts: string[]; dial: string }>;
  tlsMode: TlsMode;
  acmeEmail: string;
  adminListen?: string;
}

export interface CaddySyncStatus {
  lastSyncAt: string | null;
  lastSyncStatus: 'ok' | 'error' | 'offline' | 'never';
  lastError: string;
  routeCount: number;
  lastConfigJson: string;
}

function buildTlsAutomation(tlsMode: TlsMode, acmeEmail: string, allHosts: string[]): Record<string, unknown> | undefined {
  if (tlsMode === 'disabled' || allHosts.length === 0) {
    return undefined;
  }

  if (tlsMode === 'local_internal') {
    return {
      policies: [
        {
          subjects: allHosts,
          issuers: [{ module: 'internal' }],
        },
      ],
    };
  }

  if (tlsMode === 'dns01_cloudflare') {
    const issuer: Record<string, unknown> = {
      module: 'acme',
      challenges: {
        dns: {
          provider: {
            name: 'cloudflare',
            api_token: '{env.CF_API_TOKEN}',
          },
        },
      },
    };
    if (acmeEmail) issuer.email = acmeEmail;
    return { policies: [{ subjects: allHosts, issuers: [issuer] }] };
  }

  if (tlsMode === 'dns01_duckdns') {
    const issuer: Record<string, unknown> = {
      module: 'acme',
      challenges: {
        dns: {
          provider: {
            name: 'duckdns',
            api_token: '{env.DUCKDNS_API_TOKEN}',
          },
        },
      },
    };
    if (acmeEmail) issuer.email = acmeEmail;
    return { policies: [{ subjects: allHosts, issuers: [issuer] }] };
  }

  // Default: 'auto' HTTP-01 via Let's Encrypt / ZeroSSL
  const issuer: Record<string, unknown> = { module: 'acme' };
  if (acmeEmail) issuer.email = acmeEmail;
  return {
    policies: [
      {
        subjects: allHosts,
        issuers: [issuer],
      },
    ],
  };
}

export function buildCaddyConfig(input: CaddyConfigInput): Record<string, unknown> {
  const routes: Array<Record<string, unknown>> = [];
  const allHostsSet = new Set<string>();

  const addProxyRoute = (hosts: string[], dial: string) => {
    const cleanHosts = Array.from(
      new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean)),
    );
    if (cleanHosts.length === 0) return;

    for (const h of cleanHosts) allHostsSet.add(h);

    routes.push({
      match: [{ host: cleanHosts }],
      handle: [
        {
          handler: 'headers',
          response: {
            set: {
              'X-Content-Type-Options': ['nosniff'],
              'X-Frame-Options': ['SAMEORIGIN'],
              'Referrer-Policy': ['strict-origin-when-cross-origin'],
            },
          },
        },
        {
          handler: 'reverse_proxy',
          upstreams: [{ dial }],
        },
      ],
      terminal: true,
    });
  };

  addProxyRoute(input.panelHosts, input.panelDial);

  for (const app of input.appTargets) {
    addProxyRoute(app.hosts, app.dial);
  }

  for (const disc of input.discoveredTargets) {
    addProxyRoute(disc.hosts, disc.dial);
  }

  // Always keep a local :80 health route
  routes.push({
    match: [{ path: ['/health'] }],
    handle: [{ handler: 'static_response', status_code: 200, body: 'ok' }],
    terminal: true,
  });

  // Before base_domain / panel_subdomain is configured, keep public-IP HTTP access to initial setup
  const cleanPanelHosts = input.panelHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (cleanPanelHosts.length === 0 && input.panelDial) {
    routes.push({
      handle: [
        {
          handler: 'headers',
          response: {
            set: {
              'X-Content-Type-Options': ['nosniff'],
              'X-Frame-Options': ['SAMEORIGIN'],
              'Referrer-Policy': ['strict-origin-when-cross-origin'],
            },
          },
        },
        {
          handler: 'reverse_proxy',
          upstreams: [{ dial: input.panelDial }],
        },
      ],
      terminal: true,
    });
  }

  const allHosts = Array.from(allHostsSet);
  const disableHttps = input.tlsMode === 'disabled' || allHosts.length === 0;
  const listenPorts = disableHttps ? [':80'] : [':80', ':443'];

  const config: Record<string, unknown> = {
    admin: {
      listen: input.adminListen || DEFAULT_CADDY_ADMIN_LISTEN,
    },
    apps: {
      http: {
        servers: {
          mini_render_ingress: {
            listen: listenPorts,
            routes,
            ...(disableHttps
              ? { automatic_https: { disable: true } }
              : {}),
          },
        },
      },
    },
  };

  const tlsAutomation = buildTlsAutomation(input.tlsMode, input.acmeEmail, allHosts);
  if (tlsAutomation) {
    (config.apps as Record<string, unknown>).tls = { automation: tlsAutomation };
  }

  return config;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export class CaddyService {
  private lastStatus: CaddySyncStatus = {
    lastSyncAt: null,
    lastSyncStatus: 'never',
    lastError: '',
    routeCount: 0,
    lastConfigJson: '',
  };

  constructor(
    private readonly db: SqliteDb,
    private readonly settingsService: SettingsService,
    private readonly dockerService: IDockerDriver,
    private readonly caddyAdminUrl: string,
    private readonly fetcher: FetchLike = createDefaultCaddyFetcher(),
  ) {}

  async generateConfig(): Promise<{ config: Record<string, unknown>; routes: CaddyRouteTarget[] }> {
    const settings = this.settingsService.getAll();
    const baseDomain = settings.base_domain.trim().toLowerCase();

    const containers = await this.dockerService.listContainers(true);
    const byId = new Map(containers.map((c) => [c.id, c]));
    const byName = new Map(containers.map((c) => [c.name, c]));

    const panelHosts: string[] = [];
    if (baseDomain && settings.panel_subdomain) {
      panelHosts.push(`${settings.panel_subdomain.trim().toLowerCase()}.${baseDomain}`);
    }

    const routesSummary: CaddyRouteTarget[] = [];
    if (panelHosts.length > 0) {
      routesSummary.push({
        hosts: panelHosts,
        dial: 'mini-render:3000',
        sourceType: 'panel',
        label: 'Mini-Render Control Panel',
      });
    } else {
      routesSummary.push({
        hosts: ['*'],
        dial: 'mini-render:3000',
        sourceType: 'panel',
        label: 'Mini-Render Control Panel (Bootstrap HTTP)',
      });
    }

    // Managed Web Apps
    const apps = this.db
      .prepare(
        `SELECT id, name, slug, service_type, port, subdomain, custom_domains, status, current_container_id
         FROM apps WHERE service_type = 'web'`,
      )
      .all() as Array<{
      id: string;
      name: string;
      slug: string;
      service_type: string;
      port: number;
      subdomain: string;
      custom_domains: string;
      status: string;
      current_container_id: string;
    }>;

    const appTargets: Array<{ name: string; hosts: string[]; dial: string }> = [];
    for (const app of apps) {
      const container = app.current_container_id ? byId.get(app.current_container_id) : undefined;
      const isRunning = container ? container.state === 'running' : app.status === 'running';
      if (!isRunning) continue;

      const targetHost = container?.name || `mr-${app.slug}`;
      const hosts = this.resolveHosts(app.subdomain || app.slug, app.custom_domains, baseDomain);
      if (hosts.length === 0) continue;

      const dial = `${targetHost}:${app.port || 3000}`;
      appTargets.push({ name: app.name, hosts, dial });
      routesSummary.push({
        hosts,
        dial,
        sourceType: 'app',
        label: app.name,
      });
    }

    // Exposed Discovered Containers
    const discovered = this.db
      .prepare(
        `SELECT container_id, container_name, state, target_port, subdomain, custom_domains
         FROM discovered_containers
         WHERE exposed = 1 AND managed_by_app_id = ''`,
      )
      .all() as Array<{
      container_id: string;
      container_name: string;
      state: string;
      target_port: number;
      subdomain: string;
      custom_domains: string;
    }>;

    const discoveredTargets: Array<{ name: string; hosts: string[]; dial: string }> = [];
    for (const d of discovered) {
      const live = byId.get(d.container_id) || byName.get(d.container_name);
      const isRunning = live ? live.state === 'running' : d.state === 'running';
      if (!isRunning || d.target_port <= 0) continue;

      const hosts = this.resolveHosts(d.subdomain || d.container_name, d.custom_domains, baseDomain);
      if (hosts.length === 0) continue;

      const dial = `${live?.name || d.container_name}:${d.target_port}`;
      discoveredTargets.push({ name: d.container_name, hosts, dial });
      routesSummary.push({
        hosts,
        dial,
        sourceType: 'discovered',
        label: d.container_name,
      });
    }

    const config = buildCaddyConfig({
      panelHosts,
      panelDial: 'mini-render:3000',
      appTargets,
      discoveredTargets,
      tlsMode: settings.tls_mode,
      acmeEmail: settings.acme_email,
      adminListen: resolveCaddyAdminListen(this.caddyAdminUrl),
    });

    return { config, routes: routesSummary };
  }

  async sync(): Promise<CaddySyncStatus> {
    const now = new Date().toISOString();
    let json = '';
    let routeCount = 0;

    try {
      const { config, routes } = await this.generateConfig();
      json = JSON.stringify(config, null, 2);
      routeCount = routes.length;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastStatus = {
        lastSyncAt: now,
        lastSyncStatus: 'error',
        lastError: `Config generation failed: ${msg}`,
        routeCount: this.lastStatus.routeCount,
        lastConfigJson: this.lastStatus.lastConfigJson,
      };
      logger.warn('Caddy config generation failed', { error: msg });
      return this.lastStatus;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const res = await this.fetcher(`${this.caddyAdminUrl}/load`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: json,
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));

      if (!res.ok) {
        const body = await res.text();
        this.lastStatus = {
          lastSyncAt: now,
          lastSyncStatus: 'error',
          lastError: `HTTP ${res.status}: ${body}`,
          routeCount,
          lastConfigJson: json,
        };
        logger.warn('Caddy config reload failed', { status: res.status, body });
      } else {
        this.lastStatus = {
          lastSyncAt: now,
          lastSyncStatus: 'ok',
          lastError: '',
          routeCount,
          lastConfigJson: json,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastStatus = {
        lastSyncAt: now,
        lastSyncStatus: 'offline',
        lastError: msg,
        routeCount,
        lastConfigJson: json,
      };
      logger.debug('Caddy Admin API unreachable (offline/demo)', { error: msg });
    }

    return this.lastStatus;
  }

  async syncWithRetry(maxAttempts = 10, delayMs = 1000): Promise<CaddySyncStatus> {
    let status = await this.sync();
    for (let attempt = 2; attempt <= maxAttempts && status.lastSyncStatus === 'offline'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      status = await this.sync();
    }
    return status;
  }

  getStatus(): CaddySyncStatus {
    return { ...this.lastStatus };
  }

  private resolveHosts(subdomain: string, customDomainsJson: string, baseDomain: string): string[] {
    const hosts: string[] = [];
    const sub = subdomain.trim().toLowerCase();
    if (sub && baseDomain) {
      hosts.push(`${sub}.${baseDomain}`);
    }
    try {
      const custom = JSON.parse(customDomainsJson) as unknown;
      if (Array.isArray(custom)) {
        for (const item of custom) {
          if (typeof item === 'string' && item.trim()) {
            hosts.push(item.trim().toLowerCase());
          }
        }
      }
    } catch {
      // Ignore malformed JSON
    }
    return Array.from(new Set(hosts));
  }
}
