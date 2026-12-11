import { Router } from 'express';
import { z } from 'zod';
import {
  AdminAlreadyInitializedError,
  SetupTokenError,
  type AuthService,
} from '../services/authService';
import {
  createAuthMiddleware,
  SESSION_COOKIE_NAME,
  type AuthenticatedRequest,
} from '../middleware/authMiddleware';
import { recordAuditLog, type SqliteDb } from '../db/sqlite';

const credentialsSchema = z.object({
  username: z.string().min(2).max(64),
  password: z.string().min(8).max(128),
});

const setupSchema = credentialsSchema.extend({
  setupToken: z.string().max(256).optional(),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(128),
});

export function createAuthRoutes(
  authService: AuthService,
  db: SqliteDb,
  isProd: boolean,
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(authService);

  const cookieOpts = (reqSecure: boolean) => ({
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isProd && reqSecure,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: '/',
  });

  router.get('/status', (_req, res) => {
    res.json({
      needsSetup: !authService.hasAdmin(),
      requiresSetupToken: authService.requiresSetupToken(),
    });
  });

  router.post('/setup', (req, res, next) => {
    try {
      const parsed = setupSchema.parse(req.body);
      const { user, token } = authService.setupAdmin(
        parsed.username,
        parsed.password,
        parsed.setupToken,
      );
      recordAuditLog(db, user.username, 'auth.setup', user.username, 'Initial admin created');
      res.cookie(SESSION_COOKIE_NAME, token, cookieOpts(req.secure));
      res.status(201).json({ user, token });
    } catch (err) {
      if (err instanceof AdminAlreadyInitializedError) {
        res.status(409).json({ error: err.message });
        return;
      }
      if (err instanceof SetupTokenError) {
        res.status(403).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  router.post('/login', (req, res, next) => {
    try {
      const parsed = credentialsSchema.parse(req.body);
      const result = authService.login(parsed.username, parsed.password);
      if (!result) {
        res.status(401).json({ error: 'Invalid username or password' });
        return;
      }
      recordAuditLog(db, result.user.username, 'auth.login', result.user.username);
      res.cookie(SESSION_COOKIE_NAME, result.token, cookieOpts(req.secure));
      res.json({ user: result.user, token: result.token });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  router.get('/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const user = req.user ? authService.getUserById(req.user.sub) : null;
    if (!user) {
      res.status(401).json({ error: 'User not found' });
      return;
    }
    res.json({ user });
  });

  router.post('/password', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = changePasswordSchema.parse(req.body);
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      authService.changePassword(req.user.sub, parsed.currentPassword, parsed.newPassword);
      recordAuditLog(db, req.user.username, 'auth.password_change', req.user.username);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
