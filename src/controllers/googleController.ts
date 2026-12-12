// src/controllers/googleController.ts
import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { signAccessToken, signRefreshToken } from '../utils/jwt';
import { config } from '../config';

/**
 * GET /api/auth/google/callback
 * Passport has already populated req.user by the time this runs.
 * We issue JWTs, then redirect the browser to the frontend
 * with the tokens in the query string.
 */
export const googleCallback = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) {
    res.redirect(`${config.frontendUrl}/login?error=google_auth_failed`);
    return;
  }

  const userId = req.user.id;

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    res.redirect(`${config.frontendUrl}/login?error=user_not_found`);
    return;
  }

  if (!user.isActive) {
    res.redirect(`${config.frontendUrl}/login?error=account_disabled`);
    return;
  }

  const accessToken = signAccessToken({ userId: user.id, role: user.role });
  const refreshToken = signRefreshToken({ userId: user.id, role: user.role });

  // Ship tokens to the frontend via query string — the frontend
  // /auth/callback page reads them, stores them, and redirects to /dashboard.
  const params = new URLSearchParams({ accessToken, refreshToken });
  res.redirect(`${config.frontendUrl}/auth/callback?${params.toString()}`);
};

/**
 * POST /api/auth/google/unlink  (protected)
 * Removes the Google link from the current account — but only if the
 * user has another way to log in (password or phone).
 */
export const unlinkGoogle = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) throw new AppError('User not found', 404);
  if (!user.googleId) {
    throw new AppError('Google is not linked to this account', 400);
  }

  // Prevent lockout
  if (!user.passwordHash && !user.phone) {
    throw new AppError(
      'You must set a password or add a phone number before unlinking Google.',
      400
    );
  }

  await prisma.user.update({
    where: { id: user.id },
    data: { googleId: null },
  });

  res.json({ success: true, message: 'Google account unlinked' });
};