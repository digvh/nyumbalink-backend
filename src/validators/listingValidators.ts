import { z } from 'zod';
import { ListingCategory, Currency } from '@prisma/client';

export const createListingSchema = z.object({
  body: z.object({
    title: z.string().trim().min(5, 'Title must be at least 5 characters').max(150),
    description: z.string().trim().min(20, 'Description must be at least 20 characters').max(5000),
    category: z.nativeEnum(ListingCategory, {
      errorMap: () => ({
        message:
          'Category must be one of: HOTEL, LODGE, SELF_CONTAINED_ROOM, RESTAURANT, BAR, LAND',
      }),
    }),
    price: z.coerce.number().positive('Price must be greater than 0'),
    currency: z.nativeEnum(Currency).optional(),
    priceUnit: z.string().trim().min(1).max(20).optional(),
    region: z.string().trim().min(2).max(80),
    city: z.string().trim().min(2).max(80),
    address: z.string().trim().max(255).optional(),
    latitude: z.coerce.number().min(-90).max(90).optional(),
    longitude: z.coerce.number().min(-180).max(180).optional(),
    amenities: z.array(z.string().trim().min(1)).max(50).optional(),
    bedrooms: z.coerce.number().int().min(0).max(50).optional(),
    bathrooms: z.coerce.number().int().min(0).max(50).optional(),
    maxGuests: z.coerce.number().int().min(1).max(200).optional(),
  }),
});

export const updateListingSchema = z.object({
  body: z.object({
    title: z.string().trim().min(5).max(150).optional(),
    description: z.string().trim().min(20).max(5000).optional(),
    category: z.nativeEnum(ListingCategory).optional(),
    price: z.coerce.number().positive().optional(),
    currency: z.nativeEnum(Currency).optional(),
    priceUnit: z.string().trim().min(1).max(20).optional(),
    region: z.string().trim().min(2).max(80).optional(),
    city: z.string().trim().min(2).max(80).optional(),
    address: z.string().trim().max(255).optional(),
    latitude: z.coerce.number().min(-90).max(90).optional(),
    longitude: z.coerce.number().min(-180).max(180).optional(),
    amenities: z.array(z.string().trim().min(1)).max(50).optional(),
    bedrooms: z.coerce.number().int().min(0).max(50).optional(),
    bathrooms: z.coerce.number().int().min(0).max(50).optional(),
    maxGuests: z.coerce.number().int().min(1).max(200).optional(),
    isActive: z.boolean().optional(),
  }),
});

export type CreateListingInput = z.infer<typeof createListingSchema>['body'];
export type UpdateListingInput = z.infer<typeof updateListingSchema>['body'];