import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { getIO } from '../utils/ioRegistry';

export const applyAsDriver = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  await ensurePlatformDefaults();

  const {
    fullName,
    phone,
    city = 'Arusha',
    licenseNumber,
    latraPermit,
    vehicleTypeId,
    makeModel,
    plateNumber,
    color,
  } = req.body as {
    fullName: string;
    phone: string;
    city?: string;
    licenseNumber: string;
    latraPermit?: string;
    vehicleTypeId: string;
    makeModel: string;
    plateNumber: string;
    color: string;
  };

  if (!fullName || !phone || !licenseNumber || !vehicleTypeId || !makeModel || !plateNumber || !color) {
    throw new AppError('Please complete all driver and vehicle details', 400);
  }

  const vt = await prisma.vehicleType.findUnique({ where: { id: vehicleTypeId } });
  if (!vt) throw new AppError('Invalid vehicle type', 400);

  const existingDriver = await prisma.driver.findUnique({
    where: { userId: req.user.id },
  });
  if (existingDriver) {
    throw new AppError('You already have a driver profile', 409);
  }

  const normalizedPlate = plateNumber.trim().toUpperCase();
  const plateExists = await prisma.vehicle.findUnique({
    where: { plateNumber: normalizedPlate },
  });
  if (plateExists) {
    throw new AppError('This plate number is already registered', 409);
  }

  const driver = await prisma.$transaction(async (tx) => {
    const d = await tx.driver.create({
      data: {
        userId: req.user!.id,
        fullName: fullName.trim(),
        phone: phone.trim(),
        city: city.trim(),
        licenseNumber: licenseNumber.trim(),
        latraPermit: latraPermit?.trim() || null,
        status: 'PENDING',
      },
    });

    const v = await tx.vehicle.create({
      data: {
        driverId: d.id,
        vehicleTypeId: vt.id,
        makeModel: makeModel.trim(),
        plateNumber: normalizedPlate,
        color: color.trim(),
        isApproved: false,
      },
    });

    await tx.driver.update({
      where: { id: d.id },
      data: { activeVehicleId: v.id },
    });

    await tx.wallet.create({
      data: { driverId: d.id, balance: 0, debtBalance: 0, currency: 'TZS' },
    });

    return tx.driver.findUnique({
      where: { id: d.id },
      include: { vehicles: { include: { vehicleType: true } }, wallet: true },
    });
  });

  res.status(201).json({
    success: true,
    message: 'Driver application submitted! An admin will verify your documents shortly.',
    data: { driver },
  });
};

export const getMyDriverProfile = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const driver = await prisma.driver.findUnique({
    where: { userId: req.user.id },
    include: {
      vehicles: { include: { vehicleType: true } },
      wallet: {
        include: {
          transactions: { orderBy: { createdAt: 'desc' }, take: 25 },
        },
      },
      payoutRequests: { orderBy: { createdAt: 'desc' }, take: 15 },
    },
  });

  if (!driver) {
    res.json({ success: true, data: { driver: null } });
    return;
  }

  res.json({
    success: true,
    data: {
      driver: {
        ...driver,
        wallet: driver.wallet
          ? {
              ...driver.wallet,
              balance: Number(driver.wallet.balance),
              debtBalance: Number(driver.wallet.debtBalance),
              transactions: driver.wallet.transactions.map((t) => ({
                ...t,
                amount: Number(t.amount),
              })),
            }
          : null,
        payoutRequests: driver.payoutRequests.map((p) => ({
          ...p,
          amount: Number(p.amount),
        })),
      },
    },
  });
};

export const updateDriverStatus = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { isOnline, lat, lng, activeVehicleId } = req.body as {
    isOnline?: boolean;
    lat?: number;
    lng?: number;
    activeVehicleId?: string;
  };

  const driver = await prisma.driver.findUnique({
    where: { userId: req.user.id },
    include: { wallet: true },
  });
  if (!driver) throw new AppError('Driver profile not found', 404);
  if (driver.status !== 'VERIFIED') {
    throw new AppError('Your driver account must be verified before going online', 403);
  }

  if (isOnline) {
    const debtLimitSetting = await prisma.platformSetting.findUnique({
      where: { key: 'driver_max_debt_tzs' },
    });
    const maxDebt = Number(debtLimitSetting?.value ?? 30000);
    if (driver.wallet && Number(driver.wallet.debtBalance) > maxDebt) {
      throw new AppError(
        `Your cash commission debt (${Number(driver.wallet.debtBalance).toLocaleString()} TZS) exceeds the ${maxDebt.toLocaleString()} TZS limit. Please settle before going online.`,
        403
      );
    }
  }

  const updated = await prisma.driver.update({
    where: { id: driver.id },
    data: {
      ...(isOnline !== undefined && { isOnline }),
      ...(lat !== undefined && { currentLat: lat }),
      ...(lng !== undefined && { currentLng: lng }),
      ...((lat !== undefined || lng !== undefined) && { lastLocationAt: new Date() }),
      ...(activeVehicleId !== undefined && { activeVehicleId }),
    },
  });

  // Broadcast live location to any active ride room for this driver
  if (lat !== undefined && lng !== undefined) {
    const activeRide = await prisma.ride.findFirst({
      where: {
        driverId: req.user.id,
        status: { in: ['ACCEPTED', 'DRIVER_ARRIVING', 'ARRIVED', 'IN_PROGRESS'] },
      },
      select: { id: true },
    });
    if (activeRide) {
      getIO()?.to(`ride:${activeRide.id}`).emit('ride:driver_location', {
        rideId: activeRide.id,
        lat,
        lng,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  res.json({ success: true, data: { driver: updated } });
};

export const requestDriverPayout = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { amount, phoneNumber } = req.body as { amount: number; phoneNumber?: string };

  const driver = await prisma.driver.findUnique({
    where: { userId: req.user.id },
    include: { wallet: true },
  });
  if (!driver || !driver.wallet) throw new AppError('Driver wallet not found', 404);

  const minSetting = await prisma.platformSetting.findUnique({
    where: { key: 'min_payout_tzs' },
  });
  const minPayout = Number(minSetting?.value ?? 10000);

  if (!amount || amount < minPayout) {
    throw new AppError(`Minimum payout is ${minPayout.toLocaleString()} TZS`, 400);
  }
  if (amount > Number(driver.wallet.balance)) {
    throw new AppError('Insufficient wallet balance', 400);
  }

  const payout = await prisma.payoutRequest.create({
    data: {
      driverId: driver.id,
      amount,
      phoneNumber: phoneNumber?.trim() || driver.phone,
      status: 'PENDING',
    },
  });

  res.status(201).json({
    success: true,
    message: 'Payout request submitted for Super Admin approval',
    data: { payout: { ...payout, amount: Number(payout.amount) } },
  });
};
