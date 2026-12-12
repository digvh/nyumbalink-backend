// src/validators/passwordValidators.ts
import { z } from 'zod';

const phoneRegex = /^(\+?255|0)[67]\d{8}$/;

export const passwordRegisterSchema = z.object({
  body: z.object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number (e.g. 0712345678)'),
    email: z.string().trim().email('Invalid email'),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128, 'Password is too long')
      .regex(/[a-z]/, 'Password must contain a lowercase letter')
      .regex(/[A-Z]/, 'Password must contain an uppercase letter')
      .regex(/[0-9]/, 'Password must contain a number'),
  }),
});

export const passwordLoginSchema = z.object({
  body: z.object({
    identifier: z
      .string()
      .trim()
      .min(1, 'Email or phone number is required'),
    password: z.string().min(1, 'Password is required'),
  }),
});

export const setPasswordSchema = z.object({
  body: z.object({
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128)
      .regex(/[a-z]/, 'Password must contain a lowercase letter')
      .regex(/[A-Z]/, 'Password must contain an uppercase letter')
      .regex(/[0-9]/, 'Password must contain a number'),
  }),
});

export const changePasswordSchema = z.object({
  body: z.object({
    currentPassword: z.string().optional(),
    newPassword: z
      .string()
      .min(8, 'New password must be at least 8 characters')
      .max(128, 'Password is too long')
      .regex(/[a-z]/, 'New password must contain a lowercase letter')
      .regex(/[A-Z]/, 'New password must contain an uppercase letter')
      .regex(/[0-9]/, 'New password must contain a number'),
  }),
});

export type PasswordRegisterInput = z.infer<typeof passwordRegisterSchema>['body'];
export type PasswordLoginInput = z.infer<typeof passwordLoginSchema>['body'];