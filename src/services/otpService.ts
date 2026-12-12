// src/services/otpService.ts
import { prisma } from '../config/database';
import { generateOtp } from '../utils/helpers';
import { sendSms } from './smsService';
import { logger } from '../utils/logger';

export const OTP_TTL_MINUTES = 10;

/**
 * Invalidate old unused codes for this phone, generate a fresh 6-digit
 * code, save it, and attempt SMS delivery. If SMS isn't configured yet
 * (Africa's Talking keys missing), the code is logged to the console —
 * that's the "coming soon" fallback so the app stays fully testable.
 */
export const createAndSendOtp = async (phone: string): Promise<void> => {
  await prisma.otpCode.updateMany({
    where: { phone, used: false },
    data: { used: true },
  });

  const code = generateOtp();
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

  await prisma.otpCode.create({ data: { phone, code, expiresAt } });

  const message = `NyumbaLink verification code: ${code}. Valid for ${OTP_TTL_MINUTES} minutes. Never share this code.`;
  const sent = await sendSms(phone, message);
  if (!sent) {
    logger.warn(`📱 [OTP for ${phone}] → ${code}`);
  }
};