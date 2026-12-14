import rateLimit from 'express-rate-limit';

/**
 * Global API rate limiter (protects against general flooding / scraping).
 * Skips health-check pings so UptimeRobot never gets throttled.
 */
export const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 150,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path.startsWith('/health'),
  message: {
    success: false,
    message: 'Too many requests, please slow down and try again shortly.',
  },
});

/**
 * Strict limiter for login, registration, OTP verification, and password reset.
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
  },
});

/**
 * Per-IP limiter for Ask Nyumba AI chat (prevents guestSessionId rotation bypass).
 */
export const aiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many AI assistant requests. Please wait a few minutes before asking again.',
  },
});
