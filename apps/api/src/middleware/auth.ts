import { Request, Response, NextFunction, RequestHandler } from 'express';
import { AppError } from './errors';
import { verifyAccess } from '../auth/tokens';
import { hasPermission, Permission } from '../rbac/permissions';
import { audit } from '../audit';

export const authenticate: RequestHandler = (req, _res, next) => {
  const h = req.header('authorization');
  if (!h?.startsWith('Bearer ')) return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
  try { req.user = verifyAccess(h.slice(7)); next(); }
  catch { next(new AppError(401, 'INVALID_TOKEN', 'Invalid or expired token')); }
};

export const requirePermission = (perm: Permission): RequestHandler => async (req, _res, next) => {
  if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
  if (!hasPermission(req.user.role, perm)) {
    await audit(req, { action: 'access_denied', resourceType: 'permission', outcome: 'denied', metadata: { required: perm, path: req.path } });
    return next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
  }
  next();
};

// Express 4 does not catch rejected promises; wrap async handlers.
export const ah = (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { fn(req, res, next).catch(next); };

export const requireAnyPermission = (...perms: Permission[]): RequestHandler => async (req, _res, next) => {
  if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required'));
  if (!perms.some((p) => hasPermission(req.user!.role, p))) {
    await audit(req, { action: 'access_denied', resourceType: 'permission', outcome: 'denied', metadata: { required: perms, path: req.path } });
    return next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
  }
  next();
};

export const requireAuth = authenticate;
