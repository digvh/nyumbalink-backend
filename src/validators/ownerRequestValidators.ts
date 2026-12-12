// src/validators/ownerRequestValidators.ts
import { z } from 'zod';

const phoneRegex = /^(\+?255|0)[67]\d{8}$/;

export const ownerRequestSchema = z.object({
  body: z.object({
    fullName: z.string().trim().min(2, 'Full name is required').max(80),
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number'),
    idType: z.enum(['NIDA', 'PASSPORT', 'DRIVER_LICENSE', 'VOTER_ID'], {
      errorMap: () => ({ message: 'Choose a valid ID type' }),
    }),
    idNumber: z.string().trim().min(5, 'ID number is required').max(50),
    businessName: z.string().trim().max(120).optional(),
    reason: z
      .string()
      .trim()
      .min(20, 'Tell us a bit more (min 20 characters)')
      .max(1000),
  }),
});

export type OwnerRequestInput = z.infer<typeof ownerRequestSchema>['body'];