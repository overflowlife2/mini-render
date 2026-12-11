import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/sqlite';
import { SettingsService } from '../services/settingsService';
import { MockDockerDriver } from '../services/dockerService';
import { CaddyService } from '../services/caddyService';
import { AppService } from '../services/appService';
import { DeployService } from '../services/deployService';

describe('webhookAndDeploy', () => {
  it('triggers deployment on valid GitHub webhook, supports env recreate and rollback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-deploy-test-'));
    const db = openDatabase(':memory:');
    const masterKey = 'deploy-test-master-key';

    const settings = new SettingsService(db, masterKey);
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org' });
    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'http://caddy:2019', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));
    const appService = new AppService(db, masterKey, docker, caddy);
    const deployService = new DeployService(
      db,
      appService,
      docker,
      caddy,
      settings,
      tmpDir,
      'mini-render-net',
      1,
      true,
    );

    const app = appService.createApp({
      name: 'Stock-Price-API',
      repoUrl: 'https://github.com/Mitsuo/Stock-Price-API.git',
      branch: 'main',
      port: 8000,
    });
    const secret = appService.getWebhookSecret(app.id);

    const payload = {
      ref: 'refs/heads/main',
      repository: {
        html_url: 'https://github.com/mitsuo/stock-price-api',
      },
      head_commit: {
        id: '1234567890abcdef1234567890abcdef12345678',
        message: 'feat: add Nikkei 225 endpoint',
      },
    };
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const badResult = await deployService.handleGithubWebhook(rawBody, 'sha256=0000', 'push', payload);
    expect(badResult.status).toBe('unauthorized');

    const validSig = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const okResult = await deployService.handleGithubWebhook(rawBody, validSig, 'push', payload);
    expect(okResult.status).toBe('ok');
    expect(okResult.deploymentIds).toHaveLength(1);

    await deployService.waitForAppQueue(app.id);
    const firstDeploy = deployService.getDeployment(okResult.deploymentIds[0])!;
    expect(firstDeploy.status).toBe('succeeded');
    expect(firstDeploy.imageTag).toContain('mini-render/stock-price-api:');

    // Update .env and recreate without rebuild
    appService.upsertEnvVar(app.id, 'API_TOKEN', 'secret-val', true);
    const envDep = await deployService.recreateWithCurrentEnv(app.id);
    await deployService.waitForAppQueue(app.id);
    expect(deployService.getDeployment(envDep.id)?.status).toBe('succeeded');

    // Rollback to first deployment
    const rollbackDep = await deployService.rollback(app.id, firstDeploy.id);
    await deployService.waitForAppQueue(app.id);
    expect(deployService.getDeployment(rollbackDep.id)?.status).toBe('succeeded');
    expect(appService.getApp(app.id)?.currentImageTag).toBe(firstDeploy.imageTag);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps old container running and fails deploy if Caddy sync fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-deploy-caddy-fail-'));
    const db = openDatabase(':memory:');
    const masterKey = 'deploy-test-master-key';

    let caddyShouldFail = false;
    const settings = new SettingsService(db, masterKey);
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org' });
    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => {
      if (caddyShouldFail) {
        return { ok: false, status: 500, text: async () => 'invalid caddy config' };
      }
      return { ok: true, status: 200, text: async () => '' };
    });
    const appService = new AppService(db, masterKey, docker, caddy);
    const deployService = new DeployService(
      db,
      appService,
      docker,
      caddy,
      settings,
      tmpDir,
      'mini-render-net',
      1,
      true,
    );

    const app = appService.createApp({
      name: 'LineKakeibo',
      repoUrl: 'https://github.com/mitsuo/LineKakeibo',
      branch: 'main',
      port: 3000,
    });

    // v1 succeeds
    const v1 = await deployService.triggerDeploy(app.id, { trigger: 'manual', commitMessage: 'v1' });
    await deployService.waitForAppQueue(app.id);
    expect(deployService.getDeployment(v1.id)?.status).toBe('succeeded');
    const v1App = appService.getApp(app.id)!;
    const v1ContainerId = v1App.currentContainerId;
    expect(v1ContainerId).toBeTruthy();

    // Fail Caddy sync during v2
    caddyShouldFail = true;
    const v2 = await deployService.triggerDeploy(app.id, { trigger: 'manual', commitMessage: 'v2' });
    await deployService.waitForAppQueue(app.id);

    const v2Done = deployService.getDeployment(v2.id)!;
    expect(v2Done.status).toBe('failed');
    expect(v2Done.logs).toContain('Caddy config sync failed');

    // Old v1 container must remain running and active
    const afterApp = appService.getApp(app.id)!;
    expect(afterApp.status).toBe('running');
    expect(afterApp.currentContainerId).toBe(v1ContainerId);
    expect(afterApp.currentImageTag).toBe(v1App.currentImageTag);

    const v1Container = await docker.inspectContainer(v1ContainerId);
    expect(v1Container?.state).toBe('running');
    const allContainers = await docker.listContainers(true);
    expect(allContainers).toHaveLength(1);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rolls back container swap when Caddy config generation throws during docker listContainers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-deploy-caddy-throw-'));
    const db = openDatabase(':memory:');
    const masterKey = 'deploy-test-master-key';

    const settings = new SettingsService(db, masterKey);
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org' });
    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));
    const appService = new AppService(db, masterKey, docker, caddy);
    const deployService = new DeployService(
      db,
      appService,
      docker,
      caddy,
      settings,
      tmpDir,
      'mini-render-net',
      1,
      true,
    );

    const app = appService.createApp({
      name: 'LineKakeibo',
      repoUrl: 'https://github.com/mitsuo/LineKakeibo',
      branch: 'main',
      port: 3000,
    });

    // v1 succeeds
    const v1 = await deployService.triggerDeploy(app.id, { trigger: 'manual', commitMessage: 'v1' });
    await deployService.waitForAppQueue(app.id);
    const v1App = appService.getApp(app.id)!;
    const v1ContainerId = v1App.currentContainerId;
    expect(deployService.getDeployment(v1.id)?.status).toBe('succeeded');

    // Simulate Docker failure during Caddy config generation in v2
    const origListContainers = docker.listContainers.bind(docker);
    let throwList = true;
    docker.listContainers = async (all) => {
      if (throwList) throw new Error('Docker socket transient error');
      return origListContainers(all);
    };

    const v2 = await deployService.triggerDeploy(app.id, { trigger: 'manual', commitMessage: 'v2' });
    await deployService.waitForAppQueue(app.id);
    throwList = false;

    const v2Done = deployService.getDeployment(v2.id)!;
    expect(v2Done.status).toBe('failed');
    expect(v2Done.logs).toContain('Docker socket transient error');

    const afterApp = appService.getApp(app.id)!;
    expect(afterApp.status).toBe('running');
    expect(afterApp.currentContainerId).toBe(v1ContainerId);
    expect(afterApp.currentImageTag).toBe(v1App.currentImageTag);

    const allContainers = await docker.listContainers(true);
    expect(allContainers).toHaveLength(1);
    expect(allContainers[0].id).toBe(v1ContainerId);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes newly started container if HTTP healthcheck fails during real container swap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-deploy-hc-fail-'));
    const db = openDatabase(':memory:');
    const masterKey = 'deploy-test-master-key';

    const settings = new SettingsService(db, masterKey);
    settings.updateMany({ base_domain: 'mitsuo.duckdns.org' });
    const docker = new MockDockerDriver();
    // Simulate non-mock docker branch so startup inspect + verifyHttpHealthcheck runs
    Object.defineProperty(docker, 'isMock', { value: false });

    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock', async () => ({
      ok: true,
      status: 200,
      text: async () => '',
    }));
    const appService = new AppService(db, masterKey, docker, caddy);
    const deployService = new DeployService(
      db,
      appService,
      docker,
      caddy,
      settings,
      tmpDir,
      'mini-render-net',
      1,
      false,
    );

    const app = appService.createApp({
      name: 'Healthcheck-App',
      sourceType: 'image',
      dockerImage: 'nginx:alpine',
      port: 80,
      healthcheckPath: '/health',
    });

    // Override private verifyHttpHealthcheck: succeed for v1, fail for v2
    let shouldFailHc = false;
    (deployService as unknown as { verifyHttpHealthcheck: () => Promise<void> }).verifyHttpHealthcheck =
      async () => {
        if (shouldFailHc) throw new Error('Healthcheck failed at /health');
      };

    const v1 = await deployService.triggerDeploy(app.id, { trigger: 'manual', commitMessage: 'v1' });
    await deployService.waitForAppQueue(app.id);
    expect(deployService.getDeployment(v1.id)?.status).toBe('succeeded');
    const v1ContainerId = appService.getApp(app.id)!.currentContainerId;

    shouldFailHc = true;
    const v2 = await deployService.triggerDeploy(app.id, { trigger: 'manual', commitMessage: 'v2' });
    await deployService.waitForAppQueue(app.id);
    expect(deployService.getDeployment(v2.id)?.status).toBe('failed');

    const allContainers = await docker.listContainers(true);
    expect(allContainers).toHaveLength(1);
    expect(allContainers[0].id).toBe(v1ContainerId);
    expect(appService.getApp(app.id)!.currentContainerId).toBe(v1ContainerId);

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles branch switch and repo URL change on shallow git workspaces', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-git-switch-'));
    const srcRepo = path.join(tmpDir, 'src');
    const bare1 = path.join(tmpDir, 'bare1.git');
    const bare2 = path.join(tmpDir, 'bare2.git');
    const workDir = path.join(tmpDir, 'workspace');

    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();

    fs.mkdirSync(srcRepo);
    git(srcRepo, 'init', '-b', 'main');
    git(srcRepo, 'config', 'user.email', 'test@example.com');
    git(srcRepo, 'config', 'user.name', 'Tester');
    fs.writeFileSync(path.join(srcRepo, 'ver.txt'), 'main-v1');
    git(srcRepo, 'add', '.');
    git(srcRepo, 'commit', '-m', 'main commit');
    const mainSha = git(srcRepo, 'rev-parse', 'HEAD');

    git(srcRepo, 'checkout', '-b', 'staging');
    fs.writeFileSync(path.join(srcRepo, 'ver.txt'), 'staging-v2');
    git(srcRepo, 'add', '.');
    git(srcRepo, 'commit', '-m', 'staging commit');
    const stagingSha = git(srcRepo, 'rev-parse', 'HEAD');

    git(tmpDir, 'clone', '--bare', srcRepo, bare1);
    git(tmpDir, 'clone', '--bare', srcRepo, bare2);

    const db = openDatabase(':memory:');
    const settings = new SettingsService(db, 'k');
    const docker = new MockDockerDriver();
    const caddy = new CaddyService(db, settings, docker, 'unix:///var/run/caddy/admin.sock');
    const appService = new AppService(db, 'k', docker, caddy);
    const deployService = new DeployService(
      db,
      appService,
      docker,
      caddy,
      settings,
      tmpDir,
      'mini-render-net',
      1,
      false,
    );

    const prepare = (deployService as unknown as {
      prepareGitWorkspace: (
        dir: string,
        url: string,
        branch: string,
        pat: string,
        onLog: (l: string) => void,
      ) => Promise<{ commitSha: string; commitMessage: string }>;
    }).prepareGitWorkspace.bind(deployService);

    const res1 = await prepare(workDir, bare1, 'main', '', () => {});
    expect(res1.commitSha).toBe(mainSha);
    expect(fs.readFileSync(path.join(workDir, 'ver.txt'), 'utf8')).toBe('main-v1');

    // Switch to branch 'staging' on bare2 (previously impossible on --depth 1 --branch main clone!)
    const res2 = await prepare(workDir, bare2, 'staging', '', () => {});
    expect(res2.commitSha).toBe(stagingSha);
    expect(fs.readFileSync(path.join(workDir, 'ver.txt'), 'utf8')).toBe('staging-v2');

    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
