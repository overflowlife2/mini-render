import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from './schema.sql';

export type SqliteDb = DatabaseSync;

export function openDatabase(dbFilePath: string): SqliteDb {
  if (dbFilePath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbFilePath), { recursive: true });
  }
  const db = new DatabaseSync(dbFilePath);
  if (dbFilePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  return db;
}

export function recordAuditLog(
  db: SqliteDb,
  actor: string,
  action: string,
  target: string,
  detail = '',
): void {
  const id = cryptoRandomId();
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO audit_logs (id, actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, actor, action, target, detail, now);
}

function cryptoRandomId(): string {
  // Node 24 global crypto.randomUUID
  return globalThis.crypto.randomUUID();
}
