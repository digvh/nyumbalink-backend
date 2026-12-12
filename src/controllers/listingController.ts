import { Request, Response } from 'express';
import { Prisma, Listing } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import type { CreateListingInput, UpdateListingInput } from '../validators/listingValidators';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/** Serialize a Prisma Listing so Decimal → number for JSON. */
const serializeListing = (listing: Listing & { photos?: unknown[]; owner?: unknown }) => ({
  ...listing,
  price: Number(listing.price),
});

const parsePagination = (q: Record<string, unknown>) => {
  const page = Math.max(1, parseInt(String(q.page ?? '1'), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(q.limit ?? '12'), 10) || 12));
  return { page, limit, skip: (page - 1) * limit };
};

// ------------------------------------------------------------------
// Controllers
// ------------------------------------------------------------------

/**
 * POST /api/listings  (OWNER / ADMIN)
 */
export const createListing = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const data = req.body as CreateListingInput;

  const listing = await prisma.listing.create({
    data: {
      ownerId: req.user.id,
      title: data.title,
      description: data.description,
      category: data.category,
      price: new Prisma.Decimal(data.price),
      currency: data.currency ?? 'TZS',
      priceUnit: data.priceUnit ?? 'night',
      region: data.region,
      city: data.city,
      address: data.address,
      latitude: data.latitude,
      longitude: data.longitude,
      amenities: data.amenities ?? [],
      bedrooms: data.bedrooms,
      bathrooms: data.bathrooms,
      maxGuests: data.maxGuests,
    },
    include: { photos: true },
  });

  res.status(201).json({
    success: true,
    message: 'Listing created',
    data: { listing: serializeListing(listing) },
  });
};

/**
 * GET /api/listings  (public)
 * Query params:
 *   category, region, city, minPrice, maxPrice, bedrooms, bathrooms,
 *   maxGuests, search, sortBy (newest|oldest|price_asc|price_desc|rating),
 *   page, limit
 */
export const listListings = async (req: Request, res: Response): Promise<void> => {
  const q = req.query as Record<string, string | undefined>;
  const { page, limit, skip } = parsePagination(q);

  const where: Prisma.ListingWhereInput = { isActive: true };

  if (q.category) where.category = q.category as Prisma.ListingWhereInput['category'];
  if (q.region) where.region = { equals: q.region, mode: 'insensitive' };
  if (q.city) where.city = { equals: q.city, mode: 'insensitive' };

  if (q.minPrice || q.maxPrice) {
    const price: Prisma.DecimalFilter = {};
    if (q.minPrice) price.gte = new Prisma.Decimal(q.minPrice);
    if (q.maxPrice) price.lte = new Prisma.Decimal(q.maxPrice);
    where.price = price;
  }

  if (q.bedrooms) where.bedrooms = { gte: parseInt(q.bedrooms, 10) };
  if (q.bathrooms) where.bathrooms = { gte: parseInt(q.bathrooms, 10) };
  if (q.maxGuests) where.maxGuests = { gte: parseInt(q.maxGuests, 10) };

  if (q.search) {
    where.OR = [
      { title: { contains: q.search, mode: 'insensitive' } },
      { description: { contains: q.search, mode: 'insensitive' } },
      { city: { contains: q.search, mode: 'insensitive' } },
    ];
  }

  const sortMap: Record<string, Prisma.ListingOrderByWithRelationInput> = {
    newest: { createdAt: 'desc' },
    oldest: { createdAt: 'asc' },
    price_asc: { price: 'asc' },
    price_desc: { price: 'desc' },
    rating: { averageRating: 'desc' },
  };
  const orderBy = sortMap[q.sortBy ?? 'newest'] ?? sortMap.newest;

  const [total, listings] = await Promise.all([
    prisma.listing.count({ where }),
    prisma.listing.findMany({
      where,
      orderBy,
      skip,
      take: limit,
      include: {
        photos: { orderBy: { order: 'asc' }, take: 1 },
        owner: { select: { id: true, name: true, avatarUrl: true } },
      },
    }),
  ]);

  res.json({
    success: true,
    data: {
      listings: listings.map(serializeListing),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    },
  });
};

/**
 * GET /api/listings/my  (OWNER / ADMIN)
 */
export const myListings = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const listings = await prisma.listing.findMany({
    where: { ownerId: req.user.id },
    orderBy: { createdAt: 'desc' },
    include: { photos: { orderBy: { order: 'asc' } } },
  });

  res.json({
    success: true,
    data: { listings: listings.map(serializeListing) },
  });
};

/**
 * GET /api/listings/:id  (public)
 * Also increments the view count.
 */
export const getListing = async (req: Request, res: Response): Promise<void> => {
  const listing = await prisma.listing.findUnique({
    where: { id: req.params.id },
    include: {
      photos: { orderBy: { order: 'asc' } },
      units: { orderBy: [{ floorNumber: 'asc' }, { unitNumber: 'asc' }] },
      owner: {
        select: { id: true, name: true, avatarUrl: true, phoneVerified: true },
      },
    },
  });

  if (!listing) throw new AppError('Listing not found', 404);

  // Fire-and-forget view counter
  void prisma.listing
    .update({
      where: { id: listing.id },
      data: { viewCount: { increment: 1 } },
    })
    .catch(() => undefined);

  res.json({
    success: true,
    data: {
      listing: {
        ...serializeListing(listing),
        units: listing.units.map((u) => ({ ...u, price: Number(u.price) })),
      },
    },
  });
};

/**
 * PUT /api/listings/:id  (owner or admin)
 */
export const updateListing = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const existing = await prisma.listing.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Listing not found', 404);

  if (existing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('You can only edit your own listings', 403);
  }

  const data = req.body as UpdateListingInput;

  const updated = await prisma.listing.update({
    where: { id: existing.id },
    data: {
      ...(data.title !== undefined && { title: data.title }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.category !== undefined && { category: data.category }),
      ...(data.price !== undefined && { price: new Prisma.Decimal(data.price) }),
      ...(data.currency !== undefined && { currency: data.currency }),
      ...(data.priceUnit !== undefined && { priceUnit: data.priceUnit }),
      ...(data.region !== undefined && { region: data.region }),
      ...(data.city !== undefined && { city: data.city }),
      ...(data.address !== undefined && { address: data.address }),
      ...(data.latitude !== undefined && { latitude: data.latitude }),
      ...(data.longitude !== undefined && { longitude: data.longitude }),
      ...(data.amenities !== undefined && { amenities: data.amenities }),
      ...(data.bedrooms !== undefined && { bedrooms: data.bedrooms }),
      ...(data.bathrooms !== undefined && { bathrooms: data.bathrooms }),
      ...(data.maxGuests !== undefined && { maxGuests: data.maxGuests }),
      ...(data.isActive !== undefined && { isActive: data.isActive }),
    },
    include: { photos: true },
  });

  res.json({
    success: true,
    message: 'Listing updated',
    data: { listing: serializeListing(updated) },
  });
};

/**
 * DELETE /api/listings/:id  (owner or admin)
 */
export const deleteListing = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const existing = await prisma.listing.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new AppError('Listing not found', 404);

  if (existing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('You can only delete your own listings', 403);
  }

  await prisma.listing.delete({ where: { id: existing.id } });

  res.json({ success: true, message: 'Listing deleted' });
};