// src/config/passport.ts
import passport from 'passport';
import {
  Strategy as GoogleStrategy,
  Profile,
  VerifyCallback,
} from 'passport-google-oauth20';
import { config, serviceStatus } from './index';
import { prisma } from './database';
import { logger } from '../utils/logger';

/**
 * Google OAuth 2.0 strategy with full account linking:
 *   1. Match by googleId      → log in
 *   2. Match by email         → link googleId to that user, log in
 *   3. No match               → create a new user
 */
export const configurePassport = (): void => {
  if (!serviceStatus.google) {
    logger.warn(
      '🔐 Google OAuth not configured (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). ' +
        'Google sign-in will be disabled.'
    );
    return;
  }

  passport.use(
    new GoogleStrategy(
      {
        clientID: config.google.clientId!,
        clientSecret: config.google.clientSecret!,
        callbackURL: config.google.callbackUrl,
        scope: ['openid', 'profile', 'email'],
      },
      async (
        _accessToken: string,
        _refreshToken: string,
        profile: Profile,
        done: VerifyCallback
      ) => {
        try {
          const googleId = profile.id;
          const emailRaw = profile.emails?.[0]?.value;
          const email = emailRaw ? emailRaw.toLowerCase().trim() : null;
          const name =
            profile.displayName || profile.name?.givenName || 'Google User';
          const avatarUrl = profile.photos?.[0]?.value ?? null;

          if (!email) {
            return done(new Error('Google account has no email address'));
          }

          // ---------- 1. Match by googleId ----------
          let user = await prisma.user.findUnique({ where: { googleId } });
          if (user) {
            if (!user.isActive) return done(new Error('Account disabled'));
            return done(null, user);
          }

          // ---------- 2. Match by email — link Google to the existing account ----------
          user = await prisma.user.findUnique({ where: { email } });
          if (user) {
            if (!user.isActive) return done(new Error('Account disabled'));
            user = await prisma.user.update({
              where: { id: user.id },
              data: {
                googleId,
                emailVerified: true,
                avatarUrl: user.avatarUrl ?? avatarUrl,
                name: user.name ?? name,
              },
            });
            logger.info(`🔗 Linked Google to existing user ${user.id}`);
            return done(null, user);
          }

          // ---------- 3. Create a new user ----------
          user = await prisma.user.create({
            data: {
              googleId,
              email,
              emailVerified: true,
              name,
              avatarUrl,
              role: 'GUEST',
            },
          });
          logger.info(`🆕 Created user via Google: ${user.id}`);
          return done(null, user);
        } catch (err) {
          logger.error(`Google strategy error: ${(err as Error).message}`);
          return done(err as Error);
        }
      }
    )
  );

  logger.info('🔐 Google OAuth strategy configured');
};