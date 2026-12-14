import { z } from 'zod';

// Tanzania phone: accepts 07XXXXXXXX, 2557XXXXXXXX, +2557XXXXXXXX
const phoneRegex = /^(\+?255|0)[67]\d{8}$/;

export const registerSchema = z.object({
  body: z.object({
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number (e.g. 0712345678)'),
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    email: z.string().trim().email('Invalid email').optional().or(z.literal('')),
  }),
});

export const requestOtpSchema = z.object({
  body: z.object({
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number'),
  }),
});

export const verifyOtpSchema = z.object({
  body: z.object({
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number'),
    code: z.string().trim().length(6, 'OTP must be 6 digits'),
  }),
});

export const refreshTokenSchema = z.object({
  body: z.object({
    refreshToken: z.string().min(10, 'Refresh token required'),
  }),
});

export const updateProfileSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80).optional(),
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number (e.g. 0712345678)')
      .optional(),
    email: z.string().trim().email('Invalid email').optional().or(z.literal('')),
    avatarUrl: z.string().trim().url('Invalid avatar URL').optional().or(z.literal('')),
    preferredLanguage: z.enum(['en', 'sw']).optional(),
    preferredCurrency: z.enum(['TZS', 'USD']).optional(),
    preferredAiProvider: z.enum(['AUTO', 'GEMINI', 'OPENAI', 'DEEPSEEK', 'CLAUDE', 'BUILTIN']).optional(),
  }),
});

export type RegisterInput = z.infer<typeof registerSchema>['body'];
export type RequestOtpInput = z.infer<typeof requestOtpSchema>['body'];
export type VerifyOtpInput = z.infer<typeof verifyOtpSchema>['body'];
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>['body'];