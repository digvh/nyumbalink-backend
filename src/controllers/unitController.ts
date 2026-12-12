import { Request, Response } from 'express';
import { UnitStatus } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';

const serializeUnit = (u: any) => ({
  ...u,
  price: Number(u.price),
});

export const listListingUnits = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const units = await prisma.buildingUnit.findMany({
    where: { listingId: id },
    orderBy: [{ floorNumber: 'asc' }, { unitNumber: 'asc' }],
  });
  res.json({
    success: true,
    data: { units: units.map(serializeUnit) },
  });
};

export const createListingUnit = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { id } = req.params;

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) throw new AppError('Listing not found', 404);
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  if (listing.ownerId !== req.user.id && !isAdmin) {
    throw new AppError('Only the property owner or admin can add rooms/units', 403);
  }

  const {
    floorNumber = 0,
    unitNumber,
    label,
    viewType = 'CITY',
    price,
    bedrooms = 1,
    bathrooms = 1,
    areaSqm,
    hasElevator = false,
    hasBalcony = false,
    hasAc = true,
    amenities = [],
    panoramaUrl,
    status = 'AVAILABLE',
  } = req.body as {
    floorNumber?: number;
    unitNumber: string;
    label?: string;
    viewType?: string;
    price?: number;
    bedrooms?: number;
    bathrooms?: number;
    areaSqm?: number;
    hasElevator?: boolean;
    hasBalcony?: boolean;
    hasAc?: boolean;
    amenities?: string[];
    panoramaUrl?: string;
    status?: UnitStatus;
  };

  if (!unitNumber || !unitNumber.trim()) {
    throw new AppError('unitNumber is required (e.g. 101 or Room A)', 400);
  }

  const unit = await prisma.buildingUnit.create({
    data: {
      listingId: listing.id,
      floorNumber: Number(floorNumber) || 0,
      unitNumber: unitNumber.trim(),
      label: label?.trim() || null,
      viewType: viewType.toUpperCase(),
      price: price != null ? Number(price) : Number(listing.price),
      currency: listing.currency,
      bedrooms: Number(bedrooms) || 1,
      bathrooms: Number(bathrooms) || 1,
      areaSqm: areaSqm != null ? Number(areaSqm) : null,
      hasElevator: Boolean(hasElevator),
      hasBalcony: Boolean(hasBalcony),
      hasAc: Boolean(hasAc),
      amenities,
      panoramaUrl: panoramaUrl?.trim() || null,
      status,
    },
  });

  // Update listing.totalFloors if needed
  if (unit.floorNumber + 1 > listing.totalFloors) {
    await prisma.listing.update({
      where: { id: listing.id },
      data: { totalFloors: unit.floorNumber + 1 },
    });
  }

  res.status(201).json({
    success: true,
    message: 'Room / unit added to building',
    data: { unit: serializeUnit(unit) },
  });
};

export const generateBuildingLayout = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { id } = req.params;
  const { floors = 3, unitsPerFloor = 4, hasElevator = false } = req.body as {
    floors?: number;
    unitsPerFloor?: number;
    hasElevator?: boolean;
  };

  const listing = await prisma.listing.findUnique({ where: { id } });
  if (!listing) throw new AppError('Listing not found', 404);
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  if (listing.ownerId !== req.user.id && !isAdmin) {
    throw new AppError('Forbidden', 403);
  }

  const clampedFloors = Math.min(12, Math.max(1, Number(floors)));
  const clampedUnits = Math.min(8, Math.max(1, Number(unitsPerFloor)));
  const views = ['SEA', 'MOUNTAIN', 'GARDEN', 'CITY'];
  const basePrice = Number(listing.price);

  const created: any[] = [];
  for (let f = 0; f < clampedFloors; f++) {
    for (let u = 1; u <= clampedUnits; u++) {
      const unitNumber = f === 0 ? `G0${u}` : `${f}0${u}`;
      const viewType = views[(f + u) % views.length];
      const floorPremium = Math.round(basePrice * (f * 0.06));
      const unit = await prisma.buildingUnit.upsert({
        where: {
          listingId_floorNumber_unitNumber: {
            listingId: listing.id,
            floorNumber: f,
            unitNumber,
          },
        },
        update: {},
        create: {
          listingId: listing.id,
          floorNumber: f,
          unitNumber,
          label:
            listing.category === 'SELF_CONTAINED_ROOM'
              ? `Self-Contained Unit ${unitNumber}`
              : `${viewType.charAt(0) + viewType.slice(1).toLowerCase()} View Room ${unitNumber}`,
          viewType,
          price: basePrice + floorPremium,
          currency: listing.currency,
          bedrooms: listing.bedrooms ?? 1,
          bathrooms: listing.bathrooms ?? 1,
          hasElevator: Boolean(hasElevator || f >= 3),
          hasBalcony: f > 0,
          hasAc: true,
          amenities: listing.amenities ?? ['WiFi', 'AC', 'Security'],
          status: 'AVAILABLE',
        },
      });
      created.push(serializeUnit(unit));
    }
  }

  await prisma.listing.update({
    where: { id: listing.id },
    data: { totalFloors: clampedFloors },
  });

  res.status(201).json({
    success: true,
    message: `Generated ${clampedFloors} floors × ${clampedUnits} rooms`,
    data: { units: created },
  });
};

export const updateListingUnit = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { unitId } = req.params;

  const existing = await prisma.buildingUnit.findUnique({
    where: { id: unitId },
    include: { listing: { select: { ownerId: true } } },
  });
  if (!existing) throw new AppError('Unit not found', 404);
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  if (existing.listing.ownerId !== req.user.id && !isAdmin) {
    throw new AppError('Forbidden', 403);
  }

  const { status, price, label, viewType, hasBalcony, hasAc, hasElevator } = req.body as {
    status?: UnitStatus;
    price?: number;
    label?: string;
    viewType?: string;
    hasBalcony?: boolean;
    hasAc?: boolean;
    hasElevator?: boolean;
  };

  const updated = await prisma.buildingUnit.update({
    where: { id: unitId },
    data: {
      ...(status !== undefined && { status }),
      ...(price !== undefined && { price: Number(price) }),
      ...(label !== undefined && { label }),
      ...(viewType !== undefined && { viewType: viewType.toUpperCase() }),
      ...(hasBalcony !== undefined && { hasBalcony }),
      ...(hasAc !== undefined && { hasAc }),
      ...(hasElevator !== undefined && { hasElevator }),
    },
  });

  res.json({ success: true, data: { unit: serializeUnit(updated) } });
};

export const deleteListingUnit = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { unitId } = req.params;

  const existing = await prisma.buildingUnit.findUnique({
    where: { id: unitId },
    include: { listing: { select: { ownerId: true } } },
  });
  if (!existing) throw new AppError('Unit not found', 404);
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  if (existing.listing.ownerId !== req.user.id && !isAdmin) {
    throw new AppError('Forbidden', 403);
  }

  await prisma.buildingUnit.delete({ where: { id: unitId } });
  res.json({ success: true, message: 'Unit deleted' });
};
