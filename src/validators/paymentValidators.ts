import { z } from 'zod';
import { PaymentProvider } from '@prisma/client';

const phoneRegex = /^(\+?255|0)[67]\d{8}$/;

export const initiatePaymentSchema = z.object({
  body: z.object({
    bookingId: z.string().trim().min(1, 'bookingId is required'),
    provider: z.nativeEnum(PaymentProvider).optional(),
    // Optional — falls back to the user's registered phone
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number')
      .optional(),
  }),
});

export type InitiatePaymentInput = z.infer<typeof initiatePaymentSchema>['body'];