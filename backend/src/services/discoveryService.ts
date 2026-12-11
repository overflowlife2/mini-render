import type { SqliteDb } from '../db/sqlite';
import type { IDockerDriver } from './dockerService';
import type { SettingsService } from './settingsService';
import type { CaddyService } from './caddyService';
import { toSubdomainSlug } from '../utils/slug';
import { logger } from '../utils/logger';

const SYSTEM_CONTAINER_NAMES = new Set([
  'mini-render',
  'mini-render-caddy',
  'mini-render-postgres',
  'mini-render-redis',
]);

// Ports typically belonging to internal DB/cache services, skipped when auto-picking HTTP port
const NON_HTTP_PORTS = new Set([5432, 3306, 6379, 27017, 11211]);

export interface DiscoveredContainer {
  containerId: string;
  containerName: string;
  image: string;
  state: string;
  detectedPorts: number[];
  targetPort: number;
  exposed: boolean;
  subdomain: string;
  customDomains: string[];
  labels: Record<string, string>;
  managedByAppId: string;
  lastSeenAt: string;
}

export class DiscoveryService {
  private eventUnsubscribe: (() => void) | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: SqliteDb,
    private readonly dockerService: IDockerDriver,
    private readonly settingsService: SettingsService,
    private readonly caddyService: CaddyService,
    private readonly dockerNetwork: string,
  ) {}

  async scanAndReconcile(): Promise<DiscoveredContainer[]> {
    const containers = await this.dockerService.listContainers(true);
    const settings = this.settingsService.getAll();
    const now = new Date().toISOString();
    let caddyDirty = false;

    const seenIds = new Set<string>();

    for (const c of containers) {
      if (SYSTEM_CONTAINER_NAMES.has(c.name) || c.labels['mini-render.system'] === 'true') {
        continue;
      }

      const managedAppId = c.labels['mini-render.app-id'] || '';
      if (managedAppId) {
        // Managed by Mini-Render directly; skip showing as unmanaged discovery
        continue;
      }

      seenIds.add(c.id);

      // Inspect full detail when ports array is empty (stopped or expose-only containers)
      let ports = c.ports;
      if (ports.length === 0) {
        const detail = await this.dockerService.inspectContainer(c.id);
        if (detail && detail.ports.length > 0) {
          ports = detail.ports;
        }
      }

      const existing = this.db
        .prepare('SELECT * FROM discovered_containers WHERE container_id = ?')
        .get(c.id) as
        | {
            container_id: string;
            target_port: number;
            exposed: number;
            subdomain: string;
            custom_domains: string;
            managed_by_app_id: string;
          }
        | undefined;

      // Also check if an existing record with same container_name exists (container recreated)
      const byNameExisting = !existing
        ? (this.db
            .prepare("SELECT * FROM discovered_containers WHERE container_name = ? AND managed_by_app_id = ''")
            .get(c.name) as
            | {
                container_id: string;
                target_port: number;
                exposed: number;
                subdomain: string;
                custom_domains: string;
                managed_by_app_id: string;
              }
            | undefined)
        : undefined;

      const prev = existing || byNameExisting;
      if (byNameExisting && byNameExisting.container_id !== c.id) {
        this.db.prepare('DELETE FROM discovered_containers WHERE container_id = ?').run(byNameExisting.container_id);
      }

      const labelEnable = c.labels['mini-render.enable'];
      const labelPort = Number(c.labels['mini-render.port'] || 0);
      const labelSubdomain = c.labels['mini-render.subdomain'] || '';
      const labelDomain = c.labels['mini-render.domain'] || '';

      const pickedPort =
        labelPort > 0
          ? labelPort
          : prev && prev.target_port > 0
            ? prev.target_port
            : this.pickDefaultPort(ports);

      const defaultSubdomain = labelSubdomain
        ? toSubdomainSlug(labelSubdomain)
        : prev?.subdomain || toSubdomainSlug(c.name);

      let customDomains: string[] = [];
      if (labelDomain) {
        customDomains = labelDomain
          .split(',')
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean);
      } else if (prev?.custom_domains) {
        try {
          customDomains = JSON.parse(prev.custom_domains) as string[];
        } catch {
          customDomains = [];
        }
      }

      const isAdopted = Boolean(existing?.managed_by_app_id);
      let exposed = prev ? prev.exposed === 1 : false;
      if (isAdopted) {
        exposed = false;
      } else if (labelEnable === 'true') {
        exposed = true;
      } else if (labelEnable === 'false') {
        exposed = false;
      } else if (!prev && settings.auto_expose_discovered && pickedPort > 0) {
        exposed = true;
      }

      if (exposed && c.state === 'running' && !c.networks.includes(this.dockerNetwork)) {
        try {
          await this.dockerService.connectToNetwork(c.id, this.dockerNetwork);
          caddyDirty = true;
        } catch (err) {
          logger.warn('Failed to attach discovered container to network', {
            container: c.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (!prev && exposed) {
        caddyDirty = true;
      }

      this.db
        .prepare(
          `INSERT INTO discovered_containers (
             container_id, container_name, image, state, detected_ports,
             target_port, exposed, subdomain, custom_domains, labels,
             managed_by_app_id, last_seen_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
           ON CONFLICT(container_id) DO UPDATE SET
             container_name = excluded.container_name,
             image = excluded.image,
             state = excluded.state,
             detected_ports = excluded.detected_ports,
             target_port = excluded.target_port,
             exposed = excluded.exposed,
             subdomain = excluded.subdomain,
             custom_domains = excluded.custom_domains,
             labels = excluded.labels,
             last_seen_at = excluded.last_seen_at`,
        )
        .run(
          c.id,
          c.name,
          c.image,
          c.state,
          JSON.stringify(ports),
          pickedPort,
          exposed ? 1 : 0,
          defaultSubdomain,
          JSON.stringify(customDomains),
          JSON.stringify(c.labels),
          now,
        );
    }

    // Remove containers that no longer exist in Docker
    const storedRows = this.db
      .prepare('SELECT container_id, exposed FROM discovered_containers')
      .all() as Array<{ container_id: string; exposed: number }>;
    for (const row of storedRows) {
      if (!seenIds.has(row.container_id)) {
        this.db.prepare('DELETE FROM discovered_containers WHERE container_id = ?').run(row.container_id);
        if (row.exposed === 1) caddyDirty = true;
      }
    }

    if (caddyDirty) {
      await this.caddyService.sync();
    }

    return this.listDiscovered();
  }

  listDiscovered(): DiscoveredContainer[] {
    const rows = this.db
      .prepare('SELECT * FROM discovered_containers ORDER BY container_name ASC')
      .all() as Array<{
      container_id: string;
      container_name: string;
      image: string;
      state: string;
      detected_ports: string;
      target_port: number;
      exposed: number;
      subdomain: string;
      custom_domains: string;
      labels: string;
      managed_by_app_id: string;
      last_seen_at: string;
    }>;

    return rows.map((r) => ({
      containerId: r.container_id,
      containerName: r.container_name,
      image: r.image,
      state: r.state,
      detectedPorts: safeParseJson<number[]>(r.detected_ports, []),
      targetPort: r.target_port,
      exposed: r.exposed === 1,
      subdomain: r.subdomain,
      customDomains: safeParseJson<string[]>(r.custom_domains, []),
      labels: safeParseJson<Record<string, string>>(r.labels, {}),
      managedByAppId: r.managed_by_app_id,
      lastSeenAt: r.last_seen_at,
    }));
  }

  async setContainerExposure(
    containerId: string,
    patch: {
      exposed?: boolean;
      subdomain?: string;
      targetPort?: number;
      customDomains?: string[];
    },
  ): Promise<DiscoveredContainer> {
    const existing = this.db
      .prepare('SELECT * FROM discovered_containers WHERE container_id = ?')
      .get(containerId) as
      | {
          container_id: string;
          container_name: string;
          target_port: number;
          exposed: number;
          subdomain: string;
          custom_domains: string;
        }
      | undefined;

    if (!existing) {
      throw new Error(`Discovered container not found: ${containerId}`);
    }

    const exposed = patch.exposed !== undefined ? patch.exposed : existing.exposed === 1;
    const subdomain =
      patch.subdomain !== undefined ? toSubdomainSlug(patch.subdomain) : existing.subdomain;
    const targetPort =
      patch.targetPort !== undefined ? Number(patch.targetPort) : existing.target_port;
    const customDomains =
      patch.customDomains !== undefined
        ? patch.customDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)
        : safeParseJson<string[]>(existing.custom_domains, []);

    if (exposed && targetPort <= 0) {
      throw new Error('A valid targetPort (> 0) is required to expose a container');
    }

    if (exposed) {
      await this.dockerService.connectToNetwork(containerId, this.dockerNetwork);
    }

    this.db
      .prepare(
        `UPDATE discovered_containers
         SET exposed = ?, subdomain = ?, target_port = ?, custom_domains = ?
         WHERE container_id = ?`,
      )
      .run(exposed ? 1 : 0, subdomain, targetPort, JSON.stringify(customDomains), containerId);

    await this.caddyService.sync();

    const updated = this.listDiscovered().find((d) => d.containerId === containerId);
    if (!updated) throw new Error('Container vanished after update');
    return updated;
  }

  async startWatcher(): Promise<void> {
    this.stopWatcher();
    await this.scanAndReconcile();

    try {
      this.eventUnsubscribe = await this.dockerService.subscribeEvents(() => {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          void this.scanAndReconcile();
        }, 500);
      });
    } catch (err) {
      logger.debug('Docker event subscription unavailable; relying on periodic scan', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    this.periodicTimer = setInterval(() => {
      void this.scanAndReconcile();
    }, 30_000);
  }

  stopWatcher(): void {
    if (this.eventUnsubscribe) {
      this.eventUnsubscribe();
      this.eventUnsubscribe = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private pickDefaultPort(ports: number[]): number {
    const httpLike = ports.filter((p) => !NON_HTTP_PORTS.has(p));
    if (httpLike.length > 0) return httpLike[0];
    return ports[0] || 0;
  }
}

function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
