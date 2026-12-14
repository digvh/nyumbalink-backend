import crypto from 'crypto';
import { Request, Response } from 'express';
import type { AiProvider } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { runAgentChat } from '../services/agentService';
import { getPublicAiProviders } from '../services/aiGatewayService';
import { estimateAllVehicleOptions, resolveCommissionRate } from '../services/ridePricingService';
import { getIO } from '../utils/ioRegistry';
import { haversineMeters } from '../services/routingService';

export const listPublicAiProviders = async (_req: Request, res: Response): Promise<void> => {
  const providers = await getPublicAiProviders();
  res.json({ success: true, data: { providers } });
};

export const chatWithAgent = async (req: Request, res: Response): Promise<void> => {
  const {
    conversationId,
    message,
    guestSessionId,
    userLat,
    userLng,
    cityHint,
    aiProvider,
    preferredLanguage,
  } = req.body as {
    conversationId?: string;
    message: string;
    guestSessionId?: string;
    userLat?: number;
    userLng?: number;
    cityHint?: string;
    aiProvider?: AiProvider;
    preferredLanguage?: 'en' | 'sw';
  };

  if (!message || !message.trim()) {
    throw new AppError('Message is required', 400);
  }

  const allowedAi: AiProvider[] = ['AUTO', 'GEMINI', 'OPENAI', 'DEEPSEEK', 'CLAUDE', 'BUILTIN'];
  const selectedAi = aiProvider && allowedAi.includes(aiProvider) ? aiProvider : undefined;

  const result = await runAgentChat({
    userId: req.user?.id,
    guestSessionId,
    conversationId,
    message: message.trim(),
    userLat,
    userLng,
    cityHint,
    aiProvider: selectedAi,
    preferredLanguage: preferredLanguage === 'sw' || preferredLanguage === 'en' ? preferredLanguage : undefined,
  });

  res.json({ success: true, data: result });
};

export const confirmAgentAction = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) {
    throw new AppError('Please log in to confirm a booking or ride', 401);
  }

  const { type, payload } = req.body as {
    type: 'CONFIRM_BOOKING' | 'CONFIRM_RIDE';
    payload: Record<string, any>;
  };

  if (type === 'CONFIRM_BOOKING') {
    const {
      listingId,
      nights = 1,
      guests = 1,
      unitId,
      unitLabel,
      checkIn: rawCheckIn,
      checkOut: rawCheckOut,
    } = payload;
    const listing = await prisma.listing.findUnique({ where: { id: listingId } });
    if (!listing) throw new AppError('Listing not found', 404);

    const checkIn = rawCheckIn ? new Date(String(rawCheckIn)) : new Date();
    if (!rawCheckIn) checkIn.setHours(14, 0, 0, 0);
    const checkOut = rawCheckOut
      ? new Date(String(rawCheckOut))
      : new Date(checkIn.getTime() + Math.max(1, Number(nights)) * 86400000);

    const unit = unitId
      ? await prisma.buildingUnit.findFirst({ where: { id: String(unitId), listingId: listing.id } })
      : null;
    const basePrice = unit ? Number(unit.price) : Number(listing.price);
    const totalPrice =
      listing.priceUnit === 'night'
        ? basePrice * Math.max(1, Number(nights))
        : basePrice;

    const booking = await prisma.booking.create({
      data: {
        listingId: listing.id,
        guestId: req.user.id,
        unitId: unit?.id ?? null,
        unitLabel: unitLabel ? String(unitLabel) : unit ? `Floor ${unit.floorNumber} - ${unit.unitNumber}` : null,
        checkIn,
        checkOut,
        guests: Number(guests) || 1,
        totalPrice,
        currency: listing.currency,
        status: 'PENDING',
        notes: 'Booked via Ask Nyumba AI Assistant',
      },
    });

    res.status(201).json({
      success: true,
      message: 'Booking created! The property owner will confirm shortly.',
      data: { booking: { ...booking, totalPrice: Number(booking.totalPrice) } },
    });
    return;
  }

  if (type === 'CONFIRM_RIDE') {
    const {
      vehicleTypeId,
      city = 'Arusha',
      pickupAddress,
      pickupLat,
      pickupLng,
      dropoffAddress,
      dropoffLat,
      dropoffLng,
      flightNumber,
    } = payload;

    const options = await estimateAllVehicleOptions({
      pickupLat,
      pickupLng,
      dropoffLat,
      dropoffLng,
      city,
    });
    const chosen = options.find((o) => o.vehicleTypeId === vehicleTypeId) ?? options[0];
    if (!chosen) throw new AppError('No vehicle options available', 400);

    const commissionRate = await resolveCommissionRate({
      target: 'RIDE',
      city,
      vehicleTypeId: chosen.vehicleTypeId,
    });
    const startPin = crypto.randomInt(1000, 10000).toString();

    const ride = await prisma.ride.create({
      data: {
        riderId: req.user.id,
        vehicleTypeId: chosen.vehicleTypeId,
        city,
        pickupAddress,
        pickupLat,
        pickupLng,
        dropoffAddress,
        dropoffLat,
        dropoffLng,
        distanceMeters: chosen.distanceMeters,
        durationSeconds: chosen.durationSeconds,
        estimatedFare: chosen.estimatedFareTzs,
        currency: 'TZS',
        commissionRate,
        paymentProvider: 'CASH',
        status: 'SEARCHING',
        startPin,
        flightNumber: flightNumber || null,
        notes: 'Requested via Ask Nyumba AI Assistant',
        events: {
          create: { status: 'SEARCHING', note: 'Requested via Ask Nyumba' },
        },
      },
      include: {
        vehicleType: true,
        vehicle: true,
        driverUser: {
          select: {
            id: true,
            name: true,
            phone: true,
            avatarUrl: true,
            driverProfile: {
              select: {
                id: true,
                fullName: true,
                ratingAvg: true,
                totalRides: true,
                currentLat: true,
                currentLng: true,
              },
            },
          },
        },
      },
    });

    const onlineDrivers = await prisma.driver.findMany({
      where: {
        status: 'VERIFIED',
        isOnline: true,
        vehicles: { some: { vehicleTypeId: chosen.vehicleTypeId, isApproved: true } },
      },
      select: { userId: true, currentLat: true, currentLng: true },
    });

    const io = getIO();
    if (io) {
      for (const d of onlineDrivers) {
        const dist =
          d.currentLat != null && d.currentLng != null
            ? haversineMeters(pickupLat, pickupLng, d.currentLat, d.currentLng)
            : 999999;
        io.to(`user:${d.userId}`).emit('ride:offer', {
          ride: { ...ride, estimatedFare: Number(ride.estimatedFare) },
          distanceToPickupMeters: dist,
        });
      }
    }

    res.status(201).json({
      success: true,
      message: 'NyumbaRide requested! Searching for nearby drivers.',
      data: { ride: { ...ride, estimatedFare: Number(ride.estimatedFare) } },
    });
    return;
  }

  throw new AppError('Unsupported action type', 400);
};

export const listAgentConversations = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const conversations = await prisma.agentConversation.findMany({
    where: { userId: req.user.id },
    orderBy: { updatedAt: 'desc' },
    take: 20,
    include: {
      messages: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });
  res.json({ success: true, data: { conversations } });
};
