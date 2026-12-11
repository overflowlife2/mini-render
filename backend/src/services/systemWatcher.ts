import type { DockerLifecycleEvent, IDockerDriver } from './dockerService';
import { logger } from '../utils/logger';

export interface SystemContainerWatcherOptions {
  dockerService: IDockerDriver;
  onCaddyRestart?: () => Promise<unknown>;
  onRedisRestart?: () => Promise<unknown>;
}

interface CoalescedRunner {
  inFlight: boolean;
  pending: boolean;
}

/**
 * Watches Docker lifecycle events for core infrastructure containers
 * (`mini-render-caddy`, `mini-render-redis`) so standalone container restarts
 * automatically trigger route resyncs and Redis ACL reconciliation.
 */
export class SystemContainerWatcher {
  private unsubscribe: (() => void) | null = null;
  private stopped = true;
  private readonly caddyState: CoalescedRunner = { inFlight: false, pending: false };
  private readonly redisState: CoalescedRunner = { inFlight: false, pending: false };

  constructor(private readonly opts: SystemContainerWatcherOptions) {}

  async start(): Promise<void> {
    this.stop();
    this.stopped = false;
    try {
      this.unsubscribe = await this.opts.dockerService.subscribeEvents((ev) => {
        this.handleEvent(ev);
      });
    } catch (err) {
      logger.debug('Docker system event subscription unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  stop(): void {
    this.stopped = true;
    this.caddyState.pending = false;
    this.redisState.pending = false;
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  private handleEvent(ev: DockerLifecycleEvent): void {
    if (this.stopped || ev.action !== 'start') return;

    const attrs = ev.attributes || {};
    const name = (ev.containerName || attrs.name || '').replace(/^\/+/, '');
    const role = attrs['mini-render.role'] || '';
    const composeService = attrs['com.docker.compose.service'] || '';

    const isCaddy =
      name === 'mini-render-caddy' || role === 'caddy' || composeService === 'caddy';
    const isRedis =
      name === 'mini-render-redis' || role === 'redis' || composeService === 'redis';

    if (isCaddy && this.opts.onCaddyRestart) {
      void this.runCoalesced('caddy', this.caddyState, this.opts.onCaddyRestart);
    }
    if (isRedis && this.opts.onRedisRestart) {
      void this.runCoalesced('redis', this.redisState, this.opts.onRedisRestart);
    }
  }

  private async runCoalesced(
    label: string,
    state: CoalescedRunner,
    handler: () => Promise<unknown>,
  ): Promise<void> {
    if (state.inFlight) {
      state.pending = true;
      return;
    }

    state.inFlight = true;
    try {
      do {
        state.pending = false;
        if (this.stopped) break;
        try {
          await handler();
        } catch (err) {
          logger.warn(`SystemContainerWatcher ${label} handler failed`, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } while (state.pending && !this.stopped);
    } finally {
      state.inFlight = false;
    }
  }
}
