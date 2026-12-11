import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { CaddyService } from '../services/caddyService';
import { DiscoveryService } from '../services/discoveryService';

describe('discoveryService', () => {
  it('auto-discovers unmanaged containers, ignores system/managed ones, and respects labels & global auto-expose', async () => {
    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'test-master');
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org', auto_expose_discovered: false });

    const docker = new MockDockerDriver([
      { name: 'mini-render', image: 'mini-render:latest', ports: [3000], labels: { 'mini-render.system': 'true' } },
      { name: 'mr-linekakeibo', image: 'mini-render/linekakeibo:1', ports: [3000], labels: { 'mini-render.app-id': 'app-1' } },
      { name: 'my-podtube', image: 'podtube:latest', ports: [5432, 8080], labels: { 'mini-render.enable': 'true' } },
      { name: 'Re-hatena-bookmark', image: 'hatena:latest', ports: [5000], labels: {} },
    ]);

    let caddySynced = 0;
    const caddy = new CaddyService(db, settings, docker, 'http://caddy:2019', async () => {
      caddySynced++;
      return { ok: true, status: 200, text: async () => '' };
    });

    const discovery = new DiscoveryService(db, docker, settings, caddy, 'mini-render-net');
    const items = await discovery.scanAndReconcile();

    expect(items.map((i) => i.containerName)).toEqual(['Re-hatena-bookmark', 'my-podtube']);

    const podtube = items.find((i) => i.containerName === 'my-podtube')!;
    expect(podtube.exposed).toBe(true);
    expect(podtube.targetPort).toBe(8080); // skipped 5432 DB port

    const hatena = items.find((i) => i.containerName === 'Re-hatena-bookmark')!;
    expect(hatena.exposed).toBe(false);
    expect(caddySynced).toBeGreaterThan(0);

    // Toggle exposure manually and verify network attachment + Caddy sync
    const updated = await discovery.setContainerExposure(hatena.containerId, {
      exposed: true,
      subdomain: 'hatena',
      targetPort: 5000,
    });
    expect(updated.exposed).toBe(true);
    expect(updated.subdomain).toBe('hatena');
    const inspected = await docker.inspectContainer(hatena.containerId);
    expect(inspected?.networks).toContain('mini-render-net');

    // Adopted container with mini-render.enable=true must stay unexposed across scans
    db.prepare('UPDATE discovered_containers SET managed_by_app_id = ?, exposed = 0 WHERE container_id = ?').run(
      'adopted-app-id',
      podtube.containerId,
    );
    const afterAdopt = await discovery.scanAndReconcile();
    const adoptedPodtube = afterAdopt.find((i) => i.containerId === podtube.containerId)!;
    expect(adoptedPodtube.managedByAppId).toBe('adopted-app-id');
    expect(adoptedPodtube.exposed).toBe(false);

    db.close();
  });
});
