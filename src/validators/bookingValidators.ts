import { z } from 'zod';

const isoDate = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date (use ISO format)')
  .transform((v) => new Date(v));

export const createBookingSchema = z.object({
  body: z
    .object({
      listingId: z.string().trim().min(1, 'listingId is required'),
      unitId: z.string().trim().optional(),
      checkIn: isoDate,
      checkOut: isoDate,
      guests: z.coerce.number().int().positive().max(200).optional(),
      notes: z.string().trim().max(500).optional(),
    })
    .refine((d) => d.checkOut > d.checkIn, {
      message: 'checkOut must be after checkIn',
      path: ['checkOut'],
    })
    .refine(
      (d) => {
        // Reject past dates (allow today)
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        return d.checkIn >= today;
      },
      { message: 'checkIn cannot be in the past', path: ['checkIn'] }
    ),
});

export const availabilityQuerySchema = z.object({
  query: z
    .object({
      from: isoDate,
      to: isoDate,
    })
    .refine((d) => d.to > d.from, {
      message: '"to" must be after "from"',
      path: ['to'],
    }),
});

export type CreateBookingInput = z.infer<typeof createBookingSchema>['body'];