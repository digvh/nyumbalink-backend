import { prisma } from '../config/database';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { estimateRouteMetrics } from './routingService';

export const getTzsPerUsd = async (): Promise<number> => {
  const setting = await prisma.platformSetting.findUnique({
    where: { key: 'tzs_per_usd' },
  });
  const val = Number(setting?.value ?? 2550);
  return Number.isFinite(val) && val > 0 ? val : 2550;
};

export const resolveCommissionRate = async (opts: {
  target: 'RIDE' | 'BOOKING';
  city?: string;
  vehicleTypeId?: string;
  driverId?: string;
}): Promise<number> => {
  await ensurePlatformDefaults();
  const rules = await prisma.commissionRule.findMany({
    where: { target: opts.target, isActive: true },
  });

  // Highest specificity wins: driver > vehicle+city > vehicle > city > global default
  const match =
    (opts.driverId && rules.find((r) => r.driverId === opts.driverId)) ||
    (opts.vehicleTypeId &&
      opts.city &&
      rules.find(
        (r) =>
          r.vehicleTypeId === opts.vehicleTypeId &&
          r.city?.toLowerCase() === opts.city?.toLowerCase() &&
          !r.driverId
      )) ||
    (opts.vehicleTypeId &&
      rules.find((r) => r.vehicleTypeId === opts.vehicleTypeId && !r.city && !r.driverId)) ||
    (opts.city &&
      rules.find(
        (r) => r.city?.toLowerCase() === opts.city?.toLowerCase() && !r.vehicleTypeId && !r.driverId
      )) ||
    rules.find((r) => !r.city && !r.vehicleTypeId && !r.driverId);

  return match ? match.ratePercent : opts.target === 'RIDE' ? 15 : 10;
};

export interface VehicleOptionEstimate {
  vehicleTypeId: string;
  slug: string;
  name: string;
  description: string | null;
  icon: string;
  capacity: number;
  distanceMeters: number;
  durationSeconds: number;
  estimatedFareTzs: number;
  estimatedFareUsd: number;
  fixedUsdPrice: number | null;
  etaMinutes: number;
}

export const estimateAllVehicleOptions = async (params: {
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  city?: string;
}): Promise<VehicleOptionEstimate[]> => {
  await ensurePlatformDefaults();
  const city = params.city ?? 'Arusha';

  const [metrics, tzsPerUsd, vehicleTypes, onlineDrivers] = await Promise.all([
    estimateRouteMetrics(
      params.pickupLat,
      params.pickupLng,
      params.dropoffLat,
      params.dropoffLng
    ),
    getTzsPerUsd(),
    prisma.vehicleType.findMany({
      where: { isActive: true },
      include: {
        fareConfigs: {
          where: { isActive: true },
        },
      },
      orderBy: { sortOrder: 'asc' },
    }),
    prisma.driver.findMany({
      where: { status: 'VERIFIED', isOnline: true },
      include: { vehicles: { where: { isApproved: true } } },
    }),
  ]);

  const km = metrics.distanceMeters / 1000;
  const mins = metrics.durationSeconds / 60;

  return vehicleTypes.map((vt) => {
    const fc =
      vt.fareConfigs.find((c) => c.city.toLowerCase() === city.toLowerCase()) ??
      vt.fareConfigs[0];

    const base = fc ? Number(fc.baseFare) : 3000;
    const perKm = fc ? Number(fc.perKm) : 1300;
    const perMin = fc ? Number(fc.perMin) : 120;
    const minFare = fc ? Number(fc.minFare) : 4000;
    const bookingFee = fc ? Number(fc.bookingFee) : 500;
    const fixedUsd = fc?.fixedUsdPrice ? Number(fc.fixedUsdPrice) : null;

    // Speed factor by vehicle type (boda weaves through traffic faster)
    const speedFactor = vt.slug === 'boda' ? 0.75 : vt.slug === 'bajaji' ? 0.88 : 1;
    const adjustedDuration = Math.max(60, Math.round(metrics.durationSeconds * speedFactor));

    const rawFare = base + km * perKm + mins * perMin + bookingFee;
    const estimatedFareTzs = Math.ceil(Math.max(minFare, rawFare) / 500) * 500;
    const estimatedFareUsd = fixedUsd ?? Number((estimatedFareTzs / tzsPerUsd).toFixed(2));

    const matchingOnline = onlineDrivers.filter((d) =>
      d.vehicles.some((v) => v.vehicleTypeId === vt.id)
    );
    const etaMinutes = matchingOnline.length > 0 ? 4 : 7;

    return {
      vehicleTypeId: vt.id,
      slug: vt.slug,
      name: vt.name,
      description: vt.description,
      icon: vt.icon,
      capacity: vt.capacity,
      distanceMeters: metrics.distanceMeters,
      durationSeconds: adjustedDuration,
      estimatedFareTzs,
      estimatedFareUsd,
      fixedUsdPrice: fixedUsd,
      etaMinutes,
    };
  });
};
