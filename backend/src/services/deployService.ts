import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { SqliteDb } from '../db/sqlite';
import type { AppRecord, AppService } from './appService';
import type { IDockerDriver } from './dockerService';
import type { CaddyService } from './caddyService';
import type { SettingsService } from './settingsService';
import { detectAndGenerateDockerfile } from './dockerfileGen';
import { maskSecrets, normalizeRepoUrl } from '../utils/gitUrl';
import { verifyGithubSignature } from '../utils/crypto';
import { toContainerName } from '../utils/slug';
import { logger } from '../utils/logger';

export type DeployTrigger = 'manual' | 'webhook' | 'poll' | 'rollback' | 'env_restart';
export type DeployStatus = 'queued' | 'building' | 'deploying' | 'succeeded' | 'failed';

export interface DeploymentRecord {
  id: string;
  appId: string;
  trigger: DeployTrigger;
  status: DeployStatus;
  commitSha: string;
  commitMessage: string;
  imageTag: string;
  logs: string;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface TriggerDeployOptions {
  trigger: DeployTrigger;
  commitSha?: string;
  commitMessage?: string;
  rollbackImageTag?: string;
  skipBuild?: boolean;
}

export interface DeployStreamEvent {
  type: 'log' | 'status';
  line?: string;
  status?: DeployStatus;
}

export class DeployService {
  private readonly logEmitter = new EventEmitter();
  private readonly appQueues = new Map<string, Promise<void>>();
  private activeBuilds = 0;
  private readonly buildWaiters: Array<() => void> = [];
  private pollerTimer: NodeJS.Timeout | null = null;
  private readonly lastPollAt = new Map<string, number>();

  constructor(
    private readonly db: SqliteDb,
    private readonly appService: AppService,
    private readonly dockerService: IDockerDriver,
    private readonly caddyService: CaddyService,
    private readonly settingsService: SettingsService,
    private readonly dataDir: string,
    private readonly dockerNetwork: string,
    private readonly buildConcurrency = 1,
    private readonly demoMode = false,
  ) {
    this.logEmitter.setMaxListeners(100);
  }

  listDeployments(appId: string, limit = 25): DeploymentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM deployments WHERE app_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(appId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDeployment(r));
  }

  listRecentDeployments(limit = 15): Array<DeploymentRecord & { appName: string; appSlug: string }> {
    const rows = this.db
      .prepare(
        `SELECT d.*, a.name AS app_name, a.slug AS app_slug
         FROM deployments d
         JOIN apps a ON a.id = d.app_id
         ORDER BY d.created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      ...this.mapDeployment(r),
      appName: String(r.app_name),
      appSlug: String(r.app_slug),
    }));
  }

  getDeployment(deployId: string): DeploymentRecord | null {
    const row = this.db.prepare('SELECT * FROM deployments WHERE id = ?').get(deployId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDeployment(row) : null;
  }

  subscribeLogs(deploymentId: string, listener: (event: DeployStreamEvent) => void): () => void {
    const channel = `deploy:${deploymentId}`;
    this.logEmitter.on(channel, listener);
    return () => {
      this.logEmitter.off(channel, listener);
    };
  }

  async triggerDeploy(appId: string, opts: TriggerDeployOptions): Promise<DeploymentRecord> {
    const app = this.appService.getApp(appId);
    if (!app) throw new Error(`App not found: ${appId}`);

    const deployId = crypto.randomUUID();
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO deployments (
          id, app_id, trigger, status, commit_sha, commit_message, image_tag, logs, started_at, finished_at, created_at
        ) VALUES (?, ?, ?, 'queued', ?, ?, '', '', ?, NULL, ?)`,
      )
      .run(
        deployId,
        appId,
        opts.trigger,
        opts.commitSha || '',
        opts.commitMessage || '',
        now,
        now,
      );

    // Enqueue sequentially per app
    const prev = this.appQueues.get(appId) || Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.executeDeployment(deployId, appId, opts));
    this.appQueues.set(appId, next);

    const created = this.getDeployment(deployId);
    if (!created) throw new Error('Failed to create deployment record');
    return created;
  }

  async waitForAppQueue(appId: string): Promise<void> {
    const p = this.appQueues.get(appId);
    if (p) await p;
  }

  async recreateWithCurrentEnv(appId: string): Promise<DeploymentRecord> {
    const app = this.appService.getApp(appId);
    if (!app) throw new Error(`App not found: ${appId}`);
    return this.triggerDeploy(appId, {
      trigger: 'env_restart',
      skipBuild: true,
      commitSha: app.lastCommitSha,
      commitMessage: 'Recreate container with updated .env',
    });
  }

  async rollback(appId: string, targetDeploymentId: string): Promise<DeploymentRecord> {
    const dep = this.getDeployment(targetDeploymentId);
    if (!dep || dep.appId !== appId) {
      throw new Error(`Deployment not found for app: ${targetDeploymentId}`);
    }
    if (!dep.imageTag) {
      throw new Error('Target deployment has no saved image tag for rollback');
    }
    return this.triggerDeploy(appId, {
      trigger: 'rollback',
      rollbackImageTag: dep.imageTag,
      commitSha: dep.commitSha,
      commitMessage: `Rollback to deployment ${dep.id.slice(0, 8)}`,
    });
  }

  async startApp(appId: string): Promise<AppRecord> {
    const app = this.appService.getApp(appId);
    if (!app) throw new Error(`App not found: ${appId}`);

    if (app.serviceType === 'cron') {
      if (app.currentImageTag || app.dockerImage) {
        this.db
          .prepare('UPDATE apps SET status = ?, cron_enabled = 1, updated_at = ? WHERE id = ?')
          .run('scheduled', new Date().toISOString(), appId);
        return this.appService.getApp(appId)!;
      }
      this.db
        .prepare('UPDATE apps SET cron_enabled = 1, updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), appId);
      await this.triggerDeploy(appId, {
        trigger: 'manual',
        commitMessage: 'Build & schedule cron job',
      });
      await this.waitForAppQueue(appId);
      return this.appService.getApp(appId)!;
    }

    if (app.currentContainerId) {
      const info = await this.dockerService.inspectContainer(app.currentContainerId);
      if (info) {
        await this.dockerService.restartContainer(info.id);
        this.db
          .prepare('UPDATE apps SET status = ?, updated_at = ? WHERE id = ?')
          .run('running', new Date().toISOString(), appId);
        await this.caddyService.sync();
        return this.appService.getApp(appId)!;
      }
    }

    // No live container; trigger deploy skipping build if image exists, else full build
    await this.triggerDeploy(appId, {
      trigger: 'manual',
      skipBuild: Boolean(app.currentImageTag),
      commitMessage: 'Start service',
    });
    await this.waitForAppQueue(appId);
    return this.appService.getApp(appId)!;
  }

  async stopApp(appId: string): Promise<AppRecord> {
    const app = this.appService.getApp(appId);
    if (!app) throw new Error(`App not found: ${appId}`);

    if (app.currentContainerId) {
      await this.dockerService.stopAndRemoveContainer(app.currentContainerId);
    }
    if (app.serviceType === 'cron') {
      this.db
        .prepare('UPDATE apps SET status = ?, cron_enabled = 0, current_container_id = ?, updated_at = ? WHERE id = ?')
        .run('stopped', '', new Date().toISOString(), appId);
    } else {
      this.db
        .prepare('UPDATE apps SET status = ?, current_container_id = ?, updated_at = ? WHERE id = ?')
        .run('stopped', '', new Date().toISOString(), appId);
    }
    if (app.serviceType === 'web') {
      await this.caddyService.sync();
    }
    return this.appService.getApp(appId)!;
  }

  async restartApp(appId: string): Promise<AppRecord> {
    const app = this.appService.getApp(appId);
    if (!app) throw new Error(`App not found: ${appId}`);
    if (app.currentContainerId) {
      await this.dockerService.restartContainer(app.currentContainerId);
      this.db
        .prepare('UPDATE apps SET status = ?, updated_at = ? WHERE id = ?')
        .run('running', new Date().toISOString(), appId);
      if (app.serviceType === 'web') {
        await this.caddyService.sync();
      }
      return this.appService.getApp(appId)!;
    }
    return this.startApp(appId);
  }

  async handleGithubWebhook(
    rawBody: Buffer,
    signatureHeader: string | undefined,
    eventHeader: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<{ matchedApps: number; deploymentIds: string[]; status: 'ok' | 'unauthorized' | 'ignored' }> {
    const repoObj = payload.repository as { clone_url?: string; html_url?: string; ssh_url?: string } | undefined;
    const rawRepoUrl = repoObj?.html_url || repoObj?.clone_url || repoObj?.ssh_url || '';
    const normIncoming = normalizeRepoUrl(rawRepoUrl);

    if (!normIncoming) {
      return { matchedApps: 0, deploymentIds: [], status: 'ignored' };
    }

    const apps = this.appService.listApps().filter((a) => {
      if (a.sourceType !== 'git' || !a.autoDeploy) return false;
      return normalizeRepoUrl(a.repoUrl) === normIncoming;
    });

    if (apps.length === 0) {
      return { matchedApps: 0, deploymentIds: [], status: 'ignored' };
    }

    const globalSecret = this.settingsService.getAll().global_webhook_secret;

    // Verify signature against at least one matching app's secret or global secret
    let authorized = false;
    const authorizedApps: AppRecord[] = [];
    for (const app of apps) {
      const appSecret = this.appService.getWebhookSecret(app.id);
      const validApp = appSecret ? verifyGithubSignature(rawBody, signatureHeader, appSecret) : false;
      const validGlobal = globalSecret
        ? verifyGithubSignature(rawBody, signatureHeader, globalSecret)
        : false;
      if (validApp || validGlobal) {
        authorized = true;
        authorizedApps.push(app);
      }
    }

    if (!authorized) {
      return { matchedApps: 0, deploymentIds: [], status: 'unauthorized' };
    }

    if (eventHeader === 'ping') {
      return { matchedApps: authorizedApps.length, deploymentIds: [], status: 'ok' };
    }

    const ref = typeof payload.ref === 'string' ? payload.ref : '';
    const branchFromRef = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
    const headCommit = payload.head_commit as { id?: string; message?: string } | undefined;
    const commitSha = headCommit?.id || (typeof payload.after === 'string' ? payload.after : '');
    const commitMessage = headCommit?.message || 'GitHub push event';

    const deploymentIds: string[] = [];
    for (const app of authorizedApps) {
      if (branchFromRef && app.branch !== branchFromRef) continue;
      const dep = await this.triggerDeploy(app.id, {
        trigger: 'webhook',
        commitSha,
        commitMessage,
      });
      deploymentIds.push(dep.id);
    }

    return { matchedApps: deploymentIds.length, deploymentIds, status: 'ok' };
  }

  startGitPoller(): void {
    this.stopGitPoller();
    this.pollerTimer = setInterval(() => {
      void this.pollGitRepos();
    }, 30_000);
  }

  stopGitPoller(): void {
    if (this.pollerTimer) {
      clearInterval(this.pollerTimer);
      this.pollerTimer = null;
    }
  }

  private async pollGitRepos(): Promise<void> {
    if (this.demoMode) return;
    const now = Date.now();
    const apps = this.appService
      .listApps()
      .filter((a) => a.sourceType === 'git' && a.autoPollIntervalSec > 0);

    for (const app of apps) {
      const last = this.lastPollAt.get(app.id) || 0;
      if (now - last < app.autoPollIntervalSec * 1000) continue;
      this.lastPollAt.set(app.id, now);

      try {
        const pat = this.settingsService.getAll().github_pat;
        const sha = await this.lsRemoteHead(app.repoUrl, app.branch, pat);
        if (sha && app.lastCommitSha && sha !== app.lastCommitSha) {
          await this.triggerDeploy(app.id, {
            trigger: 'poll',
            commitSha: sha,
            commitMessage: `Detected new remote commit ${sha.slice(0, 7)}`,
          });
        }
      } catch (err) {
        logger.debug('Git poll failed', {
          app: app.slug,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async executeDeployment(
    deployId: string,
    appId: string,
    opts: TriggerDeployOptions,
  ): Promise<void> {
    const app = this.appService.getApp(appId);
    if (!app) return;

    const logs: string[] = [];
    const pat = this.settingsService.getAll().github_pat;
    const secretsToMask = pat ? [pat] : [];

    const appendLog = (rawLine: string) => {
      const safe = maskSecrets(rawLine, secretsToMask);
      const line = `[${new Date().toISOString()}] ${safe}`;
      logs.push(line);
      this.db.prepare('UPDATE deployments SET logs = ? WHERE id = ?').run(logs.join('\n'), deployId);
      this.logEmitter.emit(`deploy:${deployId}`, { type: 'log', line } satisfies DeployStreamEvent);
    };

    const updateStatus = (status: DeployStatus, extra?: { imageTag?: string; commitSha?: string; commitMessage?: string }) => {
      const finishedAt = status === 'succeeded' || status === 'failed' ? new Date().toISOString() : null;
      this.db
        .prepare(
          `UPDATE deployments SET
             status = ?,
             image_tag = COALESCE(?, image_tag),
             commit_sha = COALESCE(?, commit_sha),
             commit_message = COALESCE(?, commit_message),
             finished_at = COALESCE(?, finished_at)
           WHERE id = ?`,
        )
        .run(
          status,
          extra?.imageTag ?? null,
          extra?.commitSha ?? null,
          extra?.commitMessage ?? null,
          finishedAt,
          deployId,
        );
      this.logEmitter.emit(`deploy:${deployId}`, { type: 'status', status } satisfies DeployStreamEvent);
    };

    try {
      await this.acquireBuildSlot();
      updateStatus('building');
      this.db.prepare('UPDATE apps SET status = ? WHERE id = ?').run('building', appId);

      let targetImageTag = opts.rollbackImageTag || app.currentImageTag;
      let commitSha = opts.commitSha || app.lastCommitSha;
      let commitMessage = opts.commitMessage || '';

      if (this.demoMode || this.dockerService.isMock) {
        appendLog(`Starting ${opts.trigger} deployment for ${app.name} (${app.slug})`);
        if (opts.rollbackImageTag) {
          targetImageTag = opts.rollbackImageTag;
          appendLog(`Rolling back to image ${targetImageTag}`);
        } else if (opts.skipBuild && targetImageTag) {
          appendLog(`Skipping build; reusing image ${targetImageTag}`);
        } else if (app.sourceType === 'image') {
          targetImageTag = app.dockerImage;
          await this.dockerService.pullImage(targetImageTag, appendLog);
        } else {
          appendLog(`Cloning ${app.repoUrl} (branch: ${app.branch})...`);
          await delay(150);
          commitSha = commitSha || crypto.randomBytes(20).toString('hex');
          commitMessage = commitMessage || 'Latest commit on ' + app.branch;
          targetImageTag = `mini-render/${app.slug}:${deployId.slice(0, 8)}`;
          appendLog(`Checked out ${commitSha.slice(0, 7)} — ${commitMessage}`);
          appendLog(`Building Docker image ${targetImageTag}...`);
          await delay(200);
          appendLog(`Successfully built ${targetImageTag}`);
        }
      } else if (opts.rollbackImageTag) {
        targetImageTag = opts.rollbackImageTag;
        appendLog(`Rolling back to saved image ${targetImageTag}`);
      } else if (opts.skipBuild && targetImageTag) {
        appendLog(`Skipping rebuild; reusing existing image ${targetImageTag}`);
      } else if (app.sourceType === 'image') {
        targetImageTag = app.dockerImage;
        appendLog(`Pulling Docker image ${targetImageTag}...`);
        await this.dockerService.pullImage(targetImageTag, appendLog);
      } else {
        // Real Git clone/fetch + Docker build
        const repoDir = path.join(this.dataDir, 'builds', app.slug);
        const gitResult = await this.prepareGitWorkspace(
          repoDir,
          app.repoUrl,
          app.branch,
          pat,
          appendLog,
        );
        commitSha = gitResult.commitSha;
        commitMessage = commitMessage || gitResult.commitMessage;

        const contextDir = path.resolve(repoDir, app.buildContext || '.');
        let dockerfileFullPath = path.resolve(repoDir, app.dockerfilePath || 'Dockerfile');
        let tempGeneratedDockerfile = false;

        if (!fs.existsSync(dockerfileFullPath)) {
          const detected = detectAndGenerateDockerfile(contextDir, app.port || 3000);
          if (!detected) {
            throw new Error(
              `Dockerfile not found at "${app.dockerfilePath}" and runtime auto-detection failed`,
            );
          }
          dockerfileFullPath = path.join(repoDir, '.Dockerfile.mini-render');
          fs.writeFileSync(dockerfileFullPath, detected.dockerfileContent, 'utf8');
          tempGeneratedDockerfile = true;
          appendLog(`No Dockerfile found; auto-generated ${detected.runtime} Dockerfile`);
        }

        targetImageTag = `mini-render/${app.slug}:${deployId.slice(0, 8)}`;
        const latestTag = `mini-render/${app.slug}:latest`;

        try {
          appendLog(`Running docker build -> ${targetImageTag}`);
          await this.runChildCommand(
            'docker',
            ['build', '-t', targetImageTag, '-t', latestTag, '-f', dockerfileFullPath, contextDir],
            repoDir,
            appendLog,
          );
        } finally {
          if (tempGeneratedDockerfile && fs.existsSync(dockerfileFullPath)) {
            fs.unlinkSync(dockerfileFullPath);
          }
        }
      }

      updateStatus('deploying', { imageTag: targetImageTag, commitSha, commitMessage });
      appendLog('Applying environment variables and deploying container...');

      const envMap = this.appService.getDecryptedEnvMap(appId);
      if (app.serviceType === 'web' && !envMap.PORT) {
        envMap.PORT = String(app.port || 3000);
      }

      const now = new Date().toISOString();

      if (app.serviceType === 'cron') {
        const freshApp = this.appService.getApp(appId);
        const cronEnabled = freshApp ? freshApp.cronEnabled : app.cronEnabled;
        const nextStatus = cronEnabled ? 'scheduled' : 'stopped';
        this.db
          .prepare(
            `UPDATE apps SET
               status = ?,
               current_image_tag = ?,
               last_commit_sha = ?,
               last_deployed_at = ?,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(nextStatus, targetImageTag, commitSha, now, now, appId);
        appendLog(
          cronEnabled
            ? `Cron image ready (${targetImageTag}). Scheduled at "${app.cronSchedule}".`
            : `Cron image ready (${targetImageTag}). Schedule remains paused (stopped).`,
        );
        updateStatus('succeeded', { imageTag: targetImageTag, commitSha, commitMessage });
        return;
      }

      // Near-zero-downtime container swap for 'web' and 'worker'
      const newContainerName = toContainerName(app.slug, deployId.slice(0, 6));
      const newContainerId = await this.dockerService.createAndStartContainer({
        name: newContainerName,
        image: targetImageTag,
        env: envMap,
        labels: {
          'mini-render.managed': 'true',
          'mini-render.app-id': app.id,
          'mini-render.slug': app.slug,
          'mini-render.deploy-id': deployId,
        },
        network: this.dockerNetwork,
        exposedPort: app.serviceType === 'web' ? app.port : undefined,
        memoryLimitMb: app.memoryLimitMb,
        cpuLimit: app.cpuLimit,
        restartPolicy: 'unless-stopped',
      });

      appendLog(`Started container ${newContainerName} (${newContainerId.slice(0, 12)})`);

      if (!this.demoMode && !this.dockerService.isMock) {
        await delay(600);
        const inspected = await this.dockerService.inspectContainer(newContainerId);
        if (!inspected || inspected.state !== 'running') {
          await this.dockerService.stopAndRemoveContainer(newContainerId);
          throw new Error(`New container ${newContainerName} exited immediately after startup`);
        }
        if (app.serviceType === 'web' && app.healthcheckPath) {
          try {
            await this.verifyHttpHealthcheck(newContainerName, app.port, app.healthcheckPath, appendLog);
          } catch (hcErr) {
            await this.dockerService.stopAndRemoveContainer(newContainerId);
            throw hcErr;
          }
        }
      }

      const previousState = {
        status: app.status,
        currentContainerId: app.currentContainerId,
        currentImageTag: app.currentImageTag,
        lastCommitSha: app.lastCommitSha,
        lastDeployedAt: app.lastDeployedAt,
      };
      const oldContainerId = app.currentContainerId;

      this.db
        .prepare(
          `UPDATE apps SET
             status = 'running',
             current_container_id = ?,
             current_image_tag = ?,
             last_commit_sha = ?,
             last_deployed_at = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(newContainerId, targetImageTag, commitSha, now, now, appId);

      if (app.serviceType === 'web') {
        const rollbackNewContainer = async () => {
          const rollbackStatus = previousState.currentContainerId ? 'running' : 'failed';
          this.db
            .prepare(
              `UPDATE apps SET
                 status = ?,
                 current_container_id = ?,
                 current_image_tag = ?,
                 last_commit_sha = ?,
                 last_deployed_at = ?,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              rollbackStatus,
              previousState.currentContainerId,
              previousState.currentImageTag,
              previousState.lastCommitSha,
              previousState.lastDeployedAt,
              new Date().toISOString(),
              appId,
            );
          await this.dockerService.stopAndRemoveContainer(newContainerId);
        };

        try {
          const syncStatus = await this.caddyService.sync();
          if (syncStatus.lastSyncStatus !== 'ok') {
            throw new Error(
              `Caddy config sync failed (${syncStatus.lastSyncStatus}): ${syncStatus.lastError || 'unknown error'}`,
            );
          }
        } catch (syncErr) {
          await rollbackNewContainer();
          throw syncErr;
        }
        appendLog('Updated Caddy reverse proxy & TLS routing.');
      }

      if (oldContainerId && oldContainerId !== newContainerId) {
        await this.dockerService.stopAndRemoveContainer(oldContainerId);
        appendLog(`Stopped previous container (${oldContainerId.slice(0, 12)})`);
      }

      await this.pruneOldImages(appId, app.slug);
      appendLog('Deployment succeeded!');
      updateStatus('succeeded', { imageTag: targetImageTag, commitSha, commitMessage });
    } catch (err) {
      const msg = maskSecrets(err instanceof Error ? err.message : String(err), secretsToMask);
      appendLog(`ERROR: ${msg}`);
      updateStatus('failed');
      // Keep running/paused status if previous container or paused cron exists
      const latestApp = this.appService.getApp(appId);
      if (latestApp?.serviceType === 'cron') {
        const fallbackStatus = !latestApp.cronEnabled
          ? 'stopped'
          : latestApp.currentImageTag || latestApp.dockerImage
            ? 'scheduled'
            : 'failed';
        this.db
          .prepare('UPDATE apps SET status = ?, updated_at = ? WHERE id = ?')
          .run(fallbackStatus, new Date().toISOString(), appId);
      } else if (latestApp && !latestApp.currentContainerId) {
        this.db
          .prepare('UPDATE apps SET status = ?, updated_at = ? WHERE id = ?')
          .run('failed', new Date().toISOString(), appId);
      } else if (latestApp && latestApp.currentContainerId) {
        this.db
          .prepare('UPDATE apps SET status = ?, updated_at = ? WHERE id = ?')
          .run('running', new Date().toISOString(), appId);
      }
    } finally {
      this.releaseBuildSlot();
    }
  }

  private async acquireBuildSlot(): Promise<void> {
    if (this.activeBuilds < this.buildConcurrency) {
      this.activeBuilds++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.buildWaiters.push(resolve);
    });
    this.activeBuilds++;
  }

  private releaseBuildSlot(): void {
    this.activeBuilds = Math.max(0, this.activeBuilds - 1);
    const next = this.buildWaiters.shift();
    if (next) next();
  }

  private async prepareGitWorkspace(
    repoDir: string,
    repoUrl: string,
    branch: string,
    githubPat: string,
    onLog: (line: string) => void,
  ): Promise<{ commitSha: string; commitMessage: string }> {
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    const gitAuthArgs = githubPat
      ? [
          '-c',
          `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${githubPat}`, 'utf8').toString('base64')}`,
        ]
      : [];

    if (!fs.existsSync(path.join(repoDir, '.git'))) {
      onLog(`Cloning ${repoUrl} (branch: ${branch})...`);
      await this.runChildCommand(
        'git',
        [...gitAuthArgs, 'clone', '--depth', '1', '--branch', branch, repoUrl, repoDir],
        path.dirname(repoDir),
        onLog,
      );
    } else {
      onLog(`Fetching latest changes for ${branch}...`);
      await this.runChildCommand('git', ['remote', 'set-url', 'origin', repoUrl], repoDir, onLog);
      await this.runChildCommand(
        'git',
        [...gitAuthArgs, 'fetch', '--depth', '1', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`],
        repoDir,
        onLog,
      );
      await this.runChildCommand('git', ['checkout', '-B', branch, `refs/remotes/origin/${branch}`], repoDir, onLog);
      await this.runChildCommand('git', ['reset', '--hard', `refs/remotes/origin/${branch}`], repoDir, onLog);
    }

    const commitSha = (await this.runChildOutput('git', ['rev-parse', 'HEAD'], repoDir)).trim();
    const commitMessage = (await this.runChildOutput('git', ['log', '-1', '--pretty=%s'], repoDir)).trim();
    return { commitSha, commitMessage };
  }

  private async lsRemoteHead(repoUrl: string, branch: string, githubPat: string): Promise<string> {
    const gitAuthArgs = githubPat
      ? [
          '-c',
          `http.extraHeader=AUTHORIZATION: basic ${Buffer.from(`x-access-token:${githubPat}`, 'utf8').toString('base64')}`,
        ]
      : [];
    const out = await this.runChildOutput(
      'git',
      [...gitAuthArgs, 'ls-remote', repoUrl, `refs/heads/${branch}`],
      this.dataDir,
    );
    const firstToken = out.trim().split(/\s+/)[0];
    return firstToken || '';
  }

  private async verifyHttpHealthcheck(
    containerHost: string,
    port: number,
    healthPath: string,
    onLog: (line: string) => void,
  ): Promise<void> {
    const cleanPath = healthPath.startsWith('/') ? healthPath : `/${healthPath}`;
    const url = `http://${containerHost}:${port}${cleanPath}`;
    onLog(`Running HTTP healthcheck: ${url}`);
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 2000);
        const res = await fetch(url, { signal: controller.signal }).finally(() => clearTimeout(t));
        if (res.ok) {
          onLog(`Healthcheck passed (HTTP ${res.status})`);
          return;
        }
      } catch {
        // Retry
      }
      await delay(1000);
    }
    throw new Error(`Healthcheck failed at ${url} after 10 attempts`);
  }

  private async pruneOldImages(appId: string, slug: string): Promise<void> {
    const rows = this.db
      .prepare(
        `SELECT image_tag FROM deployments
         WHERE app_id = ? AND status = 'succeeded' AND image_tag != ''
         ORDER BY created_at DESC`,
      )
      .all(appId) as Array<{ image_tag: string }>;

    const keepTags = new Set(rows.slice(0, 3).map((r) => r.image_tag));
    keepTags.add(`mini-render/${slug}:latest`);

    const images = await this.dockerService.listImages(`mini-render/${slug}:`);
    for (const img of images) {
      for (const tag of img.tags) {
        if (!keepTags.has(tag)) {
          await this.dockerService.removeImage(tag);
        }
      }
    }
  }

  private runChildCommand(
    cmd: string,
    args: string[],
    cwd: string,
    onLine: (line: string) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      let buffer = '';
      const handleChunk = (chunk: Buffer | string) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const l of lines) {
          if (l.trim()) onLine(l);
        }
      };
      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);
      child.on('error', reject);
      child.on('close', (code) => {
        if (buffer.trim()) onLine(buffer.trim());
        if (code === 0) resolve();
        else reject(new Error(`${cmd} exited with code ${code}`));
      });
    });
  }

  private runChildOutput(cmd: string, args: string[], cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c.toString();
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString();
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr || `${cmd} exited with code ${code}`));
      });
    });
  }

  private mapDeployment(r: Record<string, unknown>): DeploymentRecord {
    return {
      id: String(r.id),
      appId: String(r.app_id),
      trigger: String(r.trigger) as DeployTrigger,
      status: String(r.status) as DeployStatus,
      commitSha: String(r.commit_sha || ''),
      commitMessage: String(r.commit_message || ''),
      imageTag: String(r.image_tag || ''),
      logs: String(r.logs || ''),
      startedAt: String(r.started_at),
      finishedAt: r.finished_at ? String(r.finished_at) : null,
      createdAt: String(r.created_at),
    };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
