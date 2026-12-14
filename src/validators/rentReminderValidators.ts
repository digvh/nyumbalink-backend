import { z } from 'zod';

const phoneRegex = /^(\+?255|0)[67]\d{8}$/;

export const registerTenantAgreementSchema = z.object({
  body: z.object({
    listingId: z.string().min(1, 'Property listing is required'),
    unitId: z.string().optional(),
    unitLabel: z.string().trim().max(120).optional(),
    fullName: z.string().trim().min(2, 'Tenant name is required').max(120),
    phone: z
      .string()
      .trim()
      .regex(phoneRegex, 'Enter a valid Tanzanian phone number (e.g. 0712345678)'),
    email: z.string().trim().email('Invalid email').optional().or(z.literal('')),
    preferredLanguage: z.string().trim().min(2).max(30).optional(),
    preferredChannels: z
      .array(z.enum(['IN_APP', 'SMS', 'WHATSAPP', 'EMAIL']))
      .min(1)
      .optional(),
    rentAmount: z.coerce.number().positive('Rent amount must be greater than 0'),
    currency: z.enum(['TZS', 'USD']).optional(),
    durationValue: z.coerce.number().int().min(1).max(3650),
    durationUnit: z.enum(['DAYS', 'MONTHS', 'YEARS']),
    startDate: z.string().min(1, 'Start date is required'),
    timezone: z.string().trim().optional(),
    initialPaymentStatus: z.enum(['PENDING', 'PAID', 'FAILED']).optional(),
    paymentProvider: z
      .enum(['MPESA', 'TIGO_PESA', 'AIRTEL_MONEY', 'CARD', 'AZAMPAY', 'PESAPAL', 'CASH'])
      .optional(),
    notes: z.string().trim().max(500).optional(),
  }),
});

export const recordRentPaymentSchema = z.object({
  body: z.object({
    agreementId: z.string().min(1, 'Rental agreement is required'),
    amount: z.coerce.number().positive('Amount must be greater than 0'),
    durationValue: z.coerce.number().int().min(1).max(3650),
    durationUnit: z.enum(['DAYS', 'MONTHS', 'YEARS']),
    provider: z
      .enum(['MPESA', 'TIGO_PESA', 'AIRTEL_MONEY', 'CARD', 'AZAMPAY', 'PESAPAL', 'CASH'])
      .optional(),
    status: z.enum(['PENDING', 'PAID', 'FAILED', 'REFUNDED']).optional(),
    providerRef: z.string().trim().max(160).optional(),
    paidAt: z.string().optional(),
    notes: z.string().trim().max(500).optional(),
  }),
});

export const updateReminderPrefsSchema = z.object({
  body: z.object({
    mode: z.enum(['AUTO', 'APPROVAL']).optional(),
    channels: z.array(z.enum(['IN_APP', 'SMS', 'WHATSAPP', 'EMAIL'])).min(1).optional(),
    intervalDaysBefore: z.array(z.coerce.number().int().min(-30).max(90)).min(1).optional(),
    tone: z.enum(['FRIENDLY', 'PROFESSIONAL', 'FIRM']).optional(),
    timezone: z.string().trim().optional(),
    defaultLanguage: z.enum(['EN', 'SW', 'BILINGUAL']).optional(),
    sendHourLocal: z.coerce.number().int().min(0).max(23).optional(),
    customTemplateEn: z.string().max(1000).nullable().optional(),
    customTemplateSw: z.string().max(1000).nullable().optional(),
  }),
});

export const editReminderMessageSchema = z.object({
  body: z.object({
    messageBody: z.string().trim().min(5, 'Message cannot be empty').max(1500),
    subject: z.string().trim().max(200).optional(),
  }),
});

export const rescheduleReminderSchema = z.object({
  body: z.object({
    scheduledFor: z.string().min(1, 'New scheduled date/time is required'),
  }),
});

export const regenerateReminderSchema = z.object({
  body: z.object({
    language: z.string().trim().min(2).max(30).optional(),
    tone: z.enum(['FRIENDLY', 'PROFESSIONAL', 'FIRM']).optional(),
  }),
});

export const manualReminderSchema = z.object({
  body: z.object({
    agreementId: z.string().min(1),
    channel: z.enum(['IN_APP', 'SMS', 'WHATSAPP', 'EMAIL']),
    language: z.string().trim().min(2).max(30).optional(),
    tone: z.enum(['FRIENDLY', 'PROFESSIONAL', 'FIRM']).optional(),
    customMessage: z.string().trim().max(1500).optional(),
    scheduledFor: z.string().optional(),
  }),
});
