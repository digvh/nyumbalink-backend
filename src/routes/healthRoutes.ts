import crypto from 'crypto';
import { Router } from 'express';
import { prisma } from '../config/database';
import { config } from '../config';
import { asyncHandler } from '../middleware/errorHandler';
import { dispatchDueReminders } from '../services/rentReminderService';

export const healthRouter = Router();

/**
 * Lightweight keep-alive ping (zero DB query) for UptimeRobot / cron-job.org.
 */
healthRouter.get('/ping', (_req, res) => {
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    uptime: Math.round(process.uptime()),
  });
});

healthRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    let dbStatus: 'connected' | 'disconnected' = 'disconnected';
    try {
      await prisma.$queryRaw`SELECT 1`;
      dbStatus = 'connected';
    } catch {
      dbStatus = 'disconnected';
    }

    res.json({
      success: true,
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: Math.round(process.uptime()),
      database: dbStatus,
    });
  })
);

/**
 * Secret-protected external cron endpoint to sweep due rent reminders even after restarts.
 */
healthRouter.post(
  '/cron',
  asyncHandler(async (req, res) => {
    const secret = config.rentScheduler.cronSecret;
    if (!secret) {
      res.status(503).json({ success: false, message: 'CRON_SECRET is not configured' });
      return;
    }

    const provided = String(req.headers['x-cron-secret'] ?? req.query.secret ?? '');
    const a = Buffer.from(provided);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ success: false, message: 'Invalid cron secret' });
      return;
    }

    const summary = await dispatchDueReminders();
    res.json({ success: true, data: summary });
  })
);
