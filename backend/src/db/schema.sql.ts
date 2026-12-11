export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  service_type TEXT NOT NULL DEFAULT 'web',
  source_type TEXT NOT NULL DEFAULT 'git',
  repo_url TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT 'main',
  dockerfile_path TEXT NOT NULL DEFAULT 'Dockerfile',
  build_context TEXT NOT NULL DEFAULT '.',
  docker_image TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 3000,
  subdomain TEXT NOT NULL DEFAULT '',
  custom_domains TEXT NOT NULL DEFAULT '[]',
  healthcheck_path TEXT NOT NULL DEFAULT '',
  memory_limit_mb INTEGER NOT NULL DEFAULT 512,
  cpu_limit REAL NOT NULL DEFAULT 1.0,
  cron_schedule TEXT NOT NULL DEFAULT '',
  cron_enabled INTEGER NOT NULL DEFAULT 1,
  auto_deploy INTEGER NOT NULL DEFAULT 1,
  auto_poll_interval_sec INTEGER NOT NULL DEFAULT 0,
  webhook_secret_enc TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'stopped',
  current_container_id TEXT NOT NULL DEFAULT '',
  current_image_tag TEXT NOT NULL DEFAULT '',
  last_commit_sha TEXT NOT NULL DEFAULT '',
  last_deployed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS env_vars (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  UNIQUE(app_id, key)
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  commit_sha TEXT NOT NULL DEFAULT '',
  commit_message TEXT NOT NULL DEFAULT '',
  image_tag TEXT NOT NULL DEFAULT '',
  logs TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deployments_app_created ON deployments(app_id, created_at DESC);

CREATE TABLE IF NOT EXISTS discovered_containers (
  container_id TEXT PRIMARY KEY,
  container_name TEXT NOT NULL,
  image TEXT NOT NULL,
  state TEXT NOT NULL,
  detected_ports TEXT NOT NULL DEFAULT '[]',
  target_port INTEGER NOT NULL DEFAULT 0,
  exposed INTEGER NOT NULL DEFAULT 0,
  subdomain TEXT NOT NULL DEFAULT '',
  custom_domains TEXT NOT NULL DEFAULT '[]',
  labels TEXT NOT NULL DEFAULT '{}',
  managed_by_app_id TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS managed_databases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  db_name TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE,
  encrypted_password TEXT NOT NULL,
  parent_id TEXT,
  extensions TEXT NOT NULL DEFAULT '[]',
  external_enabled INTEGER NOT NULL DEFAULT 0,
  backup_schedule TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS db_backups (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES managed_databases(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ddns_records (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  hostname TEXT NOT NULL UNIQUE,
  app_id TEXT,
  last_ip TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT NOT NULL DEFAULT '',
  last_synced_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS cron_runs (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  exit_code INTEGER,
  logs TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_cron_runs_app_started ON cron_runs(app_id, started_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
`;
