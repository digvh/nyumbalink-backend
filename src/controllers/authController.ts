import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import {
  normalizeTanzaniaPhone,
  isValidTanzaniaPhone,
  generateOtp,
} from '../utils/helpers';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../utils/jwt';
import { sendSms } from '../services/smsService';
import { logger } from '../utils/logger';

const OTP_TTL_MINUTES = 10;

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

const issueTokens = (userId: string, role: string) => ({
  accessToken: signAccessToken({ userId, role }),
  refreshToken: signRefreshToken({ userId, role }),
});

const buildUserResponse = (user: {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
  role: string;
  avatarUrl: string | null;
  phoneVerified: boolean;
  idVerificationStatus: string;
}) => ({
  id: user.id,
  phone: user.phone,
  name: user.name,
  email: user.email,
  role: user.role,
  avatarUrl: user.avatarUrl,
  phoneVerified: user.phoneVerified,
  idVerificationStatus: user.idVerificationStatus,
});

const deliverOtp = async (phone: string, code: string): Promise<void> => {
  const message = `NyumbaLink verification code: ${code}. Valid for ${OTP_TTL_MINUTES} minutes. Never share this code.`;
  const sent = await sendSms(phone, message);
  if (!sent) {
    logger.warn(`📱 [OTP for ${phone}] → ${code}`);
  }
};

const createAndSendOtp = async (phone: string): Promise<void> => {
  await prisma.otpCode.updateMany({
    where: { phone, used: false },
    data: { used: true },
  });

  const code = generateOtp();
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

  await prisma.otpCode.create({ data: { phone, code, expiresAt } });
  await deliverOtp(phone, code);
};

// ------------------------------------------------------------------
// Controllers
// ------------------------------------------------------------------

/**
 * POST /api/auth/register
 */
export const register = async (req: Request, res: Response): Promise<void> => {
  const { phone: rawPhone, name, email } = req.body as {
    phone: string;
    name: string;
    email?: string;
  };

  const phone = normalizeTanzaniaPhone(rawPhone);
  if (!isValidTanzaniaPhone(phone)) {
    throw new AppError('Invalid Tanzanian phone number', 400);
  }

  const existing = await prisma.user.findUnique({ where: { phone } });
  if (existing) {
    throw new AppError('This phone number is already registered. Please log in.', 409);
  }

  const user = await prisma.user.create({
    data: {
      phone,
      name,
      email: email && email.length > 0 ? email : null,
      role: 'GUEST',
    },
  });

  await createAndSendOtp(phone);

  res.status(201).json({
    success: true,
    message: 'Registration successful. Enter the OTP sent to your phone.',
    data: {
      phone: user.phone,
      otpExpiresInMinutes: OTP_TTL_MINUTES,
      otpDeliveryNote:
        'If you do not receive an SMS, check the server console — SMS delivery is coming soon.',
    },
  });
};

/**
 * POST /api/auth/verify-otp
 */
export const verifyOtp = async (req: Request, res: Response): Promise<void> => {
  const { phone: rawPhone, code } = req.body as { phone: string; code: string };

  const phone = normalizeTanzaniaPhone(rawPhone);

  const record = await prisma.otpCode.findFirst({
    where: { phone, code, used: false },
    orderBy: { createdAt: 'desc' },
  });

  if (!record) {
    throw new AppError('Invalid or already-used OTP', 400);
  }

  if (record.expiresAt < new Date()) {
    throw new AppError('OTP has expired. Please request a new one.', 400);
  }

  await prisma.otpCode.update({
    where: { id: record.id },
    data: { used: true },
  });

  let user = await prisma.user.findUnique({ where: { phone } });
  if (!user) {
    user = await prisma.user.create({
      data: { phone, role: 'GUEST', phoneVerified: true },
    });
  } else if (!user.phoneVerified) {
    user = await prisma.user.update({
      where: { id: user.id },
      data: { phoneVerified: true },
    });
  }

  if (!user.isActive) {
    throw new AppError('This account is disabled', 403);
  }

  const tokens = issueTokens(user.id, user.role);

  res.json({
    success: true,
    message: 'Login successful',
    data: {
      user: buildUserResponse(user),
      ...tokens,
    },
  });
};

/**
 * POST /api/auth/login
 */
export const login = async (req: Request, res: Response): Promise<void> => {
  const { phone: rawPhone } = req.body as { phone: string };

  const phone = normalizeTanzaniaPhone(rawPhone);

  const user = await prisma.user.findUnique({ where: { phone } });
  if (!user) {
    throw new AppError('No account with this phone number. Please register.', 404);
  }
  if (!user.isActive) {
    throw new AppError('This account is disabled', 403);
  }

  await createAndSendOtp(phone);

  res.json({
    success: true,
    message: 'OTP sent to your phone',
    data: {
      phone,
      otpExpiresInMinutes: OTP_TTL_MINUTES,
      otpDeliveryNote:
        'If you do not receive an SMS, check the server console — SMS delivery is coming soon.',
    },
  });
};

/**
 * POST /api/auth/resend-otp
 */
export const resendOtp = async (req: Request, res: Response): Promise<void> => {
  const { phone: rawPhone } = req.body as { phone: string };

  const phone = normalizeTanzaniaPhone(rawPhone);

  const recent = await prisma.otpCode.findFirst({
    where: { phone },
    orderBy: { createdAt: 'desc' },
  });

  if (recent && Date.now() - recent.createdAt.getTime() < 30_000) {
    const wait = Math.ceil(
      (30_000 - (Date.now() - recent.createdAt.getTime())) / 1000
    );
    throw new AppError(`Please wait ${wait}s before requesting another code.`, 429);
  }

  await createAndSendOtp(phone);

  res.json({
    success: true,
    message: 'New OTP sent',
    data: { phone, otpExpiresInMinutes: OTP_TTL_MINUTES },
  });
};

/**
 * GET /api/auth/me  (protected)
 */
export const me = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) throw new AppError('User not found', 404);

  res.json({
    success: true,
    data: { user: buildUserResponse(user) },
  });
};

/**
 * POST /api/auth/refresh
 */
export const refresh = async (req: Request, res: Response): Promise<void> => {
  const { refreshToken } = req.body as { refreshToken: string };

  let payload;
  try {
    payload = verifyRefreshToken(refreshToken);
  } catch {
    throw new AppError('Invalid or expired refresh token', 401);
  }

  const user = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!user || !user.isActive) {
    throw new AppError('User not found or inactive', 401);
  }

  const tokens = issueTokens(user.id, user.role);

  res.json({
    success: true,
    data: tokens,
  });
};

/**
 * POST /api/auth/become-owner  (protected)
 * Upgrades the current user from GUEST → OWNER.
 * OWNER and ADMIN users get a 400 (already an owner).
 */
export const becomeOwner = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  if (req.user.role === 'OWNER' || req.user.role === 'ADMIN') {
    throw new AppError('You are already an owner', 400);
  }

  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { role: 'OWNER' },
  });

  res.json({
    success: true,
    message: 'You are now an owner. You can create listings.',
    data: { user: buildUserResponse(user) },
  });
};