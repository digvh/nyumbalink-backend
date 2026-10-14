import { serviceStatus } from '../config';
import { logger } from '../utils/logger';

/**
 * Send an SMS via Africa's Talking.
 * If not configured, logs the message and returns false — the app
 * continues to work, and in development you can read OTPs from
 * the console.
 */
export const sendSms = async (phone: string, message: string): Promise<boolean> => {
  if (!serviceStatus.sms) {
    logger.warn(`[SMS COMING SOON] → ${phone}: ${message}`);
    return false;
  }
  // Real implementation lands in Session 8
  logger.warn(`[SMS not yet implemented] → ${phone}: ${message}`);
  return false;
};