import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SqliteDb } from '../db/sqlite';
import { resolveSetupTokenValue } from '../config';
import { hashPassword, signJwt, verifyJwt, verifyPassword, type JwtPayload } from '../utils/crypto';

export interface UserInfo {
  id: string;
  username: string;
  role: string;
  createdAt: string;
}

export interface AuthServiceOptions {
  setupToken?: string;
  setupTokenFilePath?: string;
  requireSetupToken?: boolean;
}

export class SetupTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupTokenError';
  }
}

export class AdminAlreadyInitializedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdminAlreadyInitializedError';
  }
}

export class AuthService {
  private activeSetupToken: string | null = null;
  private setupTokenSource: 'env' | 'file' | 'memory' | null = null;
  private readonly setupTokenFilePath: string | null;

  constructor(
    private readonly db: SqliteDb,
    private readonly jwtSecret: string,
    options: AuthServiceOptions = {},
  ) {
    this.setupTokenFilePath = options.setupTokenFilePath || null;

    if (this.hasAdmin()) {
      this.removeSetupTokenFile();
      return;
    }

    const envToken = resolveSetupTokenValue(options.setupToken);
    if (envToken) {
      this.activeSetupToken = envToken;
      this.setupTokenSource = 'env';
      return;
    }

    if (options.requireSetupToken) {
      if (this.setupTokenFilePath) {
        let existingToken = '';
        if (fs.existsSync(this.setupTokenFilePath)) {
          existingToken = fs.readFileSync(this.setupTokenFilePath, 'utf8').trim();
        }
        if (existingToken) {
          this.activeSetupToken = existingToken;
        } else {
          const generated = crypto.randomBytes(24).toString('hex');
          fs.mkdirSync(path.dirname(this.setupTokenFilePath), { recursive: true });
          fs.writeFileSync(this.setupTokenFilePath, `${generated}\n`, {
            encoding: 'utf8',
            mode: 0o600,
          });
          try {
            fs.chmodSync(this.setupTokenFilePath, 0o600);
          } catch {
            // Best-effort on Windows / non-POSIX filesystems
          }
          this.activeSetupToken = generated;
        }
        this.setupTokenSource = 'file';
      } else {
        this.activeSetupToken = crypto.randomBytes(24).toString('hex');
        this.setupTokenSource = 'memory';
      }
    }
  }

  private removeSetupTokenFile(): void {
    if (!this.setupTokenFilePath) return;
    try {
      if (fs.existsSync(this.setupTokenFilePath)) {
        fs.unlinkSync(this.setupTokenFilePath);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  hasAdmin(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number };
    return Number(row.cnt) > 0;
  }

  requiresSetupToken(): boolean {
    return !this.hasAdmin() && Boolean(this.activeSetupToken);
  }

  getSetupTokenSource(): { source: 'env' | 'file' | 'memory' | null; filePath: string | null } {
    return {
      source: this.setupTokenSource,
      filePath: this.setupTokenFilePath,
    };
  }

  verifySetupToken(provided: string | undefined): boolean {
    if (!this.activeSetupToken) return true;
    const candidate = provided?.trim();
    if (!candidate) return false;
    const expectedDigest = crypto.createHash('sha256').update(this.activeSetupToken, 'utf8').digest();
    const providedDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
    return crypto.timingSafeEqual(expectedDigest, providedDigest);
  }

  setupAdmin(username: string, password: string, setupToken?: string): { user: UserInfo; token: string } {
    if (this.hasAdmin()) {
      throw new AdminAlreadyInitializedError('Admin account is already initialized');
    }
    if (this.requiresSetupToken() && !this.verifySetupToken(setupToken)) {
      throw new SetupTokenError('Invalid or missing setup token');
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

    this.activeSetupToken = null;
    this.removeSetupTokenFile();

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
