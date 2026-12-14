import crypto from 'crypto';
import { Request, Response } from 'express';
import { Currency, PaymentProvider, RideStatus } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import {
  estimateAllVehicleOptions,
  resolveCommissionRate,
} from '../services/ridePricingService';
import {
  getEnabledPaymentProviders,
  initiateProviderCollection,
} from '../services/payments/paymentGateway';
import { haversineMeters } from '../services/routingService';
import { notifyRiderRideUpdate } from '../services/rideNotificationService';
import { getIO } from '../utils/ioRegistry';

const serializeRide = (r: any) => ({
  ...r,
  estimatedFare: Number(r.estimatedFare),
  finalFare: r.finalFare != null ? Number(r.finalFare) : null,
  commissionAmount: r.commissionAmount != null ? Number(r.commissionAmount) : null,
  driverEarning: r.driverEarning != null ? Number(r.driverEarning) : null,
});

const generateStartPin = (): string =>
  crypto.randomInt(1000, 10000).toString();

export const listPublicVehicleTypes = async (
  _req: Request,
  res: Response
): Promise<void> => {
  const vehicleTypes = await prisma.vehicleType.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: 'asc' },
  });
  res.json({ success: true, data: { vehicleTypes } });
};

export const getDriverAvailability = async (
  req: Request,
  res: Response
): Promise<void> => {
  const city = String(req.query.city ?? 'Arusha').trim() || 'Arusha';
  const [onlineDriversCount, approvedDriversCount] = await Promise.all([
    prisma.driver.count({
      where: {
        status: 'VERIFIED',
        isOnline: true,
        city: { equals: city, mode: 'insensitive' },
      },
    }),
    prisma.driver.count({
      where: {
        status: 'VERIFIED',
        city: { equals: city, mode: 'insensitive' },
      },
    }),
  ]);
  res.json({
    success: true,
    data: { city, onlineDriversCount, approvedDriversCount },
  });
};

export const estimateRide = async (req: Request, res: Response): Promise<void> => {
  const { pickupLat, pickupLng, dropoffLat, dropoffLng, city = 'Arusha' } = req.body as {
    pickupLat: number;
    pickupLng: number;
    dropoffLat: number;
    dropoffLng: number;
    city?: string;
  };

  if (
    pickupLat == null ||
    pickupLng == null ||
    dropoffLat == null ||
    dropoffLng == null
  ) {
    throw new AppError('Pickup and dropoff coordinates are required', 400);
  }

  const [options, paymentProviders] = await Promise.all([
    estimateAllVehicleOptions({ pickupLat, pickupLng, dropoffLat, dropoffLng, city }),
    getEnabledPaymentProviders(),
  ]);

  res.json({
    success: true,
    data: { city, options, paymentProviders },
  });
};

export const createRide = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const {
    vehicleTypeId,
    city = 'Arusha',
    pickupAddress,
    pickupLat,
    pickupLng,
    dropoffAddress,
    dropoffLat,
    dropoffLng,
    paymentProvider = 'CASH',
    currency = 'TZS',
    scheduledFor,
    flightNumber,
    notes,
  } = req.body as {
    vehicleTypeId: string;
    city?: string;
    pickupAddress: string;
    pickupLat: number;
    pickupLng: number;
    dropoffAddress: string;
    dropoffLat: number;
    dropoffLng: number;
    paymentProvider?: PaymentProvider;
    currency?: Currency;
    scheduledFor?: string;
    flightNumber?: string;
    notes?: string;
  };

  if (!vehicleTypeId || !pickupAddress || !dropoffAddress) {
    throw new AppError('vehicleTypeId, pickupAddress, and dropoffAddress are required', 400);
  }

  const options = await estimateAllVehicleOptions({
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    city,
  });
  const chosen = options.find((o) => o.vehicleTypeId === vehicleTypeId);
  if (!chosen) throw new AppError('Vehicle type is not available', 400);

  const commissionRate = await resolveCommissionRate({
    target: 'RIDE',
    city,
    vehicleTypeId,
  });

  const startPin = generateStartPin();
  const initialStatus: RideStatus = scheduledFor ? 'REQUESTED' : 'SEARCHING';

  const ride = await prisma.ride.create({
    data: {
      riderId: req.user.id,
      vehicleTypeId,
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
      currency,
      commissionRate,
      paymentProvider,
      status: initialStatus,
      startPin,
      scheduledFor: scheduledFor ? new Date(scheduledFor) : null,
      flightNumber: flightNumber?.trim() || null,
      notes: notes?.trim() || null,
      events: {
        create: {
          status: initialStatus,
          note: scheduledFor ? 'Scheduled ride created' : 'Searching for nearby drivers',
        },
      },
    },
    include: {
      vehicleType: true,
      rider: { select: { id: true, name: true, phone: true } },
    },
  });

  // Notify matching online drivers via Socket.io
  const onlineDrivers = await prisma.driver.findMany({
    where: {
      status: 'VERIFIED',
      isOnline: true,
      vehicles: { some: { vehicleTypeId, isApproved: true } },
    },
    select: { userId: true, currentLat: true, currentLng: true },
  });

  const sortedDrivers = onlineDrivers
    .map((d) => ({
      userId: d.userId,
      dist:
        d.currentLat != null && d.currentLng != null
          ? haversineMeters(pickupLat, pickupLng, d.currentLat, d.currentLng)
          : 999999,
    }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 10);

  const io = getIO();
  if (io) {
    for (const d of sortedDrivers) {
      io.to(`user:${d.userId}`).emit('ride:offer', {
        ride: serializeRide(ride),
        distanceToPickupMeters: d.dist,
      });
    }
  }

  res.status(201).json({
    success: true,
    message: scheduledFor
      ? 'Ride scheduled! We will match a driver before pickup.'
      : 'Ride requested! Looking for a nearby driver.',
    data: { ride: serializeRide(ride), notifiedDrivers: sortedDrivers.length },
  });
};

export const myRides = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const rides = await prisma.ride.findMany({
    where: { riderId: req.user.id },
    orderBy: { requestedAt: 'desc' },
    include: {
      vehicleType: true,
      vehicle: true,
      driverUser: { select: { id: true, name: true, phone: true, avatarUrl: true } },
      rating: true,
    },
  });
  res.json({ success: true, data: { rides: rides.map(serializeRide) } });
};

export const availableRidesForDriver = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const driver = await prisma.driver.findUnique({
    where: { userId: req.user.id },
    include: { vehicles: { where: { isApproved: true } } },
  });
  if (!driver || driver.status !== 'VERIFIED') {
    res.json({ success: true, data: { rides: [] } });
    return;
  }

  const typeIds = driver.vehicles.map((v) => v.vehicleTypeId);
  const rides = await prisma.ride.findMany({
    where: {
      status: { in: ['REQUESTED', 'SEARCHING'] },
      driverId: null,
      vehicleTypeId: { in: typeIds },
    },
    orderBy: { requestedAt: 'desc' },
    take: 20,
    include: {
      vehicleType: true,
      rider: { select: { id: true, name: true, phone: true } },
    },
  });

  res.json({ success: true, data: { rides: rides.map(serializeRide) } });
};

export const driverRides = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const rides = await prisma.ride.findMany({
    where: { driverId: req.user.id },
    orderBy: { requestedAt: 'desc' },
    take: 30,
    include: {
      vehicleType: true,
      vehicle: true,
      rider: { select: { id: true, name: true, phone: true } },
      rating: true,
    },
  });
  res.json({ success: true, data: { rides: rides.map(serializeRide) } });
};

export const getRideDetail = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const ride = await prisma.ride.findUnique({
    where: { id: req.params.id },
    include: {
      vehicleType: true,
      vehicle: true,
      rider: { select: { id: true, name: true, phone: true, avatarUrl: true } },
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
      events: { orderBy: { createdAt: 'asc' } },
      rating: true,
    },
  });

  if (!ride) throw new AppError('Ride not found', 404);
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  if (ride.riderId !== req.user.id && ride.driverId !== req.user.id && !isAdmin) {
    throw new AppError('Forbidden', 403);
  }

  res.json({ success: true, data: { ride: serializeRide(ride) } });
};

export const acceptRide = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const driver = await prisma.driver.findUnique({
    where: { userId: req.user.id },
    include: { vehicles: { where: { isApproved: true } } },
  });
  if (!driver || driver.status !== 'VERIFIED' || !driver.isOnline) {
    throw new AppError('You must be a verified online driver to accept rides', 403);
  }

  const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
  if (!ride) throw new AppError('Ride not found', 404);
  if (!['REQUESTED', 'SEARCHING'].includes(ride.status) || ride.driverId) {
    throw new AppError('Ride has already been taken or cancelled', 409);
  }

  const vehicle =
    driver.vehicles.find(
      (v) => v.id === driver.activeVehicleId && v.vehicleTypeId === ride.vehicleTypeId
    ) ?? driver.vehicles.find((v) => v.vehicleTypeId === ride.vehicleTypeId);

  if (!vehicle) {
    throw new AppError('You do not have an approved vehicle of this type', 403);
  }

  const commissionRate = await resolveCommissionRate({
    target: 'RIDE',
    city: ride.city,
    vehicleTypeId: ride.vehicleTypeId,
    driverId: driver.id,
  });

  const updated = await prisma.ride.update({
    where: { id: ride.id },
    data: {
      driverId: req.user.id,
      vehicleId: vehicle.id,
      commissionRate,
      status: 'ACCEPTED',
      acceptedAt: new Date(),
      events: {
        create: { status: 'ACCEPTED', note: `Accepted by ${driver.fullName}` },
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

  const io = getIO();
  if (io) {
    io.to(`user:${ride.riderId}`).to(`ride:${ride.id}`).emit('ride:accepted', {
      ride: serializeRide(updated),
    });
  }

  await notifyRiderRideUpdate({
    rideId: ride.id,
    riderId: ride.riderId,
    status: 'ACCEPTED',
    title: 'Driver accepted your ride!',
    message: `${driver.fullName} (${vehicle.makeModel} • ${vehicle.plateNumber}) is heading to ${ride.pickupAddress}.`,
  });

  res.json({ success: true, message: 'Ride accepted', data: { ride: serializeRide(updated) } });
};

export const updateRideStatus = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { status, pin } = req.body as { status: RideStatus; pin?: string };

  const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
  if (!ride) throw new AppError('Ride not found', 404);
  if (ride.driverId !== req.user.id) {
    throw new AppError('Only the assigned driver can update ride status', 403);
  }

  if (status === 'IN_PROGRESS') {
    if (!pin || pin.trim() !== ride.startPin) {
      throw new AppError('Invalid 4-digit rider start PIN', 400);
    }
  }

  if (status === 'COMPLETED') {
    const finalFare = Number(ride.finalFare ?? ride.estimatedFare);
    const commissionAmount = Math.round((finalFare * ride.commissionRate) / 100);
    const driverEarning = Math.max(0, finalFare - commissionAmount);

    const updated = await prisma.$transaction(async (tx) => {
      const driver = await tx.driver.findUnique({
        where: { userId: req.user!.id },
        include: { wallet: true },
      });

      const completed = await tx.ride.update({
        where: { id: ride.id },
        data: {
          status: ride.paymentProvider === 'CASH' ? 'PAID' : 'COMPLETED',
          finalFare,
          commissionAmount,
          driverEarning,
          paymentStatus: ride.paymentProvider === 'CASH' ? 'SUCCESS' : 'PENDING',
          completedAt: new Date(),
          events: {
            create: {
              status: 'COMPLETED',
              note: `Trip completed (${finalFare.toLocaleString()} TZS)`,
            },
          },
        },
        include: { vehicleType: true, vehicle: true },
      });

      if (driver) {
        await tx.driver.update({
          where: { id: driver.id },
          data: { totalRides: { increment: 1 } },
        });
        if (driver.wallet) {
          if (ride.paymentProvider === 'CASH') {
            await tx.wallet.update({
              where: { id: driver.wallet.id },
              data: { debtBalance: { increment: commissionAmount } },
            });
            await tx.walletTransaction.create({
              data: {
                walletId: driver.wallet.id,
                rideId: ride.id,
                type: 'CASH_COMMISSION_DEBT',
                amount: commissionAmount,
                description: `Commission (${ride.commissionRate}%) owed on cash ride`,
              },
            });
          } else {
            await tx.wallet.update({
              where: { id: driver.wallet.id },
              data: { balance: { increment: driverEarning } },
            });
            await tx.walletTransaction.create({
              data: {
                walletId: driver.wallet.id,
                rideId: ride.id,
                type: 'RIDE_EARNING',
                amount: driverEarning,
                description: `Net earnings from digital ride`,
              },
            });
          }
        }
      }

      return completed;
    });

    getIO()
      ?.to(`user:${ride.riderId}`)
      .to(`ride:${ride.id}`)
      .emit('ride:status', { ride: serializeRide(updated) });

    res.json({ success: true, message: 'Ride completed', data: { ride: serializeRide(updated) } });
    return;
  }

  const updated = await prisma.ride.update({
    where: { id: ride.id },
    data: {
      status,
      ...(status === 'IN_PROGRESS' && { startedAt: new Date() }),
      events: { create: { status } },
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

  getIO()
    ?.to(`user:${ride.riderId}`)
    .to(`ride:${ride.id}`)
    .emit('ride:status', { ride: serializeRide(updated) });

  if (status === 'ARRIVED') {
    const plate = updated.vehicle
      ? ` (${updated.vehicle.makeModel} • ${updated.vehicle.plateNumber})`
      : '';
    await notifyRiderRideUpdate({
      rideId: ride.id,
      riderId: ride.riderId,
      status: 'ARRIVED',
      title: 'Your driver has arrived!',
      message: `${updated.driverUser?.name ?? 'Your driver'}${plate} is at ${ride.pickupAddress}. Share Start PIN: ${ride.startPin}`,
      extraPayload: { startPin: ride.startPin },
    });
  } else if (status === 'DRIVER_ARRIVING') {
    await notifyRiderRideUpdate({
      rideId: ride.id,
      riderId: ride.riderId,
      status: 'DRIVER_ARRIVING',
      title: 'Driver is on the way',
      message: `${updated.driverUser?.name ?? 'Your driver'} is heading to ${ride.pickupAddress}.`,
    });
  } else if (status === 'IN_PROGRESS') {
    await notifyRiderRideUpdate({
      rideId: ride.id,
      riderId: ride.riderId,
      status: 'IN_PROGRESS',
      title: 'Trip started',
      message: `Heading to ${ride.dropoffAddress}. Have a safe ride!`,
    });
  }

  res.json({ success: true, data: { ride: serializeRide(updated) } });
};

export const payForRide = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { provider = 'AZAMPAY', phone, method } = req.body as {
    provider?: PaymentProvider;
    phone?: string;
    method?: string;
  };

  const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
  if (!ride) throw new AppError('Ride not found', 404);
  if (ride.riderId !== req.user.id) throw new AppError('Forbidden', 403);

  const payerUser = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { email: true, phone: true },
  });

  const amount = Number(ride.finalFare ?? ride.estimatedFare);
  const result = await initiateProviderCollection(provider, {
    amount,
    currency: ride.currency,
    phoneNumber: phone || payerUser?.phone || req.user.phone || '',
    email: payerUser?.email ?? undefined,
    description: `NyumbaRide ${ride.pickupAddress} to ${ride.dropoffAddress}`,
    externalId: `RIDE_${ride.id}`,
    method,
  });

  await prisma.ride.update({
    where: { id: ride.id },
    data: {
      paymentProvider: provider,
      providerRef: result.providerRef ?? null,
    },
  });

  res.json({
    success: result.status !== 'FAILED',
    message: result.message,
    data: result,
  });
};

export const cancelRide = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { reason } = req.body as { reason?: string };

  const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
  if (!ride) throw new AppError('Ride not found', 404);
  if (ride.riderId !== req.user.id && ride.driverId !== req.user.id) {
    throw new AppError('Forbidden', 403);
  }
  if (['COMPLETED', 'PAID', 'CANCELLED'].includes(ride.status)) {
    throw new AppError('Ride cannot be cancelled now', 400);
  }

  const updated = await prisma.ride.update({
    where: { id: ride.id },
    data: {
      status: 'CANCELLED',
      cancelReason: reason ?? 'Cancelled by user',
      events: {
        create: { status: 'CANCELLED', note: reason ?? 'Cancelled' },
      },
    },
  });

  getIO()
    ?.to(`user:${ride.riderId}`)
    .to(`ride:${ride.id}`)
    .emit('ride:status', { ride: serializeRide(updated) });
  if (ride.driverId) {
    getIO()?.to(`user:${ride.driverId}`).emit('ride:status', { ride: serializeRide(updated) });
  }

  res.json({ success: true, message: 'Ride cancelled', data: { ride: serializeRide(updated) } });
};

export const rateRide = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { stars, comment } = req.body as { stars: number; comment?: string };
  if (!stars || stars < 1 || stars > 5) {
    throw new AppError('Rating must be between 1 and 5', 400);
  }

  const ride = await prisma.ride.findUnique({ where: { id: req.params.id } });
  if (!ride || !ride.driverId) throw new AppError('Ride or driver not found', 404);

  const isRider = ride.riderId === req.user.id;
  const isDriver = ride.driverId === req.user.id;
  if (!isRider && !isDriver) throw new AppError('Forbidden', 403);

  const rating = await prisma.rideRating.upsert({
    where: { rideId: ride.id },
    update: {
      ...(isRider ? { riderToDriver: stars, comment: comment ?? undefined } : { driverToRider: stars }),
    },
    create: {
      rideId: ride.id,
      riderId: ride.riderId,
      driverId: ride.driverId,
      riderToDriver: isRider ? stars : null,
      driverToRider: isDriver ? stars : null,
      comment: comment ?? null,
    },
  });

  if (isRider) {
    const agg = await prisma.rideRating.aggregate({
      where: { driverId: ride.driverId, riderToDriver: { not: null } },
      _avg: { riderToDriver: true },
    });
    if (agg._avg.riderToDriver) {
      await prisma.driver.updateMany({
        where: { userId: ride.driverId },
        data: { ratingAvg: Number(agg._avg.riderToDriver.toFixed(2)) },
      });
    }
  }

  res.json({ success: true, data: { rating } });
};
