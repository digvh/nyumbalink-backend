import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import session from 'express-session';
import passport from 'passport';
import path from 'path';
import { config, isDevelopment, isProduction } from './config';
import { configurePassport } from './config/passport';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { apiLimiter } from './middleware/rateLimiters';
import { apiRouter } from './routes';
export const createApp = (): Application => {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  const extraOrigins = (config.corsOrigins ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const allowedOrigins = Array.from(
    new Set([
      config.frontendUrl,
      'https://nyumba-link-xi.vercel.app',
      ...extraOrigins,
      ...(!isProduction ? ['http://localhost:3000', 'http://localhost:3001'] : []),
    ])
  );

  app.use(
    cors({
      origin: allowedOrigins,
      credentials: true,
    })
  );

    app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Tiny session store — used only by Passport during the OAuth handshake.
  // Authentication state for the app lives in JWTs, not this session.
  app.use(
    session({
      secret: config.google.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        secure: !isDevelopment, // HTTPS only in production
        httpOnly: true,
        maxAge: 10 * 60 * 1000, // 10 minutes — enough for OAuth flow
        sameSite: 'lax',
      },
    })
  );

  configurePassport();
  app.use(passport.initialize());

  if (isDevelopment) {
    app.use(morgan('dev'));
  }

  app.use(
    '/uploads',
    express.static(path.resolve(process.cwd(), 'uploads'), {
      maxAge: '7d',
      fallthrough: true,
    })
  );

  app.get('/', (_req, res) => {
    res.json({
      success: true,
      message: 'NyumbaLink API',
      version: '1.0.0',
      endpoints: {
        health: '/api/health',
        services: '/api/services',
        auth: {
          register: 'POST /api/auth/register',
          verifyOtp: 'POST /api/auth/verify-otp',
          login: 'POST /api/auth/login',
          resendOtp: 'POST /api/auth/resend-otp',
          refresh: 'POST /api/auth/refresh',
          me: 'GET /api/auth/me',
          becomeOwner: 'POST /api/auth/become-owner',
        },
        listings: {
          list: 'GET /api/listings',
          create: 'POST /api/listings',
          my: 'GET /api/listings/my',
          detail: 'GET /api/listings/:id',
          update: 'PUT /api/listings/:id',
          delete: 'DELETE /api/listings/:id',
          availability: 'GET /api/listings/:id/availability',
          reviews: 'GET /api/listings/:id/reviews',
          uploadPhotos: 'POST /api/listings/:id/photos',
          deletePhoto: 'DELETE /api/listings/:id/photos/:photoId',
          reorderPhotos: 'PUT /api/listings/:id/photos/reorder',
        },
        search: {
          main: 'GET /api/search',
          nearby: 'GET /api/search/nearby',
          regions: 'GET /api/search/regions',
          categories: 'GET /api/search/categories',
        },
        bookings: {
          create: 'POST /api/bookings',
          my: 'GET /api/bookings',
          owner: 'GET /api/bookings/owner',
          detail: 'GET /api/bookings/:id',
          confirm: 'PUT /api/bookings/:id/confirm',
          complete: 'PUT /api/bookings/:id/complete',
          cancel: 'PUT /api/bookings/:id/cancel',
        },
        payments: {
          initiateMpesa: 'POST /api/payments/mpesa/initiate',
          mpesaCallback: 'POST /api/payments/mpesa/callback',
          simulate: 'POST /api/payments/mpesa/simulate (dev only)',
          my: 'GET /api/payments/my',
          forBooking: 'GET /api/payments/:bookingId',
        },
        reviews: {
          create: 'POST /api/reviews',
          my: 'GET /api/reviews/my',
          update: 'PUT /api/reviews/:id',
          delete: 'DELETE /api/reviews/:id',
          reply: 'POST /api/reviews/:id/reply',
        },
        notifications: {
          list: 'GET /api/notifications',
          markRead: 'PUT /api/notifications/:id/read',
          markAllRead: 'PUT /api/notifications/read-all',
          deleteOne: 'DELETE /api/notifications/:id',
          clearAll: 'DELETE /api/notifications',
        },
        messages: {
          send: 'POST /api/messages',
          conversations: 'GET /api/messages/conversations',
          unreadCount: 'GET /api/messages/unread/count',
          whatsapp: 'GET /api/messages/whatsapp/:userId',
          conversation: 'GET /api/messages/:userId',
          markRead: 'PUT /api/messages/:userId/read',
        },
        socket: {
          path: '/socket.io',
          auth: 'handshake.auth.token = <accessToken>',
          events: {
            toServer: ['typing:start', 'typing:stop'],
            toClient: ['message:new', 'message:read', 'typing:start', 'typing:stop', 'presence:update'],
          },
        },
      },
    });
  });

  app.use('/api', apiLimiter, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};