import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { AiProvider, CommissionTarget, DriverStatus, PaymentProvider, PayoutStatus } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { hasPlatformKeyForProvider } from '../services/aiGatewayService';

const recordAudit = async (
  actorId: string,
  action: string,
  entity: string,
  entityId?: string,
  oldValue?: unknown,
  newValue?: unknown
) => {
  await prisma.auditLog.create({
    data: {
      actorId,
      action,
      entity,
      entityId: entityId ?? null,
      oldValue: oldValue !== undefined ? (oldValue as any) : undefined,
      newValue: newValue !== undefined ? (newValue as any) : undefined,
    },
  });
};

export const getSuperAdminOverview = async (_req: Request, res: Response): Promise<void> => {
  await ensurePlatformDefaults();

  const [
    totalUsers,
    totalListings,
    totalBookings,
    totalRides,
    completedRides,
    activeDrivers,
    pendingDrivers,
    pendingPayouts,
    rideCommissionAgg,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.listing.count(),
    prisma.booking.count(),
    prisma.ride.count(),
    prisma.ride.count({ where: { status: { in: ['COMPLETED', 'PAID'] } } }),
    prisma.driver.count({ where: { status: 'VERIFIED', isOnline: true } }),
    prisma.driver.count({ where: { status: 'PENDING' } }),
    prisma.payoutRequest.count({ where: { status: 'PENDING' } }),
    prisma.ride.aggregate({
      where: { status: { in: ['COMPLETED', 'PAID'] } },
      _sum: { finalFare: true, commissionAmount: true, driverEarning: true },
    }),
  ]);

  res.json({
    success: true,
    data: {
      totalUsers,
      totalListings,
      totalBookings,
      totalRides,
      completedRides,
      activeDrivers,
      pendingDrivers,
      pendingPayouts,
      rideRevenueTzs: Number(rideCommissionAgg._sum.finalFare ?? 0),
      commissionEarnedTzs: Number(rideCommissionAgg._sum.commissionAmount ?? 0),
      driverPayoutsTzs: Number(rideCommissionAgg._sum.driverEarning ?? 0),
    },
  });
};

// ---------------- Platform Settings ----------------
export const listPlatformSettings = async (_req: Request, res: Response): Promise<void> => {
  await ensurePlatformDefaults();
  const settings = await prisma.platformSetting.findMany({ orderBy: { key: 'asc' } });
  res.json({ success: true, data: { settings } });
};

export const updatePlatformSetting = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { key, value } = req.body as { key?: string; value?: unknown };
  if (!key || value === undefined) {
    throw new AppError('key and value are required', 400);
  }

  const prev = await prisma.platformSetting.findUnique({ where: { key } });
  const updated = await prisma.platformSetting.upsert({
    where: { key },
    update: { value: value as any, updatedBy: req.user.id },
    create: { key, value: value as any, updatedBy: req.user.id },
  });

  await recordAudit(req.user.id, 'UPDATE_SETTING', 'PlatformSetting', key, prev?.value, value);

  res.json({ success: true, message: 'Setting saved', data: { setting: updated } });
};

// ---------------- Commission Rules ----------------
export const listCommissionRules = async (_req: Request, res: Response): Promise<void> => {
  await ensurePlatformDefaults();
  const rules = await prisma.commissionRule.findMany({
    include: {
      vehicleType: { select: { id: true, name: true, slug: true } },
      driver: { select: { id: true, fullName: true, phone: true } },
    },
    orderBy: [{ target: 'asc' }, { createdAt: 'desc' }],
  });
  res.json({ success: true, data: { rules } });
};

export const upsertCommissionRule = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const {
    id,
    target,
    city,
    vehicleTypeId,
    driverId,
    ratePercent,
    isActive = true,
    confirmPassword,
  } = req.body as {
    id?: string;
    target: CommissionTarget;
    city?: string | null;
    vehicleTypeId?: string | null;
    driverId?: string | null;
    ratePercent: number;
    isActive?: boolean;
    confirmPassword?: string;
  };

  if (typeof ratePercent !== 'number' || Number.isNaN(ratePercent) || ratePercent < 0 || ratePercent > 50) {
    throw new AppError('Commission rate must be between 0% and 50%', 400);
  }

  // Require password re-check when account has a password
  const actor = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { passwordHash: true },
  });
  if (actor?.passwordHash) {
    if (!confirmPassword) {
      throw new AppError('Please confirm your password to change commission rates', 400);
    }
    const ok = await bcrypt.compare(confirmPassword, actor.passwordHash);
    if (!ok) {
      throw new AppError('Password confirmation failed', 403);
    }
  }

  const prev = id ? await prisma.commissionRule.findUnique({ where: { id } }) : null;
  const data = {
    target,
    city: city && city.trim() ? city.trim() : null,
    vehicleTypeId: vehicleTypeId && vehicleTypeId.trim() ? vehicleTypeId.trim() : null,
    driverId: driverId && driverId.trim() ? driverId.trim() : null,
    ratePercent,
    isActive,
  };

  const rule = id
    ? await prisma.commissionRule.update({ where: { id }, data })
    : await prisma.commissionRule.create({ data });

  await recordAudit(
    req.user.id,
    id ? 'UPDATE_COMMISSION_RULE' : 'CREATE_COMMISSION_RULE',
    'CommissionRule',
    rule.id,
    prev,
    rule
  );

  res.json({ success: true, message: 'Commission rule saved', data: { rule } });
};

export const deleteCommissionRule = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { id } = req.params;
  const prev = await prisma.commissionRule.findUnique({ where: { id } });
  if (!prev) throw new AppError('Commission rule not found', 404);

  await prisma.commissionRule.delete({ where: { id } });
  await recordAudit(req.user.id, 'DELETE_COMMISSION_RULE', 'CommissionRule', id, prev, null);

  res.json({ success: true, message: 'Commission rule deleted' });
};

// ---------------- Vehicle Types & Fares ----------------
export const listVehicleTypes = async (_req: Request, res: Response): Promise<void> => {
  await ensurePlatformDefaults();
  const vehicleTypes = await prisma.vehicleType.findMany({
    include: { fareConfigs: true },
    orderBy: { sortOrder: 'asc' },
  });
  res.json({
    success: true,
    data: {
      vehicleTypes: vehicleTypes.map((vt) => ({
        ...vt,
        fareConfigs: vt.fareConfigs.map((fc) => ({
          ...fc,
          baseFare: Number(fc.baseFare),
          perKm: Number(fc.perKm),
          perMin: Number(fc.perMin),
          minFare: Number(fc.minFare),
          bookingFee: Number(fc.bookingFee),
          cancellationFee: Number(fc.cancellationFee),
          fixedUsdPrice: fc.fixedUsdPrice ? Number(fc.fixedUsdPrice) : null,
        })),
      })),
    },
  });
};

export const upsertVehicleType = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { id, slug, name, description, icon, capacity, isActive, sortOrder } = req.body as {
    id?: string;
    slug: string;
    name: string;
    description?: string;
    icon?: string;
    capacity?: number;
    isActive?: boolean;
    sortOrder?: number;
  };

  if (!slug || !name) throw new AppError('slug and name are required', 400);

  const prev = id ? await prisma.vehicleType.findUnique({ where: { id } }) : null;
  const vt = id
    ? await prisma.vehicleType.update({
        where: { id },
        data: { slug, name, description, icon, capacity, isActive, sortOrder },
      })
    : await prisma.vehicleType.upsert({
        where: { slug },
        update: { name, description, icon, capacity, isActive, sortOrder },
        create: {
          slug,
          name,
          description: description ?? '',
          icon: icon ?? 'car',
          capacity: capacity ?? 4,
          isActive: isActive ?? true,
          sortOrder: sortOrder ?? 10,
        },
      });

  await recordAudit(req.user.id, 'UPSERT_VEHICLE_TYPE', 'VehicleType', vt.id, prev, vt);
  res.json({ success: true, message: 'Vehicle type saved', data: { vehicleType: vt } });
};

export const upsertFareConfig = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const {
    vehicleTypeId,
    city = 'Arusha',
    baseFare,
    perKm,
    perMin,
    minFare,
    bookingFee = 0,
    nightSurchargePct = 0,
    cancellationFee = 0,
    fixedUsdPrice = null,
    isActive = true,
  } = req.body as {
    vehicleTypeId: string;
    city?: string;
    baseFare: number;
    perKm: number;
    perMin: number;
    minFare: number;
    bookingFee?: number;
    nightSurchargePct?: number;
    cancellationFee?: number;
    fixedUsdPrice?: number | null;
    isActive?: boolean;
  };

  if (!vehicleTypeId) throw new AppError('vehicleTypeId is required', 400);

  const prev = await prisma.fareConfig.findUnique({
    where: { vehicleTypeId_city: { vehicleTypeId, city } },
  });

  const fc = await prisma.fareConfig.upsert({
    where: { vehicleTypeId_city: { vehicleTypeId, city } },
    update: {
      baseFare,
      perKm,
      perMin,
      minFare,
      bookingFee,
      nightSurchargePct,
      cancellationFee,
      fixedUsdPrice,
      isActive,
    },
    create: {
      vehicleTypeId,
      city,
      baseFare,
      perKm,
      perMin,
      minFare,
      bookingFee,
      nightSurchargePct,
      cancellationFee,
      fixedUsdPrice,
      isActive,
    },
  });

  await recordAudit(req.user.id, 'UPSERT_FARE_CONFIG', 'FareConfig', fc.id, prev, fc);
  res.json({ success: true, message: 'Fare configuration saved', data: { fareConfig: fc } });
};

// ---------------- Payment Providers ----------------
export const listPaymentProvidersAdmin = async (_req: Request, res: Response): Promise<void> => {
  await ensurePlatformDefaults();
  const providers = await prisma.paymentProviderConfig.findMany({
    orderBy: { sortOrder: 'asc' },
  });
  res.json({ success: true, data: { providers } });
};

export const updatePaymentProviderAdmin = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const provider = req.params.provider as PaymentProvider;
  const { isEnabled, isDefault, mode, displayName, supportedMethods } = req.body as {
    isEnabled?: boolean;
    isDefault?: boolean;
    mode?: 'sandbox' | 'live';
    displayName?: string;
    supportedMethods?: string[];
  };

  const prev = await prisma.paymentProviderConfig.findUnique({ where: { provider } });
  if (!prev) throw new AppError('Payment provider not found', 404);

  if (isDefault) {
    await prisma.paymentProviderConfig.updateMany({
      data: { isDefault: false },
    });
  }

  const updated = await prisma.paymentProviderConfig.update({
    where: { provider },
    data: {
      ...(isEnabled !== undefined && { isEnabled }),
      ...(isDefault !== undefined && { isDefault }),
      ...(mode !== undefined && { mode }),
      ...(displayName !== undefined && { displayName }),
      ...(supportedMethods !== undefined && { supportedMethods }),
    },
  });

  await recordAudit(req.user.id, 'UPDATE_PAYMENT_PROVIDER', 'PaymentProviderConfig', provider, prev, updated);
  res.json({ success: true, message: 'Payment provider updated', data: { provider: updated } });
};

// ---------------- Driver Verification & Payouts ----------------
export const listDriversAdmin = async (req: Request, res: Response): Promise<void> => {
  const status = req.query.status as DriverStatus | undefined;
  const drivers = await prisma.driver.findMany({
    where: status ? { status } : undefined,
    include: {
      user: { select: { id: true, email: true, phone: true, name: true } },
      vehicles: { include: { vehicleType: true } },
      wallet: true,
    },
    orderBy: { createdAt: 'desc' },
  });

  res.json({
    success: true,
    data: {
      drivers: drivers.map((d) => ({
        ...d,
        wallet: d.wallet
          ? {
              ...d.wallet,
              balance: Number(d.wallet.balance),
              debtBalance: Number(d.wallet.debtBalance),
            }
          : null,
      })),
    },
  });
};

export const verifyDriverAdmin = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { id } = req.params;
  const { status, adminNote } = req.body as { status: DriverStatus; adminNote?: string };

  if (!['VERIFIED', 'REJECTED', 'SUSPENDED', 'PENDING'].includes(status)) {
    throw new AppError('Invalid driver status', 400);
  }

  const prev = await prisma.driver.findUnique({ where: { id } });
  if (!prev) throw new AppError('Driver not found', 404);

  const driver = await prisma.$transaction(async (tx) => {
    const updated = await tx.driver.update({
      where: { id },
      data: {
        status,
        adminNote: adminNote ?? null,
        ...(status !== 'VERIFIED' && { isOnline: false }),
      },
    });

    if (status === 'VERIFIED') {
      await tx.vehicle.updateMany({
        where: { driverId: id },
        data: { isApproved: true },
      });
      await tx.wallet.upsert({
        where: { driverId: id },
        update: {},
        create: { driverId: id, balance: 0, debtBalance: 0, currency: 'TZS' },
      });
    }

    return updated;
  });

  await recordAudit(req.user.id, 'VERIFY_DRIVER', 'Driver', id, prev, driver);
  res.json({ success: true, message: `Driver status updated to ${status}`, data: { driver } });
};

export const listPayoutsAdmin = async (_req: Request, res: Response): Promise<void> => {
  const payouts = await prisma.payoutRequest.findMany({
    include: {
      driver: { select: { id: true, fullName: true, phone: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  res.json({
    success: true,
    data: {
      payouts: payouts.map((p) => ({ ...p, amount: Number(p.amount) })),
    },
  });
};

export const reviewPayoutAdmin = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { id } = req.params;
  const { status, note } = req.body as { status: PayoutStatus; note?: string };

  const payout = await prisma.payoutRequest.findUnique({
    where: { id },
    include: { driver: { include: { wallet: true } } },
  });
  if (!payout) throw new AppError('Payout request not found', 404);

  const updated = await prisma.$transaction(async (tx) => {
    const resPayout = await tx.payoutRequest.update({
      where: { id },
      data: { status, note: note ?? null, reviewedBy: req.user!.id },
    });

    if (status === 'PAID' && payout.status !== 'PAID' && payout.driver.wallet) {
      await tx.wallet.update({
        where: { id: payout.driver.wallet.id },
        data: { balance: { decrement: payout.amount } },
      });
      await tx.walletTransaction.create({
        data: {
          walletId: payout.driver.wallet.id,
          type: 'PAYOUT',
          amount: payout.amount,
          description: `Payout to ${payout.phoneNumber}`,
        },
      });
    }

    return resPayout;
  });

  await recordAudit(req.user.id, 'REVIEW_PAYOUT', 'PayoutRequest', id, payout, updated);
  res.json({ success: true, message: `Payout marked ${status}`, data: { payout: updated } });
};

// ---------------- Audit Logs ----------------
export const listAuditLogs = async (_req: Request, res: Response): Promise<void> => {
  const logs = await prisma.auditLog.findMany({
    take: 100,
    orderBy: { createdAt: 'desc' },
    include: {
      actor: { select: { id: true, name: true, email: true, role: true } },
    },
  });
  res.json({ success: true, data: { logs } });
};

// ---------------- AI Providers (Multi-AI Controls) ----------------
export const listAiProvidersAdmin = async (_req: Request, res: Response): Promise<void> => {
  await ensurePlatformDefaults();
  const rows = await prisma.aiProviderConfig.findMany({ orderBy: { sortOrder: 'asc' } });
  const providers = rows.map((r) => ({
    ...r,
    hasServerKey: hasPlatformKeyForProvider(r.provider),
  }));
  res.json({ success: true, data: { providers } });
};

export const updateAiProviderAdmin = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const provider = req.params.provider as AiProvider;
  const { isEnabled, isDefault, modelName, displayName, description } = req.body as {
    isEnabled?: boolean;
    isDefault?: boolean;
    modelName?: string;
    displayName?: string;
    description?: string;
  };

  const prev = await prisma.aiProviderConfig.findUnique({ where: { provider } });
  if (!prev) throw new AppError('AI provider not found', 404);

  if (isDefault) {
    await prisma.aiProviderConfig.updateMany({ data: { isDefault: false } });
  }

  const updated = await prisma.aiProviderConfig.update({
    where: { provider },
    data: {
      ...(isEnabled !== undefined ? { isEnabled } : {}),
      ...(isDefault !== undefined ? { isDefault } : {}),
      ...(modelName !== undefined && modelName.trim() ? { modelName: modelName.trim() } : {}),
      ...(displayName !== undefined && displayName.trim() ? { displayName: displayName.trim() } : {}),
      ...(description !== undefined ? { description } : {}),
    },
  });

  await recordAudit(req.user.id, 'UPDATE_AI_PROVIDER', 'AiProviderConfig', provider, prev, updated);
  res.json({
    success: true,
    message: 'AI provider settings saved',
    data: { provider: { ...updated, hasServerKey: hasPlatformKeyForProvider(updated.provider) } },
  });
};
