import { prisma } from './database';
import { logger } from '../utils/logger';

export const VEHICLE_TYPE_DEFAULTS = [
  {
    slug: 'boda',
    name: 'Boda Boda',
    description: 'Fast motorcycle ride for 1 passenger',
    icon: 'bike',
    capacity: 1,
    sortOrder: 1,
    arushaFare: {
      baseFare: 1000,
      perKm: 600,
      perMin: 50,
      minFare: 1500,
      bookingFee: 200,
      nightSurchargePct: 10,
      cancellationFee: 500,
      fixedUsdPrice: null,
    },
  },
  {
    slug: 'bajaji',
    name: 'Bajaji',
    description: 'Covered 3-wheeler for 1–3 passengers',
    icon: 'car-front',
    capacity: 3,
    sortOrder: 2,
    arushaFare: {
      baseFare: 1500,
      perKm: 900,
      perMin: 80,
      minFare: 2500,
      bookingFee: 300,
      nightSurchargePct: 10,
      cancellationFee: 1000,
      fixedUsdPrice: null,
    },
  },
  {
    slug: 'economy',
    name: 'Economy Car',
    description: 'Affordable everyday sedan for up to 4 passengers',
    icon: 'car',
    capacity: 4,
    sortOrder: 3,
    arushaFare: {
      baseFare: 3000,
      perKm: 1300,
      perMin: 120,
      minFare: 5000,
      bookingFee: 500,
      nightSurchargePct: 15,
      cancellationFee: 2000,
      fixedUsdPrice: null,
    },
  },
  {
    slug: 'comfort',
    name: 'Comfort Car',
    description: 'Spacious AC car with top-rated drivers',
    icon: 'sparkles',
    capacity: 4,
    sortOrder: 4,
    arushaFare: {
      baseFare: 4500,
      perKm: 1800,
      perMin: 150,
      minFare: 7000,
      bookingFee: 800,
      nightSurchargePct: 15,
      cancellationFee: 3000,
      fixedUsdPrice: null,
    },
  },
  {
    slug: 'safari_van',
    name: 'Safari Van / 4x4',
    description: 'Group & luggage van for up to 7 passengers',
    icon: 'truck',
    capacity: 7,
    sortOrder: 5,
    arushaFare: {
      baseFare: 10000,
      perKm: 3000,
      perMin: 250,
      minFare: 20000,
      bookingFee: 1500,
      nightSurchargePct: 15,
      cancellationFee: 5000,
      fixedUsdPrice: 45,
    },
  },
  {
    slug: 'airport_transfer',
    name: 'Airport Transfer (JRO / ARK)',
    description: 'Fixed-rate meet & greet with flight tracking',
    icon: 'plane',
    capacity: 4,
    sortOrder: 6,
    arushaFare: {
      baseFare: 35000,
      perKm: 1500,
      perMin: 100,
      minFare: 45000,
      bookingFee: 2000,
      nightSurchargePct: 0,
      cancellationFee: 5000,
      fixedUsdPrice: 35,
    },
  },
];

let defaultsEnsured = false;

export const ensurePlatformDefaults = async (): Promise<void> => {
  if (defaultsEnsured) return;
  try {
    // 1. Vehicle types & Arusha fares
    for (const vt of VEHICLE_TYPE_DEFAULTS) {
      const record = await prisma.vehicleType.upsert({
        where: { slug: vt.slug },
        update: {},
        create: {
          slug: vt.slug,
          name: vt.name,
          description: vt.description,
          icon: vt.icon,
          capacity: vt.capacity,
          sortOrder: vt.sortOrder,
          isActive: true,
        },
      });

      await prisma.fareConfig.upsert({
        where: {
          vehicleTypeId_city: {
            vehicleTypeId: record.id,
            city: 'Arusha',
          },
        },
        update: {},
        create: {
          vehicleTypeId: record.id,
          city: 'Arusha',
          baseFare: vt.arushaFare.baseFare,
          perKm: vt.arushaFare.perKm,
          perMin: vt.arushaFare.perMin,
          minFare: vt.arushaFare.minFare,
          bookingFee: vt.arushaFare.bookingFee,
          nightSurchargePct: vt.arushaFare.nightSurchargePct,
          cancellationFee: vt.arushaFare.cancellationFee,
          fixedUsdPrice: vt.arushaFare.fixedUsdPrice,
          isActive: true,
        },
      });
    }

    // 2. Default Commission Rules (if none exist)
    const rideRuleCount = await prisma.commissionRule.count({
      where: { target: 'RIDE', city: null, vehicleTypeId: null, driverId: null },
    });
    if (rideRuleCount === 0) {
      await prisma.commissionRule.create({
        data: { target: 'RIDE', ratePercent: 15, isActive: true },
      });
    }

    const bookingRuleCount = await prisma.commissionRule.count({
      where: { target: 'BOOKING', city: null, vehicleTypeId: null, driverId: null },
    });
    if (bookingRuleCount === 0) {
      await prisma.commissionRule.create({
        data: { target: 'BOOKING', ratePercent: 10, isActive: true },
      });
    }

    // 3. Payment Provider Configs
    const providers = [
      {
        provider: 'AZAMPAY' as const,
        displayName: 'AzamPay (Tanzania: M-Pesa, Mixx by Yas, Airtel, Halopesa)',
        isEnabled: true,
        isDefault: true,
        mode: 'sandbox',
        supportedMethods: ['Mpesa', 'TigoPesa', 'AirtelMoney', 'Halopesa', 'Azampesa'],
        sortOrder: 1,
      },
      {
        provider: 'PESAPAL' as const,
        displayName: 'Pesapal (International: Visa, Mastercard & Foreign Cards)',
        isEnabled: true,
        isDefault: false,
        mode: 'sandbox',
        supportedMethods: ['Visa', 'Mastercard', 'Amex', 'Pesapal'],
        sortOrder: 2,
      },
      {
        provider: 'CASH' as const,
        displayName: 'Cash (Pay Driver Directly)',
        isEnabled: true,
        isDefault: false,
        mode: 'live',
        supportedMethods: ['Cash'],
        sortOrder: 3,
      },
      {
        provider: 'MPESA' as const,
        displayName: 'M-Pesa Direct (Daraja)',
        isEnabled: false,
        isDefault: false,
        mode: 'sandbox',
        supportedMethods: ['MPESA'],
        sortOrder: 4,
      },
    ];

    for (const p of providers) {
      await prisma.paymentProviderConfig.upsert({
        where: { provider: p.provider },
        update: {},
        create: p,
      });
    }

    // 4. Platform Settings
    const settings: Array<{ key: string; value: unknown }> = [
      { key: 'pilot_city', value: 'Arusha' },
      { key: 'active_cities', value: ['Arusha'] },
      { key: 'ai_agent_enabled', value: true },
      { key: 'ai_daily_limit', value: 30 },
      { key: 'driver_max_debt_tzs', value: 30000 },
      { key: 'min_payout_tzs', value: 10000 },
      { key: 'tzs_per_usd', value: 2550 },
    ];

    for (const s of settings) {
      await prisma.platformSetting.upsert({
        where: { key: s.key },
        update: {},
        create: { key: s.key, value: s.value as any },
      });
    }

    // 4b. Multi-AI Providers (Super Admin controls which AIs users can select)
    const aiProviders = [
      {
        provider: 'GEMINI' as const,
        displayName: 'Google Gemini',
        modelName: process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
        description: 'Fast bilingual Swahili & English assistant by Google',
        isEnabled: true,
        isDefault: true,
        sortOrder: 1,
      },
      {
        provider: 'OPENAI' as const,
        displayName: 'ChatGPT (OpenAI)',
        modelName: process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
        description: 'OpenAI GPT model for bookings, travel planning & owner copy',
        isEnabled: true,
        isDefault: false,
        sortOrder: 2,
      },
      {
        provider: 'DEEPSEEK' as const,
        displayName: 'DeepSeek AI',
        modelName: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
        description: 'Cost-efficient reasoning & multilingual property assistant',
        isEnabled: true,
        isDefault: false,
        sortOrder: 3,
      },
      {
        provider: 'CLAUDE' as const,
        displayName: 'Anthropic Claude',
        modelName: process.env.ANTHROPIC_MODEL ?? 'claude-3-5-haiku-latest',
        description: 'Natural, polite tenant & guest communication by Anthropic',
        isEnabled: true,
        isDefault: false,
        sortOrder: 4,
      },
      {
        provider: 'BUILTIN' as const,
        displayName: 'NyumbaLink Smart AI',
        modelName: 'nyumbalink-bilingual-v2',
        description: 'Built-in zero-cost Swahili/English/Swanglish engine (always available)',
        isEnabled: true,
        isDefault: false,
        sortOrder: 5,
      },
    ];

    for (const ai of aiProviders) {
      await prisma.aiProviderConfig.upsert({
        where: { provider: ai.provider },
        update: {},
        create: ai,
      });
    }

    // 5. Ensure multi-floor 3D BuildingUnits for Hotels, Lodges, and Self-Contained Rooms
    const multiRoomListings = await prisma.listing.findMany({
      where: {
        category: { in: ['HOTEL', 'LODGE', 'SELF_CONTAINED_ROOM'] },
        units: { none: {} },
      },
      select: {
        id: true,
        category: true,
        price: true,
        currency: true,
        bedrooms: true,
        bathrooms: true,
        amenities: true,
      },
    });

    const viewCycle = ['MOUNTAIN', 'SEA', 'GARDEN', 'CITY'];
    for (const lst of multiRoomListings) {
      const floors = lst.category === 'LODGE' ? 2 : 3;
      const unitsPerFloor = 4;
      const basePrice = Number(lst.price);
      const rows = [];

      for (let f = 0; f < floors; f++) {
        for (let u = 1; u <= unitsPerFloor; u++) {
          const unitNumber = f === 0 ? `G0${u}` : `${f}0${u}`;
          const viewType = viewCycle[(f + u) % viewCycle.length];
          const floorPremium = Math.round(basePrice * f * 0.06);
          const isOccupied = f === 0 && u === 2;
          rows.push({
            listingId: lst.id,
            floorNumber: f,
            unitNumber,
            label:
              lst.category === 'SELF_CONTAINED_ROOM'
                ? `Chumba ${unitNumber} (${f === 0 ? 'Ground' : `Floor ${f}`})`
                : `${viewType.charAt(0) + viewType.slice(1).toLowerCase()} View ${unitNumber}`,
            viewType,
            price: basePrice + floorPremium,
            currency: lst.currency,
            bedrooms: lst.bedrooms ?? 1,
            bathrooms: lst.bathrooms ?? 1,
            hasElevator: floors >= 3,
            hasBalcony: f > 0,
            hasAc: true,
            amenities: lst.amenities ?? ['WiFi', 'Security', 'Water'],
            status: (isOccupied ? 'OCCUPIED' : 'AVAILABLE') as 'OCCUPIED' | 'AVAILABLE',
          });
        }
      }

      await prisma.buildingUnit.createMany({ data: rows, skipDuplicates: true });
      await prisma.listing.update({
        where: { id: lst.id },
        data: { totalFloors: floors },
      });
    }

    defaultsEnsured = true;
    logger.info('✅ Platform defaults (Super Admin, Arusha fares, AzamPay) ensured');
  } catch (err) {
    logger.error('Failed to ensure platform defaults:', err);
  }
};
