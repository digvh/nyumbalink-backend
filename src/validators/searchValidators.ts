import { z } from 'zod';
import { ListingCategory, Currency } from '@prisma/client';

const numberFromQuery = (schema: z.ZodNumber) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : Number(v)))
    .pipe(schema.optional());

export const searchQuerySchema = z.object({
  query: z.object({
    q: z.string().trim().optional(),
    category: z.nativeEnum(ListingCategory).optional(),
    region: z.string().trim().optional(),
    city: z.string().trim().optional(),

    minPrice: numberFromQuery(z.number().nonnegative()),
    maxPrice: numberFromQuery(z.number().nonnegative()),
    currency: z.nativeEnum(Currency).optional(),

    bedrooms: numberFromQuery(z.number().int().nonnegative()),
    bathrooms: numberFromQuery(z.number().int().nonnegative()),
    maxGuests: numberFromQuery(z.number().int().positive()),

    // Geo — for sorting by distance & optional radius filter (km)
    lat: numberFromQuery(z.number().min(-90).max(90)),
    lng: numberFromQuery(z.number().min(-180).max(180)),
    radiusKm: numberFromQuery(z.number().positive().max(1000)),

    sortBy: z
      .enum(['newest', 'oldest', 'price_asc', 'price_desc', 'rating', 'distance'])
      .optional(),

    page: numberFromQuery(z.number().int().positive()),
    limit: numberFromQuery(z.number().int().positive().max(50)),

    isVerified: z
      .string()
      .optional()
      .transform((v) => v === 'true'),
  }),
});

export const nearbyQuerySchema = z.object({
  query: z.object({
    lat: z
      .string()
      .transform((v) => Number(v))
      .pipe(z.number().min(-90).max(90)),
    lng: z
      .string()
      .transform((v) => Number(v))
      .pipe(z.number().min(-180).max(180)),
    radius: z
      .string()
      .optional()
      .transform((v) => (v === undefined ? 10 : Number(v)))
      .pipe(z.number().positive().max(500)),
    category: z.nativeEnum(ListingCategory).optional(),
    limit: z
      .string()
      .optional()
      .transform((v) => (v === undefined ? 20 : Number(v)))
      .pipe(z.number().int().positive().max(50)),
  }),
});

export type SearchQuery = z.infer<typeof searchQuerySchema>['query'];
export type NearbyQuery = z.infer<typeof nearbyQuerySchema>['query'];