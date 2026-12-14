import { Request, Response } from 'express';
import { BookingStatus, Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { nightsBetween, eachDay } from '../utils/dates';
import type { CreateBookingInput } from '../validators/bookingValidators';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

const serializeBooking = (b: {
  totalPrice: Prisma.Decimal;
  [key: string]: unknown;
}) => ({
  ...b,
  totalPrice: Number(b.totalPrice),
});

const BLOCKING_STATUSES: BookingStatus[] = ['PENDING', 'CONFIRMED', 'PAID'];

// ------------------------------------------------------------------
// POST /api/bookings  (guest)
// ------------------------------------------------------------------
export const createBooking = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const data = req.body as CreateBookingInput;

  const listing = await prisma.listing.findUnique({
    where: { id: data.listingId },
  });
  if (!listing) throw new AppError('Listing not found', 404);
  if (!listing.isActive) throw new AppError('Listing is no longer available', 400);
  if (listing.ownerId === req.user.id) {
    throw new AppError('You cannot book your own listing', 400);
  }

  if (listing.maxGuests && data.guests && data.guests > listing.maxGuests) {
    throw new AppError(`This listing allows at most ${listing.maxGuests} guests`, 400);
  }

  let selectedUnit: { id: string; floorNumber: number; unitNumber: string; price: Prisma.Decimal; status: string } | null = null;
  if (data.unitId) {
    selectedUnit = await prisma.buildingUnit.findFirst({
      where: { id: data.unitId, listingId: listing.id },
      select: { id: true, floorNumber: true, unitNumber: true, price: true, status: true },
    });
    if (!selectedUnit) {
      throw new AppError('Selected room/unit was not found in this building', 404);
    }
    if (selectedUnit.status === 'MAINTENANCE') {
      throw new AppError('This room is currently under maintenance', 400);
    }
  }

  const overlap = await prisma.booking.findFirst({
    where: {
      listingId: listing.id,
      ...(selectedUnit ? { unitId: selectedUnit.id } : {}),
      status: { in: BLOCKING_STATUSES },
      AND: [
        { checkIn: { lt: data.checkOut } },
        { checkOut: { gt: data.checkIn } },
      ],
    },
  });
  if (overlap) {
    throw new AppError(
      selectedUnit
        ? `Room ${selectedUnit.unitNumber} is already booked for those dates`
        : 'This listing is already booked for one or more of your dates',
      409
    );
  }

  const nights = nightsBetween(data.checkIn, data.checkOut);
  const unitPrice = selectedUnit ? selectedUnit.price : listing.price;
  const totalPrice = new Prisma.Decimal(unitPrice).mul(nights);
  const floorLabel = selectedUnit
    ? `${selectedUnit.floorNumber === 0 ? 'Ground Floor' : `Floor ${selectedUnit.floorNumber}`} · Room ${selectedUnit.unitNumber}`
    : null;

  const booking = await prisma.booking.create({
    data: {
      listingId: listing.id,
      guestId: req.user.id,
      unitId: selectedUnit?.id ?? null,
      unitLabel: floorLabel,
      checkIn: data.checkIn,
      checkOut: data.checkOut,
      guests: data.guests ?? 1,
      totalPrice,
      currency: listing.currency,
      notes: data.notes,
      status: 'PENDING',
    },
    include: {
      listing: {
        select: { id: true, title: true, city: true, region: true },
      },
    },
  });

  void prisma.notification
    .create({
      data: {
        userId: listing.ownerId,
        type: 'BOOKING',
        title: 'New booking request',
        message: `You have a new booking request for "${listing.title}"`,
        link: `/bookings/${booking.id}`,
      },
    })
    .catch(() => undefined);

  res.status(201).json({
    success: true,
    message: 'Booking created. Waiting for owner confirmation.',
    data: { booking: serializeBooking(booking) },
  });
};

// ------------------------------------------------------------------
// GET /api/bookings  (guest)
// ------------------------------------------------------------------
export const myBookings = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const bookings = await prisma.booking.findMany({
    where: { guestId: req.user.id },
    orderBy: { createdAt: 'desc' },
    include: {
      listing: {
        select: {
          id: true,
          title: true,
          city: true,
          region: true,
          owner: { select: { name: true } },
          photos: { orderBy: { order: 'asc' }, take: 1 },
        },
      },
      payment: { select: { id: true, status: true, provider: true } },
      review: { select: { id: true, rating: true } },
    },
  });

  res.json({
    success: true,
    data: { bookings: bookings.map(serializeBooking) },
  });
};

// ------------------------------------------------------------------
// GET /api/bookings/owner  (owner)
// ------------------------------------------------------------------
export const ownerBookings = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const bookings = await prisma.booking.findMany({
    where: { listing: { ownerId: req.user.id } },
    orderBy: { createdAt: 'desc' },
    include: {
      listing: { select: { id: true, title: true, city: true, region: true } },
      guest: { select: { id: true, name: true, phone: true, avatarUrl: true } },
      payment: { select: { id: true, status: true, provider: true } },
      review: { select: { id: true, rating: true } },
    },
  });

  res.json({
    success: true,
    data: { bookings: bookings.map(serializeBooking) },
  });
};

// ------------------------------------------------------------------
// GET /api/bookings/:id  (guest or owner)
// ------------------------------------------------------------------
export const getBooking = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: {
      listing: {
        select: {
          id: true,
          title: true,
          city: true,
          region: true,
          ownerId: true,
          photos: { orderBy: { order: 'asc' }, take: 1 },
        },
      },
      guest: { select: { id: true, name: true, phone: true, avatarUrl: true } },
      payment: true,
      review: true,
    },
  });

  if (!booking) throw new AppError('Booking not found', 404);

  const isGuest = booking.guestId === req.user.id;
  const isOwner = booking.listing.ownerId === req.user.id;
  const isAdmin = req.user.role === 'ADMIN';

  if (!isGuest && !isOwner && !isAdmin) {
    throw new AppError('You do not have access to this booking', 403);
  }

  res.json({
    success: true,
    data: { booking: serializeBooking(booking) },
  });
};

// ------------------------------------------------------------------
// PUT /api/bookings/:id/confirm  (owner)
// ------------------------------------------------------------------
export const confirmBooking = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: { listing: { select: { ownerId: true, title: true } } },
  });
  if (!booking) throw new AppError('Booking not found', 404);

  if (booking.listing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('Only the listing owner can confirm bookings', 403);
  }
  if (booking.status !== 'PENDING') {
    throw new AppError(`Cannot confirm a booking in status ${booking.status}`, 400);
  }

  const updated = await prisma.booking.update({
    where: { id: booking.id },
    data: { status: 'CONFIRMED' },
  });

  void prisma.notification
    .create({
      data: {
        userId: booking.guestId,
        type: 'BOOKING',
        title: 'Booking confirmed',
        message: `Your booking for "${booking.listing.title}" has been confirmed`,
        link: `/bookings/${booking.id}`,
      },
    })
    .catch(() => undefined);

  res.json({
    success: true,
    message: 'Booking confirmed',
    data: { booking: serializeBooking(updated) },
  });
};

// ------------------------------------------------------------------
// PUT /api/bookings/:id/complete  (owner — PAID → COMPLETED)
// ------------------------------------------------------------------
export const completeBooking = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: { listing: { select: { ownerId: true, title: true } } },
  });
  if (!booking) throw new AppError('Booking not found', 404);

  if (booking.listing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('Only the listing owner can complete bookings', 403);
  }
  if (booking.status !== 'PAID') {
    throw new AppError(
      `Cannot complete a booking in status ${booking.status}. Only PAID bookings can be completed.`,
      400
    );
  }

  const updated = await prisma.booking.update({
    where: { id: booking.id },
    data: { status: 'COMPLETED' },
  });

  void prisma.notification
    .create({
      data: {
        userId: booking.guestId,
        type: 'BOOKING',
        title: 'Stay completed',
        message: `Your stay at "${booking.listing.title}" is complete. Please leave a review!`,
        link: `/bookings/${booking.id}`,
      },
    })
    .catch(() => undefined);

  res.json({
    success: true,
    message: 'Booking completed. Guest can now leave a review.',
    data: { booking: serializeBooking(updated) },
  });
};

// ------------------------------------------------------------------
// PUT /api/bookings/:id/cancel  (guest or owner)
// ------------------------------------------------------------------
export const cancelBooking = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const booking = await prisma.booking.findUnique({
    where: { id: req.params.id },
    include: { listing: { select: { ownerId: true, title: true } } },
  });
  if (!booking) throw new AppError('Booking not found', 404);

  const isGuest = booking.guestId === req.user.id;
  const isOwner = booking.listing.ownerId === req.user.id;
  const isAdmin = req.user.role === 'ADMIN';

  if (!isGuest && !isOwner && !isAdmin) {
    throw new AppError('You do not have access to this booking', 403);
  }
  if (booking.status === 'CANCELLED') {
    throw new AppError('Booking is already cancelled', 400);
  }
  if (booking.status === 'COMPLETED') {
    throw new AppError('Cannot cancel a completed booking', 400);
  }
  if (booking.status === 'PAID') {
    throw new AppError('Paid bookings cannot be cancelled here — request a refund', 400);
  }

  const updated = await prisma.booking.update({
    where: { id: booking.id },
    data: { status: 'CANCELLED' },
  });

  const notifyUserId = isGuest ? booking.listing.ownerId : booking.guestId;
  void prisma.notification
    .create({
      data: {
        userId: notifyUserId,
        type: 'BOOKING',
        title: 'Booking cancelled',
        message: `A booking for "${booking.listing.title}" has been cancelled`,
        link: `/bookings/${booking.id}`,
      },
    })
    .catch(() => undefined);

  res.json({
    success: true,
    message: 'Booking cancelled',
    data: { booking: serializeBooking(updated) },
  });
};

// ------------------------------------------------------------------
// GET /api/listings/:id/availability
// ------------------------------------------------------------------
export const listingAvailability = async (
  req: Request,
  res: Response
): Promise<void> => {
  const listingId = req.params.id;

  const listing = await prisma.listing.findUnique({
    where: { id: listingId },
    select: { id: true, maxGuests: true },
  });
  if (!listing) throw new AppError('Listing not found', 404);

  const fromStr = String(req.query.from ?? '');
  const toStr = String(req.query.to ?? '');

  if (!fromStr || !toStr) {
    throw new AppError('Query params "from" and "to" are required', 400);
  }

  const from = new Date(fromStr);
  const to = new Date(toStr);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new AppError('Invalid date format', 400);
  }
  if (to <= from) throw new AppError('"to" must be after "from"', 400);

  const maxRange = 366 * 24 * 60 * 60 * 1000;
  if (to.getTime() - from.getTime() > maxRange) {
    throw new AppError('Range too large (max 366 days)', 400);
  }

  const bookings = await prisma.booking.findMany({
    where: {
      listingId,
      status: { in: BLOCKING_STATUSES },
      AND: [{ checkIn: { lt: to } }, { checkOut: { gt: from } }],
    },
    select: { checkIn: true, checkOut: true, status: true },
  });

  const blockedDays = new Set<string>();
  for (const b of bookings) {
    for (const day of eachDay(b.checkIn, b.checkOut)) {
      blockedDays.add(day);
    }
  }

  const allDays = eachDay(from, to);
  const calendar = allDays.map((date) => ({
    date,
    available: !blockedDays.has(date),
  }));

  const availableDays = calendar.filter((d) => d.available).length;

  res.json({
    success: true,
    data: {
      listingId,
      from: fromStr.slice(0, 10),
      to: toStr.slice(0, 10),
      totalDays: allDays.length,
      availableDays,
      blockedDays: Array.from(blockedDays).sort(),
      calendar,
    },
  });
};