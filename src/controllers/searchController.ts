import { Request, Response } from 'express';
import { Prisma, ListingCategory, Currency } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { searchQuerySchema, nearbyQuerySchema } from '../validators/searchValidators';
import { geocodePlace, reverseGeocodeCoords, suggestTanzaniaPlaces } from '../services/routingService';

// ------------------------------------------------------------------
// Haversine SQL helper
// 6371 = Earth radius in km
// LEAST/GREATEST clamp protects acos() from floating-point drift
// ------------------------------------------------------------------
const haversineSql = (
  lat: number,
  lng: number
): Prisma.Sql => Prisma.sql`
  6371 * acos(
    LEAST(1.0, GREATEST(-1.0,
      cos(radians(${lat})) * cos(radians(latitude)) *
      cos(radians(longitude) - radians(${lng})) +
      sin(radians(${lat})) * sin(radians(latitude))
    ))
  )
`;

// ------------------------------------------------------------------
// GET /api/search
// ------------------------------------------------------------------
export const searchListings = async (req: Request, res: Response): Promise<void> => {
  const parsed = searchQuerySchema.safeParse({ query: req.query });
  if (!parsed.success) {
    throw new AppError(parsed.error.errors[0]?.message ?? 'Invalid query', 400);
  }

  const {
    q,
    category,
    region,
    city,
    minPrice,
    maxPrice,
    currency,
    bedrooms,
    bathrooms,
    maxGuests,
    lat,
    lng,
    radiusKm,
    sortBy = 'newest',
    page = 1,
    limit = 12,
    isVerified,
  } = parsed.data.query;

  const skip = (page - 1) * limit;

  // Build the WHERE clause
  const where: Prisma.ListingWhereInput = { isActive: true };

  if (category) where.category = category;
  if (region) where.region = { equals: region, mode: 'insensitive' };
  if (city) where.city = { equals: city, mode: 'insensitive' };
  if (currency) where.currency = currency;
  if (isVerified) where.isVerified = true;

  if (minPrice !== undefined || maxPrice !== undefined) {
    const price: Prisma.DecimalFilter = {};
    if (minPrice !== undefined) price.gte = new Prisma.Decimal(minPrice);
    if (maxPrice !== undefined) price.lte = new Prisma.Decimal(maxPrice);
    where.price = price;
  }

  if (bedrooms !== undefined) where.bedrooms = { gte: bedrooms };
  if (bathrooms !== undefined) where.bathrooms = { gte: bathrooms };
  if (maxGuests !== undefined) where.maxGuests = { gte: maxGuests };

  if (q) {
    where.OR = [
      { title: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
      { city: { contains: q, mode: 'insensitive' } },
      { region: { contains: q, mode: 'insensitive' } },
      { address: { contains: q, mode: 'insensitive' } },
    ];
  }

  // If sorting by distance but no lat/lng, fall back to newest
  const wantsDistance = sortBy === 'distance' && lat !== undefined && lng !== undefined;

  // ------------------------------------------------------------------
  // Distance mode — raw SQL for ordering + distance column
  // ------------------------------------------------------------------
  if (wantsDistance) {
    const distanceExpr = haversineSql(lat, lng);

    // Build the filtered subset with Prisma first (safer), then sort via raw
    const allMatches = await prisma.listing.findMany({
      where: {
        ...where,
        latitude: { not: null },
        longitude: { not: null },
      },
      select: { id: true },
    });

    const ids = allMatches.map((l) => l.id);

    if (ids.length === 0) {
      res.json({
        success: true,
        data: {
          listings: [],
          pagination: { page, limit, total: 0, totalPages: 1 },
          center: { lat, lng },
        },
      });
      return;
    }

    const idList = Prisma.join(ids);

    let rows: Array<{ id: string; distance_km: number }> = [];
    let totalMatches = ids.length;
    let withinRadius = true;

    if (radiusKm !== undefined) {
      const countRows = await prisma.$queryRaw<Array<{ cnt: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS cnt
        FROM "Listing"
        WHERE id IN (${idList})
          AND ${distanceExpr} <= ${radiusKm}
      `);
      const withinCount = Number(countRows[0]?.cnt ?? 0);

      if (withinCount > 0) {
        totalMatches = withinCount;
        rows = await prisma.$queryRaw<
          Array<{ id: string; distance_km: number }>
        >(Prisma.sql`
          SELECT id, ${distanceExpr} AS distance_km
          FROM "Listing"
          WHERE id IN (${idList})
            AND ${distanceExpr} <= ${radiusKm}
          ORDER BY distance_km ASC
          LIMIT ${limit} OFFSET ${skip}
        `);
      } else {
        withinRadius = false;
        rows = await prisma.$queryRaw<
          Array<{ id: string; distance_km: number }>
        >(Prisma.sql`
          SELECT id, ${distanceExpr} AS distance_km
          FROM "Listing"
          WHERE id IN (${idList})
          ORDER BY distance_km ASC
          LIMIT ${limit} OFFSET ${skip}
        `);
      }
    } else {
      rows = await prisma.$queryRaw<
        Array<{ id: string; distance_km: number }>
      >(Prisma.sql`
        SELECT id, ${distanceExpr} AS distance_km
        FROM "Listing"
        WHERE id IN (${idList})
        ORDER BY distance_km ASC
        LIMIT ${limit} OFFSET ${skip}
      `);
    }

    const rowIds = rows.map((r) => r.id);
    const distanceMap = new Map(rows.map((r) => [r.id, Number(r.distance_km)]));

    const listings = await prisma.listing.findMany({
      where: { id: { in: rowIds } },
      include: {
        photos: { orderBy: { order: 'asc' }, take: 1 },
        owner: { select: { id: true, name: true, avatarUrl: true } },
      },
    });

    // Preserve distance ordering
    const ordered = rowIds
      .map((id) => listings.find((l) => l.id === id))
      .filter((l): l is NonNullable<typeof l> => Boolean(l));

    const nearestDistanceKm =
      rows.length > 0 ? Number(Number(rows[0].distance_km).toFixed(2)) : null;

    res.json({
      success: true,
      data: {
        listings: ordered.map((l) => ({
          ...l,
          price: Number(l.price),
          distanceKm: Number(distanceMap.get(l.id)?.toFixed(2) ?? 0),
        })),
        pagination: {
          page,
          limit,
          total: totalMatches,
          totalPages: Math.max(1, Math.ceil(totalMatches / limit)),
        },
        center: { lat, lng },
        ...(radiusKm !== undefined ? { radiusKm, withinRadius, nearestDistanceKm } : {}),
      },
    });
    return;
  }

  // ------------------------------------------------------------------
  // Normal mode — Prisma-only
  // ------------------------------------------------------------------
  const sortMap: Record<string, Prisma.ListingOrderByWithRelationInput> = {
    newest: { createdAt: 'desc' },
    oldest: { createdAt: 'asc' },
    price_asc: { price: 'asc' },
    price_desc: { price: 'desc' },
    rating: { averageRating: 'desc' },
  };
  const orderBy = sortMap[sortBy] ?? sortMap.newest;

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
      listings: listings.map((l) => ({ ...l, price: Number(l.price) })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    },
  });
};

// ------------------------------------------------------------------
// GET /api/search/nearby?lat=&lng=&radius=
// ------------------------------------------------------------------
export const nearbyListings = async (req: Request, res: Response): Promise<void> => {
  const parsed = nearbyQuerySchema.safeParse({ query: req.query });
  if (!parsed.success) {
    throw new AppError(parsed.error.errors[0]?.message ?? 'Invalid query', 400);
  }

  const { lat, lng, radius, category, limit } = parsed.data.query;

  const distanceExpr = haversineSql(lat, lng);

  const categoryFilter = category
    ? Prisma.sql`AND category = ${category}::"ListingCategory"`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<
    Array<{ id: string; distance_km: number }>
  >(Prisma.sql`
    SELECT id, ${distanceExpr} AS distance_km
    FROM "Listing"
    WHERE "isActive" = true
      AND latitude IS NOT NULL
      AND longitude IS NOT NULL
      ${categoryFilter}
      AND ${distanceExpr} <= ${radius}
    ORDER BY distance_km ASC
    LIMIT ${limit}
  `);

  if (rows.length === 0) {
    res.json({
      success: true,
      data: {
        listings: [],
        center: { lat, lng },
        radiusKm: radius,
      },
    });
    return;
  }

  const ids = rows.map((r) => r.id);
  const distanceMap = new Map(rows.map((r) => [r.id, Number(r.distance_km)]));

  const listings = await prisma.listing.findMany({
    where: { id: { in: ids } },
    include: {
      photos: { orderBy: { order: 'asc' }, take: 1 },
      owner: { select: { id: true, name: true, avatarUrl: true } },
    },
  });

  const ordered = ids
    .map((id) => listings.find((l) => l.id === id))
    .filter((l): l is NonNullable<typeof l> => Boolean(l));

  res.json({
    success: true,
    data: {
      listings: ordered.map((l) => ({
        ...l,
        price: Number(l.price),
        distanceKm: Number(distanceMap.get(l.id)?.toFixed(2) ?? 0),
      })),
      center: { lat, lng },
      radiusKm: radius,
    },
  });
};

// ------------------------------------------------------------------
// GET /api/search/regions
// Aggregate stats per region — used for the homepage "Browse by region"
// ------------------------------------------------------------------
export const regionStats = async (_req: Request, res: Response): Promise<void> => {
  const rows = await prisma.$queryRaw<
    Array<{
      region: string;
      listings: bigint;
      minPrice: string | null;
      maxPrice: string | null;
      avgRating: number | null;
    }>
  >(Prisma.sql`
    SELECT
      region,
      COUNT(*)::bigint          AS listings,
      MIN(price)::text          AS "minPrice",
      MAX(price)::text          AS "maxPrice",
      AVG("averageRating")      AS "avgRating"
    FROM "Listing"
    WHERE "isActive" = true
    GROUP BY region
    ORDER BY listings DESC
  `);

  res.json({
    success: true,
    data: {
      regions: rows.map((r) => ({
        region: r.region,
        listings: Number(r.listings),
        minPrice: r.minPrice ? Number(r.minPrice) : null,
        maxPrice: r.maxPrice ? Number(r.maxPrice) : null,
        avgRating: r.avgRating ? Number(r.avgRating.toFixed(2)) : 0,
      })),
    },
  });
};

// ------------------------------------------------------------------
// GET /api/search/categories
// Listing counts per category — for filter sidebar
// ------------------------------------------------------------------
export const categoryStats = async (_req: Request, res: Response): Promise<void> => {
  const rows = await prisma.listing.groupBy({
    by: ['category'],
    where: { isActive: true },
    _count: { _all: true },
  });

  const allCategories: ListingCategory[] = [
    'HOTEL',
    'LODGE',
    'SELF_CONTAINED_ROOM',
    'RESTAURANT',
    'BAR',
    'LAND',
  ];

  const countMap = new Map(rows.map((r) => [r.category, r._count._all]));

  res.json({
    success: true,
    data: {
      categories: allCategories.map((c) => ({
        category: c,
        count: countMap.get(c) ?? 0,
      })),
    },
  });
};

// ------------------------------------------------------------------
// GET /api/search/places?q=...&city=...
// ------------------------------------------------------------------
export const placeSuggestions = async (req: Request, res: Response): Promise<void> => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const city = typeof req.query.city === 'string' ? req.query.city.trim() : undefined;

  if (!q || q.length < 2) {
    res.json({ success: true, data: { places: [] } });
    return;
  }

  const [places, listings] = await Promise.all([
    suggestTanzaniaPlaces(q, city),
    prisma.listing.findMany({
      where: {
        isActive: true,
        latitude: { not: null },
        longitude: { not: null },
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { address: { contains: q, mode: 'insensitive' } },
          { city: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: { title: true, city: true, latitude: true, longitude: true },
      take: 3,
    }),
  ]);

  const listingPlaces = listings
    .filter((l) => l.latitude != null && l.longitude != null)
    .map((l) => ({
      label: `${l.title} (${l.city})`,
      lat: l.latitude as number,
      lng: l.longitude as number,
      source: 'listing' as const,
    }));

  res.json({
    success: true,
    data: { places: [...listingPlaces, ...places].slice(0, 8) },
  });
};

// ------------------------------------------------------------------
// GET /api/search/geocode?q=...&city=...
// ------------------------------------------------------------------
export const geocodeLocation = async (req: Request, res: Response): Promise<void> => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const city = typeof req.query.city === 'string' ? req.query.city.trim() : 'Tanzania';

  if (!q || q.length < 2) {
    throw new AppError('Location query q (at least 2 characters) is required', 400);
  }

  const found = await geocodePlace(q, city);
  if (!found) {
    throw new AppError('Could not locate that place in Tanzania. Try adding the city or clicking on the map.', 404);
  }

  const reverse = await reverseGeocodeCoords(found.lat, found.lng);

  res.json({
    success: true,
    data: {
      lat: found.lat,
      lng: found.lng,
      displayName: found.name,
      region: reverse.region,
      city: reverse.city ?? (city !== 'Tanzania' ? city : undefined),
      address: reverse.address ?? found.name,
    },
  });
};

// ------------------------------------------------------------------
// GET /api/search/reverse-geocode?lat=...&lng=...
// ------------------------------------------------------------------
export const reverseGeocodeLocation = async (req: Request, res: Response): Promise<void> => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new AppError('Valid lat and lng query parameters are required', 400);
  }

  const info = await reverseGeocodeCoords(lat, lng);
  res.json({
    success: true,
    data: {
      lat,
      lng,
      ...info,
    },
  });
};

// ------------------------------------------------------------------
// GET /api/search/stats  (real live platform counts)
// ------------------------------------------------------------------
export const publicPlatformStats = async (_req: Request, res: Response): Promise<void> => {
  const [properties, verifiedOwners, cityRows] = await Promise.all([
    prisma.listing.count({ where: { isActive: true } }),
    prisma.user.count({ where: { isActive: true, idVerificationStatus: 'VERIFIED' } }),
    prisma.listing.findMany({
      where: { isActive: true },
      distinct: ['city'],
      select: { city: true },
    }),
  ]);

  res.json({
    success: true,
    data: {
      properties,
      verifiedOwners,
      cities: cityRows.length,
    },
  });
};

// Keep TS happy about unused import in some configs
void Currency;