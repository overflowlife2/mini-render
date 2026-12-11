import { logger } from './utils/logger';
import type { AppService } from './services/appService';
import type { DeployService } from './services/deployService';
import type { DiscoveryService } from './services/discoveryService';
import type { MockDockerDriver } from './services/dockerService';
import type { MockPostgresAdminDriver, PostgresService } from './services/postgresService';
import type { RedisService } from './services/redisService';
import type { SettingsService } from './services/settingsService';
import type { CaddyService } from './services/caddyService';

export async function seedDemoData(deps: {
  settingsService: SettingsService;
  appService: AppService;
  deployService: DeployService;
  discoveryService: DiscoveryService;
  postgresService: PostgresService;
  redisService: RedisService;
  caddyService: CaddyService;
  dockerDriver: MockDockerDriver;
  pgDriver: MockPostgresAdminDriver;
}): Promise<void> {
  if (deps.appService.listApps().length > 0) {
    return;
  }

  logger.info('DEMO_MODE=true: seeding sample apps, discovered containers, and DBaaS instances...');

  deps.settingsService.updateMany({
    base_domain: 'mitsuo-oci.duckdns.org',
    panel_subdomain: 'panel',
    tls_mode: 'auto',
    acme_email: 'mitsuo@example.com',
    ddns_provider: 'duckdns',
    ddns_domain: 'mitsuo-oci',
    ddns_token: 'demo-duckdns-token',
    ddns_last_ip: '203.0.113.42',
    ddns_last_status: 'ok',
    ddns_last_synced_at: new Date().toISOString(),
    auto_expose_discovered: false,
  });

  // Provision Neon-style PostgreSQL DB + Staging Branch + Redis
  const mainPg = await deps.postgresService.createDatabase({
    name: 'kakeibo-prod',
    extensions: ['uuid-ossp', 'pgcrypto'],
    backupSchedule: '0 3 * * *',
  });
  deps.pgDriver.seedSampleTables(mainPg.dbName);
  await deps.postgresService.createBackup(mainPg.id);
  await deps.postgresService.branchDatabase(mainPg.id, 'staging');
  const redisCache = await deps.redisService.createNamespace('session-cache');

  // Seed sample apps inspired by the Discord chat
  const lineKakeibo = deps.appService.createApp({
    name: 'LineKakeibo',
    slug: 'linekakeibo',
    serviceType: 'web',
    sourceType: 'git',
    repoUrl: 'https://github.com/mitsuo/LineKakeibo',
    branch: 'main',
    port: 3000,
    subdomain: 'kakeibo',
    healthcheckPath: '/health',
    memoryLimitMb: 512,
    initialEnvText: 'NODE_ENV=production\nLINE_CHANNEL_SECRET=demo_line_secret_123\n',
  });
  await deps.postgresService.linkToApp(mainPg.id, lineKakeibo.id, 'DATABASE_URL', false);
  await deps.redisService.linkToApp(redisCache.id, lineKakeibo.id, 'REDIS_URL', false);
  await deps.deployService.triggerDeploy(lineKakeibo.id, {
    trigger: 'manual',
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    commitMessage: 'feat: add monthly CSV export',
  });
  await deps.deployService.waitForAppQueue(lineKakeibo.id);

  const stockApi = deps.appService.createApp({
    name: 'Stock-Price-API',
    slug: 'stock-price-api',
    serviceType: 'web',
    sourceType: 'git',
    repoUrl: 'https://github.com/mitsuo/Stock-Price-API',
    branch: 'main',
    port: 8000,
    subdomain: 'stock-api',
    healthcheckPath: '/docs',
    memoryLimitMb: 512,
    initialEnvText: 'PYTHONUNBUFFERED=1\nCACHE_TTL_SEC=60\n',
  });
  await deps.deployService.triggerDeploy(stockApi.id, {
    trigger: 'webhook',
    commitSha: 'f0e1d2c3b4a5968778695a4b3c2d1e0f11223344',
    commitMessage: 'fix: handle TSE holiday calendar',
  });
  await deps.deployService.waitForAppQueue(stockApi.id);

  const penpenBot = deps.appService.createApp({
    name: 'penpen-bot',
    slug: 'penpen-bot',
    serviceType: 'worker',
    sourceType: 'git',
    repoUrl: 'https://github.com/mitsuo/penpen-bot',
    branch: 'main',
    port: 3000,
    memoryLimitMb: 256,
    initialEnvText: 'DISCORD_TOKEN=demo_discord_bot_token\n',
  });
  await deps.deployService.triggerDeploy(penpenBot.id, {
    trigger: 'manual',
    commitMessage: 'chore: keep Discord gateway alive',
  });
  await deps.deployService.waitForAppQueue(penpenBot.id);

  const smbcCron = deps.appService.createApp({
    name: 'smbc-kinkabu-daily',
    slug: 'smbc-kinkabu-daily',
    serviceType: 'cron',
    sourceType: 'git',
    repoUrl: 'https://github.com/mitsuo/smbc-kinkabu-daily',
    branch: 'main',
    cronSchedule: '0 8 * * 1-5',
    memoryLimitMb: 512,
    initialEnvText: 'NOTIFY_WEBHOOK=https://discord.com/api/webhooks/demo\n',
  });
  await deps.deployService.triggerDeploy(smbcCron.id, {
    trigger: 'manual',
    commitMessage: 'feat: daily Nikko Froggy summary',
  });
  await deps.deployService.waitForAppQueue(smbcCron.id);

  const miniFlux = deps.appService.createApp({
    name: 'oci-my-mini-flux',
    slug: 'oci-my-mini-flux',
    serviceType: 'web',
    sourceType: 'image',
    dockerImage: 'miniflux/miniflux:latest',
    port: 8080,
    subdomain: 'flux',
    memoryLimitMb: 256,
    initialEnvText: 'RUN_MIGRATIONS=1\nCREATE_ADMIN=1\n',
  });
  await deps.deployService.triggerDeploy(miniFlux.id, {
    trigger: 'manual',
    commitMessage: 'Deploy Miniflux RSS reader',
  });
  await deps.deployService.waitForAppQueue(miniFlux.id);

  // Seed existing unmanaged Docker containers on the OCI host for Discovery showcase
  deps.dockerDriver.seedContainer({
    name: 'my-podtube',
    image: 'ghcr.io/mitsuo/my-podtube:latest',
    state: 'running',
    ports: [8080],
    labels: { 'mini-render.enable': 'true', 'mini-render.port': '8080' },
  });
  deps.dockerDriver.seedContainer({
    name: 'Re-hatena-bookmark',
    image: 'mitsuo/re-hatena-bookmark:1.2',
    state: 'running',
    ports: [5000],
    labels: {},
  });
  deps.dockerDriver.seedContainer({
    name: 'SBI-scraper',
    image: 'mitsuo/sbi-scraper:latest',
    state: 'exited',
    ports: [9222],
    labels: { 'mini-render.enable': 'false' },
  });

  await deps.discoveryService.scanAndReconcile();
  await deps.caddyService.sync();
}
