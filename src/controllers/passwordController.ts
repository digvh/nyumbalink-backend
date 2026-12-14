// src/controllers/passwordController.ts
import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { signAccessToken, signRefreshToken } from '../utils/jwt';
import { revokeUserTokens } from '../middleware/auth';
import {
  normalizeTanzaniaPhone,
  isValidTanzaniaPhone,
} from '../utils/helpers';
import { createAndSendOtp, OTP_TTL_MINUTES } from '../services/otpService';
import type {
  PasswordRegisterInput,
  PasswordLoginInput,
} from '../validators/passwordValidators';

const BCRYPT_ROUNDS = 12;

const issueTokens = (userId: string, role: string) => ({
  accessToken: signAccessToken({ userId, role }),
  refreshToken: signRefreshToken({ userId, role }),
});

const buildUserResponse = (user: {
  id: string;
  phone: string | null;
  name: string | null;
  email: string | null;
  role: string;
  avatarUrl: string | null;
  phoneVerified: boolean;
  idVerificationStatus: string;
  preferredLanguage?: string;
  preferredCurrency?: string;
  preferredAiProvider?: string;
}) => ({
  id: user.id,
  phone: user.phone,
  name: user.name,
  email: user.email,
  role: user.role,
  avatarUrl: user.avatarUrl,
  phoneVerified: user.phoneVerified,
  idVerificationStatus: user.idVerificationStatus,
  preferredLanguage: user.preferredLanguage ?? 'sw',
  preferredCurrency: user.preferredCurrency ?? 'TZS',
  preferredAiProvider: user.preferredAiProvider ?? 'AUTO',
});

// ------------------------------------------------------------------
// POST /api/auth/register-password
// Registers with name + phone + email + password.
// Immediately sends an OTP for 2FA verification. Tokens are NOT returned
// yet — the client must call /api/auth/verify-otp next.
// ------------------------------------------------------------------
export const registerWithPassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  const {
    name,
    phone: rawPhone,
    email,
    password,
  } = req.body as PasswordRegisterInput;

  const normalizedEmail = email.toLowerCase().trim();
  const normalizedPhone = normalizeTanzaniaPhone(rawPhone);

  if (!isValidTanzaniaPhone(normalizedPhone)) {
    throw new AppError('Invalid Tanzanian phone number', 400);
  }

  const emailTaken = await prisma.user.findUnique({
    where: { email: normalizedEmail },
  });
  if (emailTaken) {
    throw new AppError(
      'An account with this email already exists. Please log in.',
      409
    );
  }

  const phoneTaken = await prisma.user.findUnique({
    where: { phone: normalizedPhone },
  });
  if (phoneTaken) {
    throw new AppError('This phone number is already registered.', 409);
  }

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  const user = await prisma.user.create({
    data: {
      name,
      phone: normalizedPhone,
      email: normalizedEmail,
      passwordHash,
      role: 'GUEST',
      emailVerified: true,
      phoneVerified: false,
    },
  });

  // Send OTP for 2FA
  await createAndSendOtp(normalizedPhone);

  res.status(201).json({
    success: true,
    message:
      'Account created. Enter the 6-digit verification code sent to your phone.',
    data: {
      phone: user.phone,
      otpExpiresInMinutes: OTP_TTL_MINUTES,
      otpDeliveryNote:
        'If you do not receive an SMS, check the server console — SMS delivery is coming soon.',
    },
  });
};

// ------------------------------------------------------------------
// POST /api/auth/login-password
// Accepts either an email OR a phone number as "identifier".
// ------------------------------------------------------------------
export const loginWithPassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  const { identifier, password } = req.body as PasswordLoginInput;

  const trimmed = identifier.trim();
  const looksLikeEmail = trimmed.includes('@');

  let user = null;

  if (looksLikeEmail) {
    user = await prisma.user.findUnique({
      where: { email: trimmed.toLowerCase() },
    });
  } else {
    const normalizedPhone = normalizeTanzaniaPhone(trimmed);
    if (isValidTanzaniaPhone(normalizedPhone)) {
      user = await prisma.user.findUnique({
        where: { phone: normalizedPhone },
      });
    }
  }

  // Same generic message for "not found" and "wrong password" —
  // prevents account enumeration.
  if (!user || !user.passwordHash) {
    throw new AppError('Invalid email/phone or password', 401);
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw new AppError('Invalid email/phone or password', 401);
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

// ------------------------------------------------------------------
// POST /api/auth/set-password  (protected)
// ------------------------------------------------------------------
export const setPassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { password } = req.body as { password: string };
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { passwordHash },
  });

  res.json({
    success: true,
    message: 'Password set. You can now log in with email/phone and password.',
    data: { user: buildUserResponse(user) },
  });
};

// ------------------------------------------------------------------
// PUT /api/auth/change-password  (protected)
// ------------------------------------------------------------------
export const changePassword = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { currentPassword, newPassword } = req.body as {
    currentPassword?: string;
    newPassword: string;
  };

  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) throw new AppError('User not found', 404);

  if (user.passwordHash) {
    if (!currentPassword) {
      throw new AppError('Current password is required', 400);
    }
    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) {
      throw new AppError('Current password is incorrect', 400);
    }
  }

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash },
  });
  revokeUserTokens(user.id);

  res.json({
    success: true,
    message: 'Password updated successfully.',
  });
};

// ------------------------------------------------------------------
// GET /api/auth/linked-methods
// ------------------------------------------------------------------
export const linkedMethods = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: {
      phone: true,
      phoneVerified: true,
      email: true,
      passwordHash: true,
      googleId: true,
    },
  });
  if (!user) throw new AppError('User not found', 404);

  res.json({
    success: true,
    data: {
      phone: Boolean(user.phone && user.phoneVerified),
      email: Boolean(user.email),
      password: Boolean(user.passwordHash),
      google: Boolean(user.googleId),
      emailAddress: user.email,
      phoneNumber: user.phone,
    },
  });
};