import { Request, Response, NextFunction } from 'express';
import { Role } from '@prisma/client';
import { verifyAccessToken } from '../utils/jwt';
import { AppError } from './errorHandler';
import { prisma } from '../config/database';

// Tracks UNIX epoch seconds before which a user's tokens are invalid (on password change/reset)
const revokedBeforeSec = new Map<string, number>();

export const revokeUserTokens = (userId: string): void => {
  revokedBeforeSec.set(userId, Math.floor(Date.now() / 1000));
};

export const requireAuth = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw new AppError('Authentication required', 401);
    }

    const token = header.slice('Bearer '.length).trim();
    const payload = verifyAccessToken(token) as { userId: string; role: string; iat?: number };

    const revokedAt = revokedBeforeSec.get(payload.userId);
    if (revokedAt && payload.iat && payload.iat < revokedAt) {
      throw new AppError('Session invalidated after password change. Please log in again.', 401);
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { id: true, phone: true, role: true, isActive: true },
    });

    if (!user || !user.isActive) {
      throw new AppError('User not found or inactive', 401);
    }

    req.user = { id: user.id, role: user.role, phone: user.phone };
    next();
  } catch (error) {
    if (error instanceof AppError) return next(error);
    next(new AppError('Invalid or expired token', 401));
  }
};
/**
 * Role gate — use after requireAuth.
 * Example: router.post('/admin/x', requireAuth, requireRole('ADMIN'), handler)
 */
export const requireRole =
  (...allowed: Role[]) =>
  (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) return next(new AppError('Authentication required', 401));
    // SUPER_ADMIN inherits ADMIN privileges automatically
    const effectiveAllowed = allowed.includes('ADMIN') && !allowed.includes('SUPER_ADMIN')
      ? [...allowed, 'SUPER_ADMIN' as Role]
      : allowed;
    if (!effectiveAllowed.includes(req.user.role)) {
      return next(new AppError('Insufficient permissions', 403));
    }
    next();
  };