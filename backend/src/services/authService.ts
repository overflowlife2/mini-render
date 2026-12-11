import crypto from 'node:crypto';
import type { SqliteDb } from '../db/sqlite';
import { hashPassword, signJwt, verifyJwt, verifyPassword, type JwtPayload } from '../utils/crypto';

export interface UserInfo {
  id: string;
  username: string;
  role: string;
  createdAt: string;
}

export class AuthService {
  constructor(
    private readonly db: SqliteDb,
    private readonly jwtSecret: string,
  ) {}

  hasAdmin(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
    return Number(row.cnt) > 0;
  }

  setupAdmin(username: string, password: string): { user: UserInfo; token: string } {
    if (this.hasAdmin()) {
      throw new Error('Admin account is already initialized');
    }
    const cleanUser = username.trim();
    if (cleanUser.length < 2 || cleanUser.length > 64) {
      throw new Error('Username must be between 2 and 64 characters');
    }
    if (password.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = hashPassword(password);

    this.db
      .prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, cleanUser, passwordHash, 'admin', now);

    const user: UserInfo = { id, username: cleanUser, role: 'admin', createdAt: now };
    const token = signJwt({ sub: id, username: cleanUser, role: 'admin' }, this.jwtSecret);
    return { user, token };
  }

  login(username: string, password: string): { user: UserInfo; token: string } | null {
    const row = this.db
      .prepare('SELECT id, username, password_hash, role, created_at FROM users WHERE username = ?')
      .get(username.trim()) as
      | { id: string; username: string; password_hash: string; role: string; created_at: string }
      | undefined;

    if (!row) return null;
    if (!verifyPassword(password, row.password_hash)) return null;

    const user: UserInfo = {
      id: row.id,
      username: row.username,
      role: row.role,
      createdAt: row.created_at,
    };
    const token = signJwt({ sub: row.id, username: row.username, role: row.role }, this.jwtSecret);
    return { user, token };
  }

  verifyToken(token: string): JwtPayload | null {
    return verifyJwt(token, this.jwtSecret);
  }

  getUserById(id: string): UserInfo | null {
    const row = this.db
      .prepare('SELECT id, username, role, created_at FROM users WHERE id = ?')
      .get(id) as
      | { id: string; username: string; role: string; created_at: string }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      role: row.role,
      createdAt: row.created_at,
    };
  }

  changePassword(userId: string, currentPassword: string, newPassword: string): void {
    if (newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters');
    }
    const row = this.db
      .prepare('SELECT password_hash FROM users WHERE id = ?')
      .get(userId) as { password_hash: string } | undefined;
    if (!row) {
      throw new Error('User not found');
    }
    if (!verifyPassword(currentPassword, row.password_hash)) {
      throw new Error('Current password is incorrect');
    }
    const nextHash = hashPassword(newPassword);
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(nextHash, userId);
  }
}
