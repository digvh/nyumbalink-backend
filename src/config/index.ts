import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const required = (key: string, fallback?: string): string => {
  const value = process.env[key] ?? fallback;
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

const optional = (key: string): string | undefined => {
  const v = process.env[key];
  return v && v.trim().length > 0 ? v.trim() : undefined;
};

const port = parseInt(process.env.PORT ?? '5000', 10);
const nodeEnv = process.env.NODE_ENV ?? 'development';

const jwtSecret = required('JWT_SECRET', 'dev-jwt-secret-change-me');
const jwtRefreshSecret = required('JWT_REFRESH_SECRET', 'dev-refresh-secret-change-me');
const sessionSecret = optional('SESSION_SECRET') ?? 'dev-session-secret-change-me';

if (nodeEnv === 'production') {
  if (
    jwtSecret === 'dev-jwt-secret-change-me' ||
    jwtRefreshSecret === 'dev-refresh-secret-change-me'
  ) {
    throw new Error('Production boot blocked: JWT_SECRET and JWT_REFRESH_SECRET must be set to strong secrets.');
  }
}

export const config = {
  env: nodeEnv,
  port,
  frontendUrl: (process.env.FRONTEND_URL ?? 'http://localhost:3000').replace(/\/+$/, ''),
  backendUrl: (process.env.BACKEND_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
  corsOrigins: optional('CORS_ORIGINS'),

  databaseUrl: required('DATABASE_URL'),

  jwt: {
    secret: jwtSecret,
    expiresIn: process.env.JWT_EXPIRES_IN ?? '7d',
    refreshSecret: jwtRefreshSecret,
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN ?? '30d',
  },

  upload: {
    maxMb: parseInt(process.env.UPLOAD_MAX_MB ?? '5', 10),
    maxFiles: parseInt(process.env.UPLOAD_MAX_FILES ?? '10', 10),
    localDir: path.resolve(process.cwd(), 'uploads', 'listings'),
    publicPath: '/uploads/listings',
  },

  cloudinary: {
    cloudName: optional('CLOUDINARY_CLOUD_NAME'),
    apiKey: optional('CLOUDINARY_API_KEY'),
    apiSecret: optional('CLOUDINARY_API_SECRET'),
  },

  mpesa: {
    consumerKey: optional('MPESA_CONSUMER_KEY'),
    consumerSecret: optional('MPESA_CONSUMER_SECRET'),
    shortcode: optional('MPESA_SHORTCODE'),
    passkey: optional('MPESA_PASSKEY'),
    env: process.env.MPESA_ENV ?? 'sandbox',
    callbackUrl: optional('MPESA_CALLBACK_URL'),
    webhookSecret: optional('MPESA_WEBHOOK_SECRET'),
  },

   africastalking: {
    username: optional('AT_USERNAME'),
    apiKey: optional('AT_API_KEY'),
    senderId: optional('AT_SENDER_ID'),
  },

  google: {
    clientId: optional('GOOGLE_CLIENT_ID'),
    clientSecret: optional('GOOGLE_CLIENT_SECRET'),
    callbackUrl:
      optional('GOOGLE_CALLBACK_URL') ??
      `http://localhost:${port}/api/auth/google/callback`,
    sessionSecret,
  },

  gemini: {
    apiKey: optional('GEMINI_API_KEY'),
    model: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
  },

  openai: {
    apiKey: optional('OPENAI_API_KEY'),
    model: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  },

  deepseek: {
    apiKey: optional('DEEPSEEK_API_KEY'),
    model: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
  },

  claude: {
    apiKey: optional('ANTHROPIC_API_KEY'),
    model: process.env.ANTHROPIC_MODEL ?? 'claude-3-5-haiku-latest',
  },

  azampay: {
    appName: optional('AZAMPAY_APP_NAME'),
    clientId: optional('AZAMPAY_CLIENT_ID'),
    clientSecret: optional('AZAMPAY_CLIENT_SECRET'),
    webhookSecret: optional('AZAMPAY_WEBHOOK_SECRET'),
  },

  pesapal: {
    consumerKey: optional('PESAPAL_CONSUMER_KEY'),
    consumerSecret: optional('PESAPAL_CONSUMER_SECRET'),
    ipnId: optional('PESAPAL_IPN_ID'),
    callbackUrl: optional('PESAPAL_CALLBACK_URL'),
  },

  routing: {
    orsApiKey: optional('ORS_API_KEY'),
  },

  whatsapp: {
    accessToken: optional('WHATSAPP_ACCESS_TOKEN'),
    phoneNumberId: optional('WHATSAPP_PHONE_NUMBER_ID'),
    verifyToken: optional('WHATSAPP_VERIFY_TOKEN'),
  },

  email: {
    resendApiKey: optional('RESEND_API_KEY'),
    from: optional('EMAIL_FROM') ?? 'NyumbaLink <reminders@nyumbalink.co.tz>',
  },

  rentScheduler: {
    pollMs: parseInt(process.env.RENT_REMINDER_POLL_MS ?? '60000', 10),
    cronSecret: optional('CRON_SECRET'),
    deliveryWebhookSecret: optional('DELIVERY_WEBHOOK_SECRET'),
  },
} as const;

/**
 * Which paid third-party services are configured?
 */
export const serviceStatus = {
  cloudinary: Boolean(
    config.cloudinary.cloudName &&
      config.cloudinary.apiKey &&
      config.cloudinary.apiSecret
  ),
  mpesa: Boolean(
    config.mpesa.consumerKey &&
      config.mpesa.consumerSecret &&
      config.mpesa.shortcode &&
      config.mpesa.passkey
  ),
  azampay: Boolean(
    config.azampay.appName &&
      config.azampay.clientId &&
      config.azampay.clientSecret
  ),
  pesapal: Boolean(
    config.pesapal.consumerKey && config.pesapal.consumerSecret
  ),
  gemini: Boolean(config.gemini.apiKey),
  openai: Boolean(config.openai.apiKey),
  deepseek: Boolean(config.deepseek.apiKey),
  claude: Boolean(config.claude.apiKey),
  sms: Boolean(config.africastalking.username && config.africastalking.apiKey),
  whatsapp: Boolean(config.whatsapp.accessToken && config.whatsapp.phoneNumberId),
  email: Boolean(config.email.resendApiKey),
  google: Boolean(config.google.clientId && config.google.clientSecret),
} as const;

export const isProduction = config.env === 'production';
export const isDevelopment = config.env === 'development';

export const storageMode: 'cloudinary' | 'local' = serviceStatus.cloudinary
  ? 'cloudinary'
  : 'local';