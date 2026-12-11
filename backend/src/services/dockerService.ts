import Docker from 'dockerode';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { logger } from '../utils/logger';

export interface DockerContainerSummary {
  id: string;
  name: string;
  image: string;
  state: string; // 'running' | 'exited' | 'created' | ...
  statusText: string;
  ports: number[];
  labels: Record<string, string>;
  networks: string[];
  createdAt: string;
}

export interface DockerContainerDetail extends DockerContainerSummary {
  envKeys: string[];
}

export interface ContainerResourceStats {
  cpuPercent: number;
  memoryUsageMb: number;
  memoryLimitMb: number;
  memoryPercent: number;
}

export interface CreateContainerOptions {
  name: string;
  image: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  network: string;
  exposedPort?: number;
  memoryLimitMb?: number;
  cpuLimit?: number;
  restartPolicy?: 'no' | 'unless-stopped' | 'always' | 'on-failure';
}

export interface OneShotContainerOptions {
  name: string;
  image: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  network: string;
  memoryLimitMb?: number;
  cpuLimit?: number;
  timeoutMs?: number;
}

export interface DockerImageSummary {
  id: string;
  tags: string[];
  sizeBytes: number;
  createdAt: string;
}

export interface DockerLifecycleEvent {
  action: string;
  containerId: string;
  containerName?: string;
  attributes?: Record<string, string>;
}

export interface IDockerDriver {
  readonly isMock: boolean;
  ping(): Promise<boolean>;
  ensureNetwork(name: string): Promise<void>;
  listContainers(all?: boolean): Promise<DockerContainerSummary[]>;
  inspectContainer(idOrName: string): Promise<DockerContainerDetail | null>;
  getContainerStats(idOrName: string): Promise<ContainerResourceStats | null>;
  connectToNetwork(containerId: string, networkName: string): Promise<void>;
  createAndStartContainer(opts: CreateContainerOptions): Promise<string>;
  stopAndRemoveContainer(idOrName: string): Promise<void>;
  restartContainer(idOrName: string): Promise<void>;
  pullImage(image: string, onLog?: (line: string) => void): Promise<void>;
  runOneShotContainer(opts: OneShotContainerOptions): Promise<{ exitCode: number; logs: string }>;
  getContainerLogs(idOrName: string, tail?: number): Promise<string>;
  streamContainerLogs(
    idOrName: string,
    onLine: (line: string) => void,
    tail?: number,
  ): Promise<() => void>;
  listImages(repoPrefix?: string): Promise<DockerImageSummary[]>;
  removeImage(imageTag: string): Promise<void>;
  subscribeEvents(onEvent: (ev: DockerLifecycleEvent) => void): Promise<() => void>;
}

/**
 * Strips Docker multiplexed 8-byte frame headers ([type,0,0,0,sizeBE])
 * when TTY is false on a container. Falls back cleanly if input is plain text.
 */
export function demuxDockerStream(buf: Buffer): string {
  if (buf.length === 0) return '';
  let offset = 0;
  const chunks: string[] = [];

  while (offset + 8 <= buf.length) {
    const streamType = buf[offset];
    const zero1 = buf[offset + 1];
    const zero2 = buf[offset + 2];
    const zero3 = buf[offset + 3];
    if ((streamType === 1 || streamType === 2 || streamType === 0) && zero1 === 0 && zero2 === 0 && zero3 === 0) {
      const size = buf.readUInt32BE(offset + 4);
      if (offset + 8 + size <= buf.length) {
        chunks.push(buf.subarray(offset + 8, offset + 8 + size).toString('utf8'));
        offset += 8 + size;
        continue;
      }
    }
    // Not valid multiplexed framing; treat remaining bytes as plain UTF-8 text
    chunks.push(buf.subarray(offset).toString('utf8'));
    offset = buf.length;
  }

  if (offset < buf.length) {
    chunks.push(buf.subarray(offset).toString('utf8'));
  }

  return chunks.join('');
}

function normalizeContainerName(names: string[] | undefined, fallbackId: string): string {
  if (!names || names.length === 0) return fallbackId.slice(0, 12);
  return names[0].replace(/^\/+/, '');
}

function extractPortsFromContainerInfo(c: Docker.ContainerInfo): number[] {
  const set = new Set<number>();
  if (Array.isArray(c.Ports)) {
    for (const p of c.Ports) {
      if (typeof p.PrivatePort === 'number' && p.PrivatePort > 0) {
        set.add(p.PrivatePort);
      }
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

export class RealDockerDriver implements IDockerDriver {
  readonly isMock = false;
  private readonly docker: Docker;

  constructor(socketPath: string) {
    this.docker = new Docker({ socketPath });
  }

  async ping(): Promise<boolean> {
    try {
      await this.docker.ping();
      return true;
    } catch {
      return false;
    }
  }

  async ensureNetwork(name: string): Promise<void> {
    const networks = await this.docker.listNetworks({ filters: { name: [name] } });
    const exists = networks.some((n) => n.Name === name);
    if (!exists) {
      await this.docker.createNetwork({ Name: name, Driver: 'bridge' });
    }
  }

  async listContainers(all = true): Promise<DockerContainerSummary[]> {
    const list = await this.docker.listContainers({ all });
    return list.map((c) => ({
      id: c.Id,
      name: normalizeContainerName(c.Names, c.Id),
      image: c.Image,
      state: (c.State || 'unknown').toLowerCase(),
      statusText: c.Status || '',
      ports: extractPortsFromContainerInfo(c),
      labels: c.Labels || {},
      networks: Object.keys(c.NetworkSettings?.Networks || {}),
      createdAt: new Date((c.Created || 0) * 1000).toISOString(),
    }));
  }

  async inspectContainer(idOrName: string): Promise<DockerContainerDetail | null> {
    try {
      const info = await this.docker.getContainer(idOrName).inspect();
      const ports = new Set<number>();
      for (const key of Object.keys(info.Config?.ExposedPorts || {})) {
        const portNum = Number(key.split('/')[0]);
        if (Number.isInteger(portNum) && portNum > 0) ports.add(portNum);
      }
      for (const key of Object.keys(info.NetworkSettings?.Ports || {})) {
        const portNum = Number(key.split('/')[0]);
        if (Number.isInteger(portNum) && portNum > 0) ports.add(portNum);
      }
      const envKeys = (info.Config?.Env || []).map((e) => e.split('=')[0]).filter(Boolean);
      return {
        id: info.Id,
        name: (info.Name || info.Id).replace(/^\/+/, ''),
        image: info.Config?.Image || '',
        state: (info.State?.Status || 'unknown').toLowerCase(),
        statusText: info.State?.Running ? 'Up' : info.State?.Status || '',
        ports: Array.from(ports).sort((a, b) => a - b),
        labels: info.Config?.Labels || {},
        networks: Object.keys(info.NetworkSettings?.Networks || {}),
        createdAt: info.Created || new Date().toISOString(),
        envKeys,
      };
    } catch {
      return null;
    }
  }

  async getContainerStats(idOrName: string): Promise<ContainerResourceStats | null> {
    try {
      const stats = (await this.docker.getContainer(idOrName).stats({ stream: false })) as unknown as {
        cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
        precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
        memory_stats?: { usage?: number; limit?: number; stats?: { cache?: number } };
      };

      const cpuDelta =
        (stats.cpu_stats?.cpu_usage?.total_usage || 0) -
        (stats.precpu_stats?.cpu_usage?.total_usage || 0);
      const sysDelta =
        (stats.cpu_stats?.system_cpu_usage || 0) -
        (stats.precpu_stats?.system_cpu_usage || 0);
      const cpus = stats.cpu_stats?.online_cpus || 1;
      const cpuPercent = sysDelta > 0 && cpuDelta >= 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;

      const cacheBytes = stats.memory_stats?.stats?.cache || 0;
      const memUsageBytes = Math.max(0, (stats.memory_stats?.usage || 0) - cacheBytes);
      const memLimitBytes = stats.memory_stats?.limit || 1;
      const memoryUsageMb = Math.round((memUsageBytes / (1024 * 1024)) * 10) / 10;
      const memoryLimitMb = Math.round((memLimitBytes / (1024 * 1024)) * 10) / 10;
      const memoryPercent = Math.round((memUsageBytes / memLimitBytes) * 1000) / 10;

      return {
        cpuPercent: Math.round(cpuPercent * 10) / 10,
        memoryUsageMb,
        memoryLimitMb,
        memoryPercent,
      };
    } catch {
      return null;
    }
  }

  async connectToNetwork(containerId: string, networkName: string): Promise<void> {
    await this.ensureNetwork(networkName);
    const info = await this.inspectContainer(containerId);
    if (info && info.networks.includes(networkName)) {
      return;
    }
    const network = this.docker.getNetwork(networkName);
    await network.connect({ Container: containerId });
  }

  async createAndStartContainer(opts: CreateContainerOptions): Promise<string> {
    await this.ensureNetwork(opts.network);

    // Clean up any stale container with the exact same name
    const existing = await this.inspectContainer(opts.name);
    if (existing) {
      await this.stopAndRemoveContainer(existing.id);
    }

    const envArray = Object.entries(opts.env).map(([k, v]) => `${k}=${v}`);
    const exposedPorts: Record<string, Record<string, never>> = {};
    if (opts.exposedPort && opts.exposedPort > 0) {
      exposedPorts[`${opts.exposedPort}/tcp`] = {};
    }

    const hostConfig: Docker.HostConfig = {
      NetworkMode: opts.network,
      RestartPolicy: { Name: opts.restartPolicy || 'unless-stopped' },
    };

    if (opts.memoryLimitMb && opts.memoryLimitMb > 0) {
      hostConfig.Memory = opts.memoryLimitMb * 1024 * 1024;
    }
    if (opts.cpuLimit && opts.cpuLimit > 0) {
      hostConfig.NanoCpus = Math.round(opts.cpuLimit * 1_000_000_000);
    }

    const container = await this.docker.createContainer({
      name: opts.name,
      Image: opts.image,
      Env: envArray,
      Labels: opts.labels,
      ExposedPorts: exposedPorts,
      HostConfig: hostConfig,
    });

    await container.start();
    return container.id;
  }

  async stopAndRemoveContainer(idOrName: string): Promise<void> {
    try {
      const container = this.docker.getContainer(idOrName);
      try {
        await container.stop({ t: 10 });
      } catch {
        // Ignore if already stopped
      }
      await container.remove({ force: true });
    } catch {
      // Ignore if container no longer exists
    }
  }

  async restartContainer(idOrName: string): Promise<void> {
    const container = this.docker.getContainer(idOrName);
    await container.restart({ t: 10 });
  }

  async pullImage(image: string, onLog?: (line: string) => void): Promise<void> {
    const stream = await this.docker.pull(image);
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(
        stream,
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        },
        (event: { status?: string; id?: string; progress?: string }) => {
          if (onLog && event.status) {
            const parts = [event.status, event.id, event.progress].filter(Boolean).join(' ');
            onLog(parts);
          }
        },
      );
    });
  }

  async runOneShotContainer(opts: OneShotContainerOptions): Promise<{ exitCode: number; logs: string }> {
    await this.ensureNetwork(opts.network);
    const existing = await this.inspectContainer(opts.name);
    if (existing) {
      await this.stopAndRemoveContainer(existing.id);
    }

    const envArray = Object.entries(opts.env).map(([k, v]) => `${k}=${v}`);
    const hostConfig: Docker.HostConfig = {
      NetworkMode: opts.network,
      RestartPolicy: { Name: 'no' },
    };
    if (opts.memoryLimitMb && opts.memoryLimitMb > 0) {
      hostConfig.Memory = opts.memoryLimitMb * 1024 * 1024;
    }
    if (opts.cpuLimit && opts.cpuLimit > 0) {
      hostConfig.NanoCpus = Math.round(opts.cpuLimit * 1_000_000_000);
    }

    const container = await this.docker.createContainer({
      name: opts.name,
      Image: opts.image,
      Env: envArray,
      Labels: opts.labels,
      HostConfig: hostConfig,
    });

    try {
      await container.start();
      const waitPromise = container.wait() as Promise<{ StatusCode: number }>;
      const timeoutMs = opts.timeoutMs || 15 * 60 * 1000;
      const result = await Promise.race([
        waitPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Cron container timed out after ${timeoutMs}ms`)), timeoutMs),
        ),
      ]);
      const logs = await this.getContainerLogs(container.id, 500);
      return { exitCode: result.StatusCode, logs };
    } finally {
      await this.stopAndRemoveContainer(container.id);
    }
  }

  async getContainerLogs(idOrName: string, tail = 200): Promise<string> {
    try {
      const container = this.docker.getContainer(idOrName);
      const info = await container.inspect();
      const raw = (await container.logs({
        stdout: true,
        stderr: true,
        tail,
        timestamps: true,
      })) as unknown as Buffer;

      if (info.Config?.Tty) {
        return raw.toString('utf8');
      }
      return demuxDockerStream(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
    } catch {
      return '';
    }
  }

  async streamContainerLogs(
    idOrName: string,
    onLine: (line: string) => void,
    tail = 100,
  ): Promise<() => void> {
    const container = this.docker.getContainer(idOrName);
    const info = await container.inspect();
    const isTty = Boolean(info.Config?.Tty);

    const stream = (await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail,
      timestamps: true,
    })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };

    let closed = false;
    stream.on('data', (chunk: Buffer | string) => {
      if (closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const text = isTty ? buf.toString('utf8') : demuxDockerStream(buf);
      for (const line of text.split(/\r?\n/)) {
        if (line.length > 0) onLine(line);
      }
    });

    stream.on('error', (err: Error) => {
      if (!closed) {
        logger.debug('Docker log stream error', { error: err.message });
      }
    });

    return () => {
      closed = true;
      stream.destroy?.();
    };
  }

  async listImages(repoPrefix?: string): Promise<DockerImageSummary[]> {
    const images = await this.docker.listImages();
    return images
      .filter((img) => {
        if (!repoPrefix) return true;
        return (img.RepoTags || []).some((t) => t.startsWith(repoPrefix));
      })
      .map((img) => ({
        id: img.Id,
        tags: img.RepoTags || [],
        sizeBytes: img.Size || 0,
        createdAt: new Date((img.Created || 0) * 1000).toISOString(),
      }));
  }

  async removeImage(imageTag: string): Promise<void> {
    try {
      await this.docker.getImage(imageTag).remove({ force: false });
    } catch {
      // Ignore if image is still referenced or already removed
    }
  }

  async subscribeEvents(onEvent: (ev: DockerLifecycleEvent) => void): Promise<() => void> {
    const stream = (await this.docker.getEvents({
      filters: {
        type: ['container'],
        event: ['start', 'stop', 'die', 'destroy', 'rename'],
      },
    })) as unknown as NodeJS.ReadableStream & { destroy?: () => void };

    let buffer = '';
    stream.on('data', (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as {
            Action?: string;
            id?: string;
            Actor?: { ID?: string; Attributes?: Record<string, string> };
          };
          const containerId = parsed.Actor?.ID || parsed.id || '';
          if (containerId && parsed.Action) {
            onEvent({
              action: parsed.Action,
              containerId,
              containerName: parsed.Actor?.Attributes?.name,
              attributes: parsed.Actor?.Attributes,
            });
          }
        } catch {
          // Ignore malformed event line
        }
      }
    });

    stream.on('error', (err: Error) => {
      logger.warn('Docker events stream error', { error: err.message });
    });

    return () => {
      stream.destroy?.();
    };
  }
}

interface MockContainerRecord {
  id: string;
  name: string;
  image: string;
  state: string;
  statusText: string;
  ports: number[];
  labels: Record<string, string>;
  networks: string[];
  envKeys: string[];
  logs: string[];
  createdAt: string;
}

export class MockDockerDriver implements IDockerDriver {
  readonly isMock = true;
  private readonly emitter = new EventEmitter();
  private readonly networks = new Set<string>(['bridge', 'mini-render-net']);
  private readonly containers = new Map<string, MockContainerRecord>();
  private readonly images = new Map<string, DockerImageSummary>();

  constructor(initialContainers: Array<Partial<MockContainerRecord> & { name: string; image: string }> = []) {
    for (const c of initialContainers) {
      const id = c.id || crypto.randomBytes(16).toString('hex');
      this.containers.set(id, {
        id,
        name: c.name,
        image: c.image,
        state: c.state || 'running',
        statusText: c.statusText || 'Up 2 hours',
        ports: c.ports || [3000],
        labels: c.labels || {},
        networks: c.networks || ['bridge'],
        envKeys: c.envKeys || [],
        logs: c.logs || [`[${new Date().toISOString()}] Container ${c.name} started on port ${(c.ports || [3000])[0]}`],
        createdAt: c.createdAt || new Date().toISOString(),
      });
    }
  }

  seedContainer(c: Partial<MockContainerRecord> & { name: string; image: string }): string {
    const id = c.id || crypto.randomBytes(16).toString('hex');
    const rec: MockContainerRecord = {
      id,
      name: c.name,
      image: c.image,
      state: c.state || 'running',
      statusText: c.statusText || 'Up just now',
      ports: c.ports || [3000],
      labels: c.labels || {},
      networks: c.networks || ['bridge'],
      envKeys: c.envKeys || [],
      logs: c.logs || [`[${new Date().toISOString()}] ${c.name} listening`],
      createdAt: c.createdAt || new Date().toISOString(),
    };
    this.containers.set(id, rec);
    this.emitter.emit('event', {
      action: 'start',
      containerId: id,
      containerName: rec.name,
      attributes: { name: rec.name, ...rec.labels },
    });
    return id;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async ensureNetwork(name: string): Promise<void> {
    this.networks.add(name);
  }

  async listContainers(all = true): Promise<DockerContainerSummary[]> {
    const out: DockerContainerSummary[] = [];
    for (const c of this.containers.values()) {
      if (!all && c.state !== 'running') continue;
      out.push({
        id: c.id,
        name: c.name,
        image: c.image,
        state: c.state,
        statusText: c.statusText,
        ports: [...c.ports],
        labels: { ...c.labels },
        networks: [...c.networks],
        createdAt: c.createdAt,
      });
    }
    return out;
  }

  async inspectContainer(idOrName: string): Promise<DockerContainerDetail | null> {
    const found = this.find(idOrName);
    if (!found) return null;
    return {
      id: found.id,
      name: found.name,
      image: found.image,
      state: found.state,
      statusText: found.statusText,
      ports: [...found.ports],
      labels: { ...found.labels },
      networks: [...found.networks],
      createdAt: found.createdAt,
      envKeys: [...found.envKeys],
    };
  }

  async getContainerStats(idOrName: string): Promise<ContainerResourceStats | null> {
    const found = this.find(idOrName);
    if (!found || found.state !== 'running') return null;
    return {
      cpuPercent: 2.4,
      memoryUsageMb: 84.5,
      memoryLimitMb: 512,
      memoryPercent: 16.5,
    };
  }

  async connectToNetwork(containerId: string, networkName: string): Promise<void> {
    this.networks.add(networkName);
    const found = this.find(containerId);
    if (found && !found.networks.includes(networkName)) {
      found.networks.push(networkName);
    }
  }

  async createAndStartContainer(opts: CreateContainerOptions): Promise<string> {
    this.networks.add(opts.network);
    const existing = this.find(opts.name);
    if (existing) {
      this.containers.delete(existing.id);
    }
    const id = crypto.randomBytes(16).toString('hex');
    const rec: MockContainerRecord = {
      id,
      name: opts.name,
      image: opts.image,
      state: 'running',
      statusText: 'Up less than a minute',
      ports: opts.exposedPort ? [opts.exposedPort] : [],
      labels: { ...opts.labels },
      networks: [opts.network],
      envKeys: Object.keys(opts.env),
      logs: [
        `[${new Date().toISOString()}] Starting ${opts.name} (${opts.image})`,
        `[${new Date().toISOString()}] Server ready${opts.exposedPort ? ` on :${opts.exposedPort}` : ''}`,
      ],
      createdAt: new Date().toISOString(),
    };
    this.containers.set(id, rec);
    this.images.set(opts.image, {
      id: `sha256:${crypto.randomBytes(12).toString('hex')}`,
      tags: [opts.image],
      sizeBytes: 120 * 1024 * 1024,
      createdAt: new Date().toISOString(),
    });
    this.emitter.emit('event', {
      action: 'start',
      containerId: id,
      containerName: opts.name,
      attributes: { name: opts.name, ...opts.labels },
    });
    return id;
  }

  async stopAndRemoveContainer(idOrName: string): Promise<void> {
    const found = this.find(idOrName);
    if (!found) return;
    this.containers.delete(found.id);
    this.emitter.emit('event', {
      action: 'destroy',
      containerId: found.id,
      containerName: found.name,
      attributes: { name: found.name, ...found.labels },
    });
  }

  async restartContainer(idOrName: string): Promise<void> {
    const found = this.find(idOrName);
    if (!found) throw new Error(`Container not found: ${idOrName}`);
    found.state = 'running';
    found.statusText = 'Up 1 second';
    found.logs.push(`[${new Date().toISOString()}] Container restarted`);
    this.emitter.emit('event', {
      action: 'start',
      containerId: found.id,
      containerName: found.name,
      attributes: { name: found.name, ...found.labels },
    });
  }

  async pullImage(image: string, onLog?: (line: string) => void): Promise<void> {
    onLog?.(`Pulling ${image} (mock)...`);
    this.images.set(image, {
      id: `sha256:${crypto.randomBytes(12).toString('hex')}`,
      tags: [image],
      sizeBytes: 95 * 1024 * 1024,
      createdAt: new Date().toISOString(),
    });
    onLog?.(`Pulled ${image}`);
  }

  async runOneShotContainer(opts: OneShotContainerOptions): Promise<{ exitCode: number; logs: string }> {
    const ts = new Date().toISOString();
    const logs = `[${ts}] Running cron job ${opts.name} (${opts.image})\n[${ts}] Job finished cleanly with exit code 0\n`;
    return { exitCode: 0, logs };
  }

  async getContainerLogs(idOrName: string, tail = 200): Promise<string> {
    const found = this.find(idOrName);
    if (!found) return '';
    return found.logs.slice(-tail).join('\n');
  }

  async streamContainerLogs(
    idOrName: string,
    onLine: (line: string) => void,
    tail = 100,
  ): Promise<() => void> {
    const found = this.find(idOrName);
    if (found) {
      for (const line of found.logs.slice(-tail)) {
        onLine(line);
      }
    }
    const timer = setInterval(() => {
      if (found && found.state === 'running') {
        const line = `[${new Date().toISOString()}] heartbeat from ${found.name} (ok)`;
        found.logs.push(line);
        onLine(line);
      }
    }, 5000);
    return () => clearInterval(timer);
  }

  async listImages(repoPrefix?: string): Promise<DockerImageSummary[]> {
    const list = Array.from(this.images.values());
    if (!repoPrefix) return list;
    return list.filter((img) => img.tags.some((t) => t.startsWith(repoPrefix)));
  }

  async removeImage(imageTag: string): Promise<void> {
    this.images.delete(imageTag);
  }

  async subscribeEvents(onEvent: (ev: DockerLifecycleEvent) => void): Promise<() => void> {
    this.emitter.on('event', onEvent);
    return () => {
      this.emitter.off('event', onEvent);
    };
  }

  private find(idOrName: string): MockContainerRecord | undefined {
    const direct = this.containers.get(idOrName);
    if (direct) return direct;
    for (const c of this.containers.values()) {
      if (c.name === idOrName || c.id.startsWith(idOrName)) return c;
    }
    return undefined;
  }
}
