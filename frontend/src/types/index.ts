export type ServiceType = 'web' | 'worker' | 'cron';
export type SourceType = 'git' | 'image';
export type TlsMode = 'auto' | 'dns01_cloudflare' | 'dns01_duckdns' | 'local_internal' | 'disabled';
export type DdnsProvider = 'none' | 'duckdns' | 'cloudflare' | 'sslip' | 'webhook';

export interface UserInfo {
  id: string;
  username: string;
  role: string;
  createdAt: string;
}

export interface AppRecord {
  id: string;
  name: string;
  slug: string;
  serviceType: ServiceType;
  sourceType: SourceType;
  repoUrl: string;
  branch: string;
  dockerfilePath: string;
  buildContext: string;
  dockerImage: string;
  port: number;
  subdomain: string;
  customDomains: string[];
  healthcheckPath: string;
  memoryLimitMb: number;
  cpuLimit: number;
  cronSchedule: string;
  cronEnabled?: boolean;
  autoDeploy: boolean;
  autoPollIntervalSec: number;
  status: string;
  currentContainerId: string;
  currentImageTag: string;
  lastCommitSha: string;
  lastDeployedAt: string | null;
  createdAt: string;
  updatedAt: string;
  publicUrl?: string | null;
}

export interface ContainerStats {
  cpuPercent: number;
  memoryUsageMb: number;
  memoryLimitMb: number;
  memoryPercent: number;
}

export interface EnvVarItem {
  id: string;
  key: string;
  value: string;
  isSecret: boolean;
  updatedAt: string;
}

export interface DeploymentRecord {
  id: string;
  appId: string;
  appName?: string;
  appSlug?: string;
  trigger: string;
  status: 'queued' | 'building' | 'deploying' | 'succeeded' | 'failed';
  commitSha: string;
  commitMessage: string;
  imageTag: string;
  logs: string;
  startedAt: string;
  finishedAt: string | null;
  createdAt: string;
}

export interface CronRunRecord {
  id: string;
  appId: string;
  status: 'running' | 'succeeded' | 'failed';
  exitCode: number | null;
  logs: string;
  startedAt: string;
  finishedAt: string | null;
}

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
  publicUrl?: string | null;
}

export interface ManagedDatabaseRecord {
  id: string;
  name: string;
  engine: 'postgres' | 'redis';
  dbName: string;
  username: string;
  parentId: string | null;
  extensions: string[];
  externalEnabled: boolean;
  backupSchedule: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
}

export interface DatabaseConnectionInfo {
  id: string;
  name: string;
  engine: 'postgres' | 'redis';
  host: string;
  port: number;
  dbName: string;
  username: string;
  password: string;
  internalUrl: string;
  externalUrl: string | null;
}

export interface DbBackupRecord {
  id: string;
  databaseId: string;
  filename: string;
  sizeBytes: number;
  status: string;
  createdAt: string;
}

export interface TableColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
}

export interface TableSchemaInfo {
  tableName: string;
  estimatedRows: number;
  totalSizeBytes: number;
  columns: TableColumnInfo[];
}

export interface QueryExecutionResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  durationMs: number;
  command: string;
}

export interface SystemSettings {
  base_domain: string;
  panel_subdomain: string;
  tls_mode: TlsMode;
  acme_email: string;
  ddns_provider: DdnsProvider;
  ddns_domain: string;
  ddns_zone_id: string;
  ddns_proxied: boolean;
  ddns_webhook_url: string;
  ddns_interval_sec: number;
  ddns_last_ip: string;
  ddns_last_status: string;
  ddns_last_error: string;
  ddns_last_synced_at: string;
  auto_expose_discovered: boolean;
  pg_external_host: string;
  pg_external_port: number;
  has_ddns_token: boolean;
  has_ddns_webhook_auth: boolean;
  has_github_pat: boolean;
  has_global_webhook_secret: boolean;
}

export interface CaddyStatus {
  lastSyncAt: string | null;
  lastSyncStatus: 'ok' | 'error' | 'offline' | 'never';
  lastError: string;
  routeCount: number;
  lastConfigJson: string;
}

export interface DdnsRecord {
  id: string;
  provider: string;
  hostname: string;
  appId: string | null;
  lastIp: string;
  lastStatus: string;
  lastError: string;
  lastSyncedAt: string | null;
  enabled: boolean;
}

export interface DashboardData {
  demoMode: boolean;
  health: {
    docker: string;
    postgres: string;
    redis: string;
    caddy: string;
    caddyError: string;
    caddyRouteCount: number;
  };
  counts: {
    totalApps: number;
    runningApps: number;
    discoveredTotal: number;
    discoveredExposed: number;
    databasesTotal: number;
  };
  settings: SystemSettings;
  apps: AppRecord[];
  recentDeployments: DeploymentRecord[];
  auditLogs: Array<{
    id: string;
    actor: string;
    action: string;
    target: string;
    detail: string;
    createdAt: string;
  }>;
}
