import { ListingCategory, Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { config } from '../config';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { estimateAllVehicleOptions, getTzsPerUsd } from './ridePricingService';
import { geocodePlace, haversineMeters } from './routingService';

export interface AgentListingCard {
  id: string;
  title: string;
  description: string;
  category: string;
  city: string;
  region: string;
  address?: string | null;
  priceTzs: number;
  priceUsd: number;
  priceUnit: string;
  nights: number;
  totalEstimatedTzs: number;
  totalEstimatedUsd: number;
  withinBudget: boolean;
  averageRating: number;
  reviewCount: number;
  bedrooms?: number | null;
  bathrooms?: number | null;
  maxGuests?: number | null;
  totalFloors?: number;
  availableUnitsCount?: number;
  amenities: string[];
  ownerName?: string | null;
  isVerified: boolean;
  latitude?: number | null;
  longitude?: number | null;
  distanceKm?: number;
  photoUrl?: string;
}

export interface AgentRideContext {
  city: string;
  pickup: { address: string; lat: number; lng: number };
  dropoff: { address: string; lat: number; lng: number };
}

export interface AgentPendingAction {
  type: 'CONFIRM_BOOKING' | 'CONFIRM_RIDE';
  summary: string;
  payload: Record<string, unknown>;
}

export interface AgentReplyPayload {
  conversationId: string;
  reply: string;
  listings: AgentListingCard[];
  rideOptions: Awaited<ReturnType<typeof estimateAllVehicleOptions>>;
  rideContext: AgentRideContext | null;
  pendingAction: AgentPendingAction | null;
  mode: 'gemini' | 'smart-fallback';
}

const FUNCTION_DECLARATIONS = [
  {
    name: 'searchListings',
    description:
      'Search NyumbaLink properties (hotels, lodges, self-contained rooms, restaurants, bars, land) with optional budget in TZS or USD, category, city, and nights.',
    parameters: {
      type: 'OBJECT',
      properties: {
        budget: { type: 'NUMBER', description: 'User budget amount' },
        currency: { type: 'STRING', description: 'TZS or USD' },
        category: {
          type: 'STRING',
          description: 'HOTEL, LODGE, SELF_CONTAINED_ROOM, RESTAURANT, BAR, or LAND',
        },
        city: { type: 'STRING', description: 'City or region name e.g. Arusha, Dar es Salaam, Zanzibar' },
        nights: { type: 'NUMBER', description: 'Number of nights for nightly stays (default 1)' },
        guests: { type: 'NUMBER', description: 'Number of guests' },
      },
    },
  },
  {
    name: 'getListingDetails',
    description:
      'Get full accurate details for a single listing by ID (address, amenities, bedrooms, bathrooms, max guests, owner name, rating, coordinates).',
    parameters: {
      type: 'OBJECT',
      properties: {
        listingId: { type: 'STRING' },
      },
      required: ['listingId'],
    },
  },
  {
    name: 'checkAvailability',
    description:
      'Check if a listing has overlapping bookings for the requested dates.',
    parameters: {
      type: 'OBJECT',
      properties: {
        listingId: { type: 'STRING' },
        checkIn: { type: 'STRING', description: 'ISO date YYYY-MM-DD' },
        checkOut: { type: 'STRING', description: 'ISO date YYYY-MM-DD' },
      },
      required: ['listingId'],
    },
  },
  {
    name: 'getVehicleOptions',
    description:
      'Estimate NyumbaRide transport options (Boda boda, Bajaji, Economy, Comfort, Safari Van, Airport Transfer) between pickup and dropoff.',
    parameters: {
      type: 'OBJECT',
      properties: {
        pickupQuery: { type: 'STRING', description: 'Pickup place name e.g. Kilimanjaro Airport, Clock Tower' },
        dropoffQuery: { type: 'STRING', description: 'Dropoff place or hotel name e.g. Mount Meru View Hotel, Njiro' },
        city: { type: 'STRING', description: 'City name (default Arusha)' },
      },
      required: ['dropoffQuery'],
    },
  },
  {
    name: 'prepareBooking',
    description:
      'Prepare a booking confirmation card for a specific listing ID. Always call this before booking so the user can confirm.',
    parameters: {
      type: 'OBJECT',
      properties: {
        listingId: { type: 'STRING' },
        nights: { type: 'NUMBER' },
        guests: { type: 'NUMBER' },
      },
      required: ['listingId'],
    },
  },
  {
    name: 'prepareRide',
    description:
      'Prepare a ride confirmation card for a specific vehicle slug (boda, bajaji, economy, comfort, safari_van, airport_transfer). Always call this so the user can confirm.',
    parameters: {
      type: 'OBJECT',
      properties: {
        vehicleSlug: { type: 'STRING' },
        pickupQuery: { type: 'STRING' },
        dropoffQuery: { type: 'STRING' },
        flightNumber: { type: 'STRING' },
        city: { type: 'STRING' },
      },
      required: ['vehicleSlug', 'dropoffQuery'],
    },
  },
  {
    name: 'getRideStatus',
    description:
      'Get the current active ride status, driver name, phone, vehicle plate, live driver location, and start PIN for the logged-in user.',
    parameters: {
      type: 'OBJECT',
      properties: {
        rideId: { type: 'STRING' },
      },
    },
  },
  {
    name: 'convertCurrency',
    description: 'Convert an amount between TZS and USD.',
    parameters: {
      type: 'OBJECT',
      properties: {
        amount: { type: 'NUMBER' },
        from: { type: 'STRING' },
      },
      required: ['amount', 'from'],
    },
  },
];

async function runToolSearchListings(args: {
  budget?: number;
  currency?: string;
  category?: string;
  city?: string;
  keyword?: string;
  nights?: number;
  guests?: number;
  sortCheapest?: boolean;
  userLat?: number;
  userLng?: number;
}): Promise<{ listings: AgentListingCard[]; budgetTzs?: number; tzsPerUsd: number }> {
  const tzsPerUsd = await getTzsPerUsd();
  const nights = Math.max(1, Math.round(args.nights ?? 1));
  const budgetTzs =
    args.budget && args.budget > 0
      ? args.currency?.toUpperCase() === 'USD'
        ? args.budget * tzsPerUsd
        : args.budget
      : undefined;

  const where: Prisma.ListingWhereInput = { isActive: true };
  if (
    args.category &&
    ['HOTEL', 'LODGE', 'SELF_CONTAINED_ROOM', 'RESTAURANT', 'BAR', 'LAND'].includes(
      args.category.toUpperCase()
    )
  ) {
    where.category = args.category.toUpperCase() as ListingCategory;
  }
  const andFilters: Prisma.ListingWhereInput[] = [];
  if (args.city && args.city.trim()) {
    andFilters.push({
      OR: [
        { city: { contains: args.city.trim(), mode: 'insensitive' } },
        { region: { contains: args.city.trim(), mode: 'insensitive' } },
      ],
    });
  }
  if (args.keyword && args.keyword.trim()) {
    const kw = args.keyword.trim();
    andFilters.push({
      OR: [
        { title: { contains: kw, mode: 'insensitive' } },
        { description: { contains: kw, mode: 'insensitive' } },
        { amenities: { has: kw } },
      ],
    });
  }
  if (args.guests && args.guests > 0) {
    andFilters.push({
      OR: [{ maxGuests: null }, { maxGuests: { gte: Math.round(args.guests) } }],
    });
  }
  if (andFilters.length > 0) {
    where.AND = andFilters;
  }

  const raw = await prisma.listing.findMany({
    where,
    include: {
      photos: { orderBy: { order: 'asc' }, take: 1 },
      owner: { select: { name: true, idVerificationStatus: true } },
      units: { where: { status: 'AVAILABLE' }, select: { id: true } },
    },
    take: 50,
  });

  const mapped: AgentListingCard[] = raw.map((l) => {
    const priceTzs = Number(l.price);
    const priceUsd = Number((priceTzs / tzsPerUsd).toFixed(2));
    const totalEstimatedTzs = l.priceUnit === 'night' ? priceTzs * nights : priceTzs;
    const totalEstimatedUsd = Number((totalEstimatedTzs / tzsPerUsd).toFixed(2));
    const distanceKm =
      args.userLat != null &&
      args.userLng != null &&
      l.latitude != null &&
      l.longitude != null
        ? Number((haversineMeters(args.userLat, args.userLng, l.latitude, l.longitude) / 1000).toFixed(1))
        : undefined;
    return {
      id: l.id,
      title: l.title,
      description: l.description.slice(0, 140),
      category: l.category,
      city: l.city,
      region: l.region,
      address: l.address,
      priceTzs,
      priceUsd,
      priceUnit: l.priceUnit,
      nights,
      totalEstimatedTzs,
      totalEstimatedUsd,
      withinBudget: budgetTzs ? totalEstimatedTzs <= budgetTzs : true,
      averageRating: l.averageRating,
      reviewCount: l.reviewCount,
      bedrooms: l.bedrooms,
      bathrooms: l.bathrooms,
      maxGuests: l.maxGuests,
      totalFloors: l.totalFloors,
      availableUnitsCount: l.units.length,
      amenities: (l.amenities ?? []).slice(0, 6),
      ownerName: l.owner?.name ?? null,
      isVerified: l.isVerified || l.owner?.idVerificationStatus === 'VERIFIED',
      latitude: l.latitude,
      longitude: l.longitude,
      distanceKm,
      photoUrl: l.photos[0]?.url,
    };
  });

  const within = mapped
    .filter((m) => m.withinBudget)
    .sort((a, b) => {
      if (args.sortCheapest) return a.totalEstimatedTzs - b.totalEstimatedTzs;
      if (a.distanceKm != null && b.distanceKm != null) {
        return a.distanceKm - b.distanceKm;
      }
      return b.averageRating - a.averageRating;
    });

  if (within.length > 0) {
    return { listings: within.slice(0, 5), budgetTzs, tzsPerUsd };
  }

  const closest = [...mapped]
    .sort((a, b) => a.totalEstimatedTzs - b.totalEstimatedTzs)
    .slice(0, 4);
  return { listings: closest, budgetTzs, tzsPerUsd };
}

const BARE_CITY_NAMES = new Set([
  'arusha',
  'dar es salaam',
  'dar',
  'zanzibar',
  'mwanza',
  'dodoma',
  'moshi',
  'kilimanjaro',
  'tanga',
  'mbeya',
  'morogoro',
]);

async function resolveSmartPlace(query: string, city: string) {
  const clean = query.replace(/\s+in\s+[a-z\s]+$/i, '').trim();
  if (clean.length >= 3 && !BARE_CITY_NAMES.has(clean.toLowerCase())) {
    const matchingListing = await prisma.listing.findFirst({
      where: {
        isActive: true,
        latitude: { not: null },
        longitude: { not: null },
        title: { contains: clean, mode: 'insensitive' },
      },
      select: { title: true, city: true, latitude: true, longitude: true },
    });
    if (matchingListing && matchingListing.latitude != null && matchingListing.longitude != null) {
      return {
        name: `${matchingListing.title} (${matchingListing.city})`,
        lat: matchingListing.latitude,
        lng: matchingListing.longitude,
      };
    }
  }
  return geocodePlace(clean || query, city);
}

async function runToolVehicleOptions(args: {
  pickupQuery?: string;
  dropoffQuery: string;
  city?: string;
  userLat?: number;
  userLng?: number;
}) {
  const city = args.city || 'Arusha';
  let pickupLat = args.userLat ?? -3.3694;
  let pickupLng = args.userLng ?? 36.6946;
  let pickupName = args.userLat != null ? 'Your current GPS location' : `${city} City Centre`;

  if (args.pickupQuery) {
    const geo = await resolveSmartPlace(args.pickupQuery, city);
    if (geo) {
      pickupLat = geo.lat;
      pickupLng = geo.lng;
      pickupName = geo.name;
    }
  }

  const dropGeo = await resolveSmartPlace(args.dropoffQuery, city);
  const dropoffLat = dropGeo?.lat ?? -3.3869;
  const dropoffLng = dropGeo?.lng ?? 36.683;
  const dropoffName = dropGeo?.name ?? args.dropoffQuery;

  const options = await estimateAllVehicleOptions({
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    city,
  });

  const context: AgentRideContext = {
    city,
    pickup: { address: pickupName, lat: pickupLat, lng: pickupLng },
    dropoff: { address: dropoffName, lat: dropoffLat, lng: dropoffLng },
  };

  return {
    ...context,
    options,
  };
}

function detectSwahiliText(text: string): boolean {
  const lower = text.toLowerCase();
  const words = [
    'habari',
    'mambo',
    'vipi',
    'shikamoo',
    'hujambo',
    'asante',
    'karibu',
    'nina',
    'nataka',
    'naomba',
    'nahitaji',
    'ninahitaji',
    'tafuta',
    'nitafutie',
    'nipatie',
    'nipe',
    'niitie',
    'nipeleke',
    'peleka',
    'chumba',
    'vyumba',
    'nyumba',
    'kupangisha',
    'hoteli',
    'kiwanja',
    'ardhi',
    'shamba',
    'ghorofa',
    'bei',
    'nafuu',
    'rahisi',
    'shilingi',
    'elfu',
    'laki',
    'milioni',
    'buku',
    'usafiri',
    'uwanja',
    'ndege',
    'kwenda',
    'kutoka',
    'wapi',
    'malipo',
    'lipa',
    'mwenye',
    'dalali',
    'je',
    'kuna',
    'ngapi',
    'gani',
    'msaada',
    'dereva',
    'fika',
    'muda',
    'popote',
    'picha',
    'kujitegemea',
    'usiku',
    'mwezi',
  ];
  const padded = ` ${lower.replace(/[^\p{L}\p{N}\s]/gu, ' ')} `;
  return words.some((w) => padded.includes(` ${w} `));
}

function parseBudget(lower: string): { budget?: number; currency: 'TZS' | 'USD' } {
  const currency: 'TZS' | 'USD' =
    lower.includes('$') || lower.includes('usd') || lower.includes('dollar') || lower.includes('dola')
      ? 'USD'
      : 'TZS';

  // Handle Swahili prefix forms like "laki 2", "elfu 50", "milioni 1.5", "buku 30"
  const prefixMatch = lower.match(/(laki|elfu|milioni|buku)\s*(\d[\d.,]*)/);
  if (prefixMatch) {
    const val = parseFloat(prefixMatch[2].replace(/,/g, ''));
    if (Number.isFinite(val)) {
      const unit = prefixMatch[1];
      if (unit === 'laki') return { budget: val * 100_000, currency };
      if (unit === 'elfu' || unit === 'buku') return { budget: val * 1_000, currency };
      if (unit === 'milioni') return { budget: val * 1_000_000, currency };
    }
  }

  // Handle suffix forms like "250k", "50,000", "2m", "50 elfu", "2 laki"
  const suffixMatch = lower.match(/(\d[\d,_.]*)\s*(k|m|elfu|laki|milioni|buku)?/);
  if (suffixMatch) {
    const val = parseFloat(suffixMatch[1].replace(/[,_]/g, ''));
    if (Number.isFinite(val)) {
      const unit = suffixMatch[2];
      if (unit === 'k' || unit === 'elfu' || unit === 'buku') return { budget: val * 1_000, currency };
      if (unit === 'laki') return { budget: val * 100_000, currency };
      if (unit === 'm' || unit === 'milioni') return { budget: val * 1_000_000, currency };
      return { budget: val, currency };
    }
  }

  return { budget: undefined, currency };
}

function extractRideEndpoints(text: string): { pickupQuery?: string; dropoffQuery?: string } {
  const fromMatch = text.match(/(?:from|kutoka)\s+([^,?.!]+?)(?=\s+(?:to|kwenda|mpaka|hadi)\s+|$)/i);
  const toMatch = text.match(/(?:to|kwenda|mpaka|hadi)\s+([^?.!]+)$/i);
  return {
    pickupQuery: fromMatch?.[1]?.trim(),
    dropoffQuery: toMatch?.[1]?.trim(),
  };
}

function parseFallbackIntent(text: string) {
  const lower = text.toLowerCase();
  const { budget, currency } = parseBudget(lower);

  let category: string | undefined;
  if (/\blodge(s)?\b/i.test(lower)) category = 'LODGE';
  else if (/\bhotel(i|s)?\b/i.test(lower)) category = 'HOTEL';
  else if (
    /\b(room|rooms|chumba|vyumba|self[\s-]?contained|kujitegemea)\b/i.test(lower)
  ) {
    category = 'SELF_CONTAINED_ROOM';
  } else if (/\b(land|ardhi|kiwanja|viwanja|plot|plots|shamba)\b/i.test(lower)) {
    category = 'LAND';
  } else if (/\b(restaurant|restaurants|chakula|mgahawa)\b/i.test(lower)) {
    category = 'RESTAURANT';
  } else if (/\b(bar|bars|baa)\b/i.test(lower)) {
    category = 'BAR';
  }

  const cities = [
    'Arusha',
    'Dar es Salaam',
    'Zanzibar',
    'Mwanza',
    'Dodoma',
    'Moshi',
    'Kilimanjaro',
    'Tanga',
    'Mbeya',
    'Morogoro',
  ];
  const city =
    cities.find((c) => lower.includes(c.toLowerCase())) ??
    (lower.includes('dar') ? 'Dar es Salaam' : undefined);

  const wantsAnyCity =
    lower.includes('popote') ||
    lower.includes('tanzania') ||
    lower.includes('anywhere') ||
    lower.includes('all cities');

  const sortCheapest =
    lower.includes('cheap') ||
    lower.includes('lowest') ||
    lower.includes('budget') ||
    lower.includes('nafuu') ||
    lower.includes('rahisi') ||
    lower.includes('bei ndogo') ||
    lower.includes('bei ya chini');

  const asksCurrency =
    (lower.includes('convert') ||
      lower.includes('badilisha') ||
      lower.includes('rate') ||
      lower.includes('exchange') ||
      lower.includes('shilingi ngapi') ||
      lower.includes('how much in')) &&
    (lower.includes('usd') || lower.includes('$') || lower.includes('tzs') || lower.includes('dollar') || lower.includes('dola'));

  const wantsRideStatus =
    ((lower.includes('driver') || lower.includes('dereva') || /\bpin\b/i.test(lower)) &&
      (lower.includes('where') ||
        lower.includes('wapi') ||
        lower.includes('status') ||
        lower.includes('fika') ||
        lower.includes('arrived'))) ||
    lower.includes('track my ride');

  const wantsRide =
    !wantsRideStatus &&
    !asksCurrency &&
    (lower.includes('ride') ||
      lower.includes('taxi') ||
      lower.includes('bolt') ||
      lower.includes('boda') ||
      lower.includes('bajaji') ||
      lower.includes('usafiri') ||
      lower.includes('safari van') ||
      lower.includes('airport') ||
      lower.includes('uwanja wa ndege') ||
      lower.includes('pickup') ||
      /\bjro\b/i.test(lower) ||
      lower.includes('nipeleke') ||
      lower.includes('kwenda') ||
      lower.includes('take me'));

  const isAirportPickup =
    lower.includes('airport') ||
    lower.includes('uwanja wa ndege') ||
    /\bjro\b/i.test(lower) ||
    /\bark\b/i.test(lower) ||
    /\bkia\b/i.test(lower) ||
    lower.includes('pickup');

  const asksPayment =
    lower.includes('pay') ||
    lower.includes('payment') ||
    lower.includes('malipo') ||
    lower.includes('lipa') ||
    lower.includes('mpesa') ||
    lower.includes('m-pesa') ||
    lower.includes('azampay') ||
    lower.includes('azam pay') ||
    lower.includes('tigo') ||
    lower.includes('airtel');

  const asksOwnerDirect =
    lower.includes('owner') ||
    lower.includes('landlord') ||
    lower.includes('broker') ||
    lower.includes('dalali') ||
    lower.includes('mwenye nyumba') ||
    lower.includes('contact') ||
    lower.includes('whatsapp') ||
    lower.includes('piga simu');

  const asksFloorsOr3D =
    lower.includes('floor') ||
    lower.includes('ghorofa') ||
    lower.includes('3d') ||
    lower.includes('360') ||
    lower.includes('panoram') ||
    lower.includes('elevator') ||
    lower.includes('lift');

  const asksCancellation =
    lower.includes('cancel') ||
    lower.includes('refund') ||
    lower.includes('ghairi') ||
    lower.includes('rudisha pesa') ||
    lower.includes('rejesha') ||
    lower.includes('kukatisha');

  const asksVerificationSafety =
    lower.includes('safe') ||
    lower.includes('scam') ||
    lower.includes('verify') ||
    lower.includes('verified') ||
    lower.includes('usalama') ||
    lower.includes('uthibitisho') ||
    lower.includes('uhakika') ||
    lower.includes('hati') ||
    lower.includes('title deed') ||
    /\bnida\b/i.test(lower);

  const asksRegisterOwnerOrDriver =
    ((lower.includes('list my') ||
      lower.includes('upload') ||
      lower.includes('register') ||
      lower.includes('become') ||
      lower.includes('sajili') ||
      lower.includes('pakia') ||
      lower.includes('kuwa')) &&
      (lower.includes('property') ||
        lower.includes('hotel') ||
        lower.includes('driver') ||
        lower.includes('owner') ||
        lower.includes('nyumba') ||
        lower.includes('dereva') ||
        lower.includes('mwenye'))) ||
    false;

  const asksBookingHow =
    !budget &&
    !category &&
    (lower.includes('how to book') ||
      lower.includes('how do i book') ||
      lower.includes('book a') ||
      lower.includes('nawekaje nafasi') ||
      lower.includes('kuweka nafasi') ||
      lower.includes('check-in') ||
      lower.includes('check in'));

  const AMENITY_KEYWORD_MAP: Array<[RegExp, string]> = [
    [/\bwifi\b|wi-fi|internet|mtandao/i, 'WiFi'],
    [/\bpool\b|swimming|bwawa/i, 'Pool'],
    [/\bbreakfast\b|kifungua kinywa/i, 'Breakfast'],
    [/\bparking\b|maegesho/i, 'Parking'],
    [/\bsea view\b|bahari/i, 'Sea View'],
    [/\bmountain view\b|mlima/i, 'Mountain View'],
    [/\bgym\b/i, 'Gym'],
    [/\bac\b|air conditioning|kiyoyozi/i, 'AC'],
    [/\bsafari\b|game drive/i, 'Game Drives'],
  ];
  const matchedKeyword = AMENITY_KEYWORD_MAP.find(([rx]) => rx.test(lower))?.[1];

  const isGreetingOrHow =
    (!category &&
      !budget &&
      !wantsRide &&
      !wantsRideStatus &&
      !asksPayment &&
      !asksCurrency &&
      !asksOwnerDirect &&
      !asksFloorsOr3D &&
      !asksCancellation &&
      !asksVerificationSafety &&
      !asksRegisterOwnerOrDriver &&
      !asksBookingHow &&
      !matchedKeyword &&
      (lower.length < 30 ||
        lower.includes('how does') ||
        lower.includes('inafanya kazi') ||
        lower.includes('nyumbalink ni nini') ||
        lower.includes('help') ||
        lower.includes('msaada') ||
        lower.includes('habari') ||
        lower.includes('hello') ||
        lower.includes('hi ') ||
        lower === 'hi' ||
        lower.includes('mambo'))) ||
    false;

  const hasPropertySearchVerb =
    /\b(find|search|show|stay|stays|accommodation|place|places|property|properties|rent|tafuta|nitafutie|pata|mahali|malazi)\b/i.test(
      lower
    );

  const hasExplicitSearchSignal = Boolean(
    category ||
      budget ||
      city ||
      sortCheapest ||
      matchedKeyword ||
      (wantsAnyCity && hasPropertySearchVerb)
  );

  const isSwahili = detectSwahiliText(text);

  return {
    budget,
    currency,
    category,
    city,
    wantsAnyCity,
    sortCheapest,
    matchedKeyword,
    hasExplicitSearchSignal,
    wantsRide,
    wantsRideStatus,
    isAirportPickup,
    asksPayment,
    asksCurrency,
    asksOwnerDirect,
    asksFloorsOr3D,
    asksCancellation,
    asksVerificationSafety,
    asksRegisterOwnerOrDriver,
    asksBookingHow,
    isGreetingOrHow,
    isSwahili,
  };
}

export const runAgentChat = async (params: {
  userId?: string;
  guestSessionId?: string;
  conversationId?: string;
  message: string;
  userLat?: number;
  userLng?: number;
  cityHint?: string;
}): Promise<AgentReplyPayload> => {
  await ensurePlatformDefaults();

  const [enabledSetting, limitSetting] = await Promise.all([
    prisma.platformSetting.findUnique({ where: { key: 'ai_agent_enabled' } }),
    prisma.platformSetting.findUnique({ where: { key: 'ai_daily_limit' } }),
  ]);

  if (enabledSetting && enabledSetting.value === false) {
    throw new Error('Ask Nyumba assistant is temporarily paused by administrator.');
  }

  const dailyLimit = Number(limitSetting?.value ?? 30);
  const userKey = params.userId ?? params.guestSessionId ?? 'anonymous';
  const dateKey = new Date().toISOString().slice(0, 10);

  const usage = await prisma.agentUsage.upsert({
    where: { userKey_dateKey: { userKey, dateKey } },
    update: { messageCount: { increment: 1 } },
    create: { userKey, dateKey, messageCount: 1 },
  });

  if (usage.messageCount > dailyLimit) {
    throw new Error(`Daily assistant limit (${dailyLimit} messages) reached. Try again tomorrow.`);
  }

  let convo = params.conversationId
    ? await prisma.agentConversation.findUnique({
        where: { id: params.conversationId },
        include: { messages: { orderBy: { createdAt: 'asc' }, take: 12 } },
      })
    : null;

  if (!convo) {
    convo = await prisma.agentConversation.create({
      data: {
        userId: params.userId ?? null,
        guestSessionId: params.guestSessionId ?? null,
        title: params.message.slice(0, 60),
      },
      include: { messages: true },
    });
  }

  await prisma.agentMessage.create({
    data: {
      conversationId: convo.id,
      role: 'user',
      content: params.message,
    },
  });

  let listings: AgentListingCard[] = [];
  let rideOptions: Awaited<ReturnType<typeof estimateAllVehicleOptions>> = [];
  let rideContext: AgentRideContext | null = null;
  let pendingAction: AgentPendingAction | null = null;
  let reply = '';
  let mode: 'gemini' | 'smart-fallback' = 'smart-fallback';

  if (config.gemini.apiKey) {
    try {
      mode = 'gemini';
      const enabledPayments = await prisma.paymentProviderConfig.findMany({
        where: { isEnabled: true },
        orderBy: { sortOrder: 'asc' },
        select: { displayName: true },
      });
      const paymentList = enabledPayments.map((p) => p.displayName).join(', ') || 'AzamPay, M-Pesa, Cash';
      const systemText =
        `You are "Ask Nyumba", the bilingual (English & Swahili) booking and transport assistant for NyumbaLink Tanzania (pilot city: Arusha). ` +
        `User location hint: ${params.cityHint ?? 'Arusha'} (${params.userLat ?? -3.3869}, ${params.userLng ?? 36.683}). ` +
        `Always reply strictly in the customer's language (Swahili if they write Swahili, English if they write English). ` +
        `Platform facts: Enabled payment methods are [${paymentList}]. Customers connect directly with verified owners via WhatsApp/Phone/In-App Chat with zero broker (dalali) fees. Multi-story buildings offer an interactive 3D Building & Room Selector (floor number, room view, 360° preview). ` +
        `Always provide complete, accurate information returned by your tools: exact price in TZS & USD, price unit (per night / month / sale), address, rating, bedrooms/floors/amenities, and for rides: exact pickup, dropoff, distance (km), ETA (min), and fare in TZS & USD. ` +
        `Never invent prices, addresses, or driver locations. ` +
        `Never book or request a ride without first calling prepareBooking or prepareRide so the user sees a confirmation button.`;

      const contents: Array<Record<string, unknown>> = [
        ...convo.messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        { role: 'user', parts: [{ text: params.message }] },
      ];

      for (let step = 0; step < 4; step++) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${config.gemini.model}:generateContent?key=${encodeURIComponent(
            config.gemini.apiKey
          )}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemText }] },
              contents,
              tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
            }),
          }
        );

        const data = (await res.json()) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                text?: string;
                functionCall?: { name: string; args?: Record<string, any> };
              }>;
            };
          }>;
        };

        const parts = data.candidates?.[0]?.content?.parts ?? [];
        const fnCall = parts.find((p) => p.functionCall)?.functionCall;

        if (!fnCall) {
          reply = parts.map((p) => p.text ?? '').join('\n').trim();
          break;
        }

        let toolResult: unknown = {};
        const args = fnCall.args ?? {};

        if (fnCall.name === 'searchListings') {
          const resSearch = await runToolSearchListings({
            ...args,
            userLat: params.userLat,
            userLng: params.userLng,
          });
          listings = resSearch.listings;
          toolResult = resSearch;
        } else if (fnCall.name === 'getListingDetails') {
          const l = await prisma.listing.findUnique({
            where: { id: args.listingId },
            include: {
              photos: { orderBy: { order: 'asc' }, take: 3 },
              owner: { select: { name: true, idVerificationStatus: true } },
            },
          });
          toolResult = l
            ? {
                ...l,
                price: Number(l.price),
              }
            : { error: 'Listing not found' };
        } else if (fnCall.name === 'checkAvailability') {
          const checkIn = args.checkIn ? new Date(args.checkIn) : new Date();
          const checkOut = args.checkOut
            ? new Date(args.checkOut)
            : new Date(checkIn.getTime() + 86400000);
          const overlap = await prisma.booking.count({
            where: {
              listingId: args.listingId,
              status: { in: ['PENDING', 'CONFIRMED', 'PAID'] },
              checkIn: { lt: checkOut },
              checkOut: { gt: checkIn },
            },
          });
          toolResult = {
            available: overlap === 0,
            overlappingBookings: overlap,
            checkIn: checkIn.toISOString().slice(0, 10),
            checkOut: checkOut.toISOString().slice(0, 10),
          };
        } else if (fnCall.name === 'getVehicleOptions') {
          const resRide = await runToolVehicleOptions({
            pickupQuery: args.pickupQuery,
            dropoffQuery: args.dropoffQuery || params.cityHint || 'Arusha',
            city: args.city || params.cityHint || 'Arusha',
            userLat: params.userLat,
            userLng: params.userLng,
          });
          rideOptions = resRide.options;
          rideContext = { city: resRide.city, pickup: resRide.pickup, dropoff: resRide.dropoff };
          toolResult = resRide;
        } else if (fnCall.name === 'prepareBooking') {
          const l = await prisma.listing.findUnique({ where: { id: args.listingId } });
          if (l) {
            const nights = Math.max(1, Math.round(args.nights ?? 1));
            const totalPrice = l.priceUnit === 'night' ? Number(l.price) * nights : Number(l.price);
            pendingAction = {
              type: 'CONFIRM_BOOKING',
              summary: `Book "${l.title}" (${nights} ${l.priceUnit}) for ${totalPrice.toLocaleString()} ${l.currency}`,
              payload: {
                listingId: l.id,
                nights,
                guests: args.guests ?? 1,
                totalPrice,
                currency: l.currency,
              },
            };
            toolResult = pendingAction;
          } else {
            toolResult = { error: 'Listing not found' };
          }
        } else if (fnCall.name === 'prepareRide') {
          const resRide = await runToolVehicleOptions({
            pickupQuery: args.pickupQuery,
            dropoffQuery: args.dropoffQuery || 'Arusha',
            city: args.city || params.cityHint || 'Arusha',
            userLat: params.userLat,
            userLng: params.userLng,
          });
          rideOptions = resRide.options;
          rideContext = { city: resRide.city, pickup: resRide.pickup, dropoff: resRide.dropoff };
          const chosen =
            resRide.options.find((o) => o.slug === args.vehicleSlug) ?? resRide.options[1] ?? resRide.options[0];
          if (chosen) {
            pendingAction = {
              type: 'CONFIRM_RIDE',
              summary: `Request ${chosen.name} from ${resRide.pickup.address} to ${resRide.dropoff.address} (~${chosen.estimatedFareTzs.toLocaleString()} TZS / $${chosen.estimatedFareUsd})`,
              payload: {
                vehicleTypeId: chosen.vehicleTypeId,
                vehicleName: chosen.name,
                city: resRide.city,
                pickupAddress: resRide.pickup.address,
                pickupLat: resRide.pickup.lat,
                pickupLng: resRide.pickup.lng,
                dropoffAddress: resRide.dropoff.address,
                dropoffLat: resRide.dropoff.lat,
                dropoffLng: resRide.dropoff.lng,
                flightNumber: args.flightNumber ?? null,
                estimatedFareTzs: chosen.estimatedFareTzs,
              },
            };
            toolResult = pendingAction;
          }
        } else if (fnCall.name === 'getRideStatus') {
          if (!params.userId) {
            toolResult = { error: 'User must be logged in to check ride status.' };
          } else {
            const ride = await prisma.ride.findFirst({
              where: args.rideId ? { id: args.rideId, riderId: params.userId } : { riderId: params.userId },
              orderBy: { requestedAt: 'desc' },
              include: {
                vehicleType: true,
                vehicle: true,
                driverUser: {
                  select: {
                    name: true,
                    phone: true,
                    driverProfile: { select: { currentLat: true, currentLng: true, ratingAvg: true } },
                  },
                },
              },
            });
            toolResult = ride
              ? { ...ride, estimatedFare: Number(ride.estimatedFare) }
              : { error: 'No rides found' };
          }
        } else if (fnCall.name === 'convertCurrency') {
          const rate = await getTzsPerUsd();
          const amt = Number(args.amount ?? 0);
          toolResult =
            String(args.from).toUpperCase() === 'USD'
              ? { tzs: Math.round(amt * rate), rate }
              : { usd: Number((amt / rate).toFixed(2)), rate };
        }

        contents.push({ role: 'model', parts: [{ functionCall: fnCall }] });
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: fnCall.name,
                response: { result: toolResult },
              },
            },
          ],
        });
      }
    } catch {
      mode = 'smart-fallback';
    }
  }

  if (!reply) {
    mode = 'smart-fallback';
    const intent = parseFallbackIntent(params.message);
    const city = intent.wantsAnyCity ? undefined : intent.city ?? params.cityHint ?? 'Arusha';

    if (intent.wantsRideStatus) {
      if (!params.userId) {
        reply = intent.isSwahili
          ? 'Tafadhali ingia kwenye akaunti yako kwanza ili nikuonyeshe mahali dereva wako alipo, namba yake ya simu, na Start PIN ya safari.'
          : 'Please log in first so I can check your live driver location, driver phone, plate number, and ride Start PIN.';
      } else {
        const ride = await prisma.ride.findFirst({
          where: { riderId: params.userId },
          orderBy: { requestedAt: 'desc' },
          include: {
            vehicleType: true,
            vehicle: true,
            driverUser: {
              select: {
                name: true,
                phone: true,
                driverProfile: { select: { currentLat: true, currentLng: true, ratingAvg: true } },
              },
            },
          },
        });
        if (!ride) {
          reply = intent.isSwahili
            ? 'Huna safari ya NyumbaRide kwa sasa. Niambie unataka kwenda wapi (mfano "Usafiri kwenda Njiro") nikuombee gari au Bajaji.'
            : 'You do not have an active NyumbaRide right now. Tell me your destination (e.g. "Ride to Njiro") to request a Bajaji, car, or airport transfer.';
        } else {
          const driverName = ride.driverUser?.name ?? (intent.isSwahili ? 'Anatafutwa...' : 'Assigning driver...');
          const plate = ride.vehicle?.plateNumber ? ` (${ride.vehicle.plateNumber})` : '';
          reply = intent.isSwahili
            ? `Hali ya safari yako: *${ride.status}*\n• Kutoka: ${ride.pickupAddress} → Kwenda: ${ride.dropoffAddress}\n• Usafiri: ${ride.vehicleType.name}${plate}\n• Dereva: ${driverName}${ride.driverUser?.phone ? ` (${ride.driverUser.phone})` : ''}\n• Start PIN: ${ride.startPin}\nUnaweza kufuatilia dereva moja kwa moja kwenye ukurasa wa NyumbaRide.`
            : `Your ride status: *${ride.status}*\n• Route: ${ride.pickupAddress} → ${ride.dropoffAddress}\n• Vehicle: ${ride.vehicleType.name}${plate}\n• Driver: ${driverName}${ride.driverUser?.phone ? ` (${ride.driverUser.phone})` : ''}\n• Start PIN: ${ride.startPin}\nYou can track the driver live on the Rides page.`;
        }
      }
    } else if (intent.wantsRide) {
      const { pickupQuery, dropoffQuery } = extractRideEndpoints(params.message);
      const rideRes = await runToolVehicleOptions({
        pickupQuery: pickupQuery || (intent.isAirportPickup ? 'Kilimanjaro Airport' : undefined),
        dropoffQuery: dropoffQuery || (intent.isAirportPickup ? 'Arusha Clock Tower' : params.message),
        city: city ?? 'Arusha',
        userLat: params.userLat,
        userLng: params.userLng,
      });
      rideOptions = rideRes.options;
      rideContext = { city: rideRes.city, pickup: rideRes.pickup, dropoff: rideRes.dropoff };

      const cheapestOption = rideOptions[0];
      reply = intent.isSwahili
        ? `Hapa kuna machaguo sahihi ya NyumbaRide (${rideRes.city}) kutoka ${rideRes.pickup.address} kwenda ${rideRes.dropoff.address}${cheapestOption ? ` (kuanzia TZS ${cheapestOption.estimatedFareTzs.toLocaleString()} / $${cheapestOption.estimatedFareUsd})` : ''}. Bonyeza "Request" chini kuomba moja kwa moja:`
        : `Here are NyumbaRide options in ${rideRes.city} from ${rideRes.pickup.address} to ${rideRes.dropoff.address}${cheapestOption ? ` (starting from TZS ${cheapestOption.estimatedFareTzs.toLocaleString()} / $${cheapestOption.estimatedFareUsd})` : ''}. Tap "Request" below to book immediately and track your driver live:`;
    } else if (intent.asksCurrency && intent.budget) {
      const rate = await getTzsPerUsd();
      if (intent.currency === 'USD') {
        const tzs = Math.round(intent.budget * rate);
        reply = intent.isSwahili
          ? `$${intent.budget.toLocaleString()} USD ni takriban **TZS ${tzs.toLocaleString()}** (kwa kiwango cha sasa cha 1 USD = ${rate.toLocaleString()} TZS).`
          : `$${intent.budget.toLocaleString()} USD is approximately **TZS ${tzs.toLocaleString()}** (at current platform rate: 1 USD = ${rate.toLocaleString()} TZS).`;
      } else {
        const usd = Number((intent.budget / rate).toFixed(2));
        reply = intent.isSwahili
          ? `TZS ${intent.budget.toLocaleString()} ni takriban **$${usd} USD** (1 USD = ${rate.toLocaleString()} TZS).`
          : `TZS ${intent.budget.toLocaleString()} is approximately **$${usd} USD** (1 USD = ${rate.toLocaleString()} TZS).`;
      }
    } else if (intent.asksPayment) {
      const [providers, rate] = await Promise.all([
        prisma.paymentProviderConfig.findMany({
          where: { isEnabled: true },
          orderBy: { sortOrder: 'asc' },
        }),
        getTzsPerUsd(),
      ]);
      const names = providers.map((p) => p.displayName).join(', ') || 'AzamPay, M-Pesa, Tigo Pesa, Airtel Money, Cash';
      reply = intent.isSwahili
        ? `NyumbaLink inakubali njia zifuatazo za malipo zilizowezeshwa sasa hivi: **${names}**. Pia unaweza kubadilisha sarafu kati ya **TZS** na **USD** (1 USD = ${rate.toLocaleString()} TZS) wakati wowote.`
        : `NyumbaLink currently supports these enabled payment methods: **${names}**. You can also toggle prices anytime between **TZS** and **USD** (current rate: 1 USD = ${rate.toLocaleString()} TZS).`;
    } else if (intent.asksOwnerDirect) {
      const searchRes = await runToolSearchListings({
        city,
        category: intent.category,
        userLat: params.userLat,
        userLng: params.userLng,
      });
      listings = searchRes.listings.slice(0, 3);
      reply = intent.isSwahili
        ? `Kwenye NyumbaLink unawasiliana **moja kwa moja na mwenye nyumba** bila dalali wala ada za ziada! Fungua nyumba yoyote hapa chini kubonyeza **WhatsApp**, **Piga Simu**, au **Ujumbe (Chat)** ndani ya mfumo:`
        : `On NyumbaLink you connect **directly with verified property owners** — zero broker/dalali markups! Open any listing below to use one-tap **WhatsApp**, **Phone Call**, or **In-App Chat**:`;
    } else if (intent.asksFloorsOr3D) {
      let searchRes = await runToolSearchListings({
        city,
        userLat: params.userLat,
        userLng: params.userLng,
      });
      if (!searchRes.listings.some((l) => (l.availableUnitsCount ?? 0) > 0 || (l.totalFloors ?? 1) > 1)) {
        searchRes = await runToolSearchListings({
          userLat: params.userLat,
          userLng: params.userLng,
        });
      }
      listings = searchRes.listings
        .sort((a, b) => (b.availableUnitsCount ?? 0) - (a.availableUnitsCount ?? 0))
        .slice(0, 4);
      reply = intent.isSwahili
        ? `Ndiyo! Kwa hoteli, lodge, na nyumba za kupangisha zenye ghorofa, fungua ukurasa wa nyumba kisha utumie **Mwonekano wa 3D (3D Building Selector)** kuona kila ghorofa, namba ya chumba, upande wa view (Bahari/Mlima/Mji), na picha ya 360° kabla ya kuweka nafasi:`
        : `Yes! On multi-story hotels, lodges, and apartments, open any listing to use the interactive **3D Building Selector** — pick your exact floor, room number, view direction, elevator/balcony amenities, and 360° room preview before booking:`;
    } else if (intent.asksCancellation) {
      reply = intent.isSwahili
        ? `Unaweza kughairi (cancel) booking yako muda wowote kabla ya tarehe ya kuingia kupitia ukurasa wa **Bookings**. Kama bado hujalipa au umeghairi ndani ya muda uliokubaliwa na mwenye nyumba, ombi linafutwa bila gharama, na malipo ya AzamPay/M-Pesa yanashughulikiwa kulingana na masharti ya tangazo.`
        : `You can cancel a booking anytime before check-in from your **Bookings** page. Unpaid bookings cancel immediately with zero charge, and paid bookings follow the host's cancellation & refund terms shown on the listing.`;
    } else if (intent.asksVerificationSafety) {
      reply = intent.isSwahili
        ? `Ndiyo! NyumbaLink inathibitisha vitambulisho (NIDA/Passport) vya wamiliki wa nyumba, viwanja (hati miliki) na madereva wote (NyumbaRide). Matangazo yenye tiki ya **Verified** yamekaguliwa, na unaweza kutumia PIN maalum (Start PIN) unapopanda usafiri pamoja na kufuatilia dereva mubashara kwa usalama.`
        : `Yes! NyumbaLink verifies owner & driver IDs (NIDA/Passport/Driving License + LATRA permit for drivers). Look for the **Verified** badge on listings, inspect photos & reviews, and use your private **Start PIN** plus live GPS tracking on every NyumbaRide.`;
    } else if (intent.asksRegisterOwnerOrDriver) {
      reply = intent.isSwahili
        ? `• **Kusajili Nyumba/Lodge/Kiwanja:** Fungua **/become-owner** kisha tumia **/list-property** — huna haja ya kujua Latitude/Longitude, bonyeza tu **Use My Current GPS** au andika jina la kijiji/mtaa!\n• **Kuwa Dereva wa NyumbaRide:** Fungua **/dashboard/driver** kupakia leseni, kibali cha LATRA, na picha ya gari/boda/bajaji.`
        : `• **List a Property or Land:** Visit **/become-owner** and then **/list-property** — no coordinates needed, just tap **Use My Current GPS** or type your street/village!\n• **Become a NyumbaRide Driver:** Visit **/dashboard/driver** to submit your license, LATRA permit, and vehicle details.`;
    } else if (intent.asksBookingHow) {
      reply = intent.isSwahili
        ? `Kuweka nafasi ni rahisi sana:\n1. Chagua nyumba, lodge, au chumba unachotaka (au tumia **3D Building Selector** kwa majengo yenye ghorofa).\n2. Chagua tarehe za kuingia/kutoka na idadi ya wageni.\n3. Bonyeza **Book Now** na ulipe kupitia AzamPay / M-Pesa / Cash, au niambie *"Niandalie booking ya..."* hapa chini!`
        : `Booking on NyumbaLink takes 3 quick steps:\n1. Pick a stay or room (or select an exact floor & room on the **3D Building Selector**).\n2. Choose your check-in/check-out dates and guest count.\n3. Click **Book Now** and complete payment via AzamPay, M-Pesa, or Cash — or ask me to check availability for you right here!`;
    } else if (intent.isGreetingOrHow) {
      reply = intent.isSwahili
        ? `Habari! Mimi ni **Ask Nyumba**, msaidizi wako wa NyumbaLink Tanzania. Ninaweza kukusaidia:\n• Kutafuta hoteli, lodge, vyumba vya kujitegemea, migahawa, au viwanja kwa bajeti yako (mfano: *"Nina 250,000 TZS, nitafutie lodge Arusha"*)\n• Kuomba usafiri wa NyumbaRide (Boda, Bajaji, Gari, Safari Van, Airport Pickup) na kufuatilia dereva mubashara\n• Kukokotoa TZS/USD, malipo ya AzamPay/M-Pesa, na kuwasiliana na mwenye nyumba moja kwa moja.`
        : `Hello! I am **Ask Nyumba**, your bilingual Tanzania travel & property assistant. Ask me to:\n• Find hotels, lodges, self-contained rooms, restaurants, bars, or land by budget (e.g. *"Find me a cheap room in Arusha under 600,000 TZS"*)\n• Request a **NyumbaRide** (Boda, Bajaji, Economy, Comfort, Safari Van, Airport Transfer) with live driver tracking\n• Check payment methods, 3D floor/room views, TZS/USD conversion, or connect directly with verified owners.`;
    } else if (!intent.hasExplicitSearchSignal) {
      reply = intent.isSwahili
        ? `Swali zuri! Kwa maswali maalum nje ya orodha ya moja kwa moja (kama taratibu za kipekee au makubaliano maalum), unaweza kuwasiliana moja kwa moja na mwenye nyumba kupitia WhatsApp/Simu kwenye ukurasa wa tangazo, au timu yetu ya Msaada kwenye **/contact**.\n\nUnaweza pia kuniuliza hapa kuhusu: **bajeti ya chumba/lodge**, **kiwanja**, **huduma (WiFi/Pool)**, **malipo**, **3D ghorofa**, au **usafiri wa NyumbaRide**.`
        : `Great question! For specialized inquiries beyond live property listings and ride quotes, you can message or call the verified property owner directly from any listing page, or reach our Support team on **/contact**.\n\nYou can also ask me right here about: **stays or land by budget**, **amenities (WiFi, Pool, Breakfast)**, **payments**, **3D floor selection**, or booking a **NyumbaRide**!`;
    } else {
      let searchRes = await runToolSearchListings({
        budget: intent.budget,
        currency: intent.currency,
        category: intent.category,
        city,
        keyword: intent.matchedKeyword,
        sortCheapest: intent.sortCheapest,
        userLat: params.userLat,
        userLng: params.userLng,
      });

      let searchedAllFallback = false;
      if (searchRes.listings.length === 0 && city) {
        searchRes = await runToolSearchListings({
          budget: intent.budget,
          currency: intent.currency,
          category: intent.category,
          city: undefined,
          keyword: intent.matchedKeyword,
          sortCheapest: intent.sortCheapest,
          userLat: params.userLat,
          userLng: params.userLng,
        });
        searchedAllFallback = searchRes.listings.length > 0;
      }

      listings = searchRes.listings;
      const areaLabel = searchedAllFallback ? 'Tanzania' : city ?? 'Tanzania';

      if (listings.length === 0) {
        reply = intent.isSwahili
          ? `Samahani, sikupata nyumba, chumba, au kiwanja kinacholingana moja kwa moja katika ${areaLabel}. Jaribu kubadili aina ya nyumba au kuongeza bajeti.`
          : `I couldn't find an exact match in ${areaLabel} right now. Try adjusting your category, budget, or city.`;
      } else if (searchRes.budgetTzs && !listings.some((l) => l.withinBudget)) {
        reply = intent.isSwahili
          ? `Hakuna iliyo chini ya TZS ${searchRes.budgetTzs.toLocaleString()}, lakini hizi ndizo chaguo za bei nafuu zaidi ${searchedAllFallback ? 'nchini Tanzania' : `karibu na ${areaLabel}`}:`
          : `Nothing matched strictly under TZS ${searchRes.budgetTzs.toLocaleString()}, so here are the most affordable options ${searchedAllFallback ? 'across Tanzania' : `near ${areaLabel}`}:`;
      } else {
        const top = listings[0];
        const floorInfo =
          top.availableUnitsCount && top.availableUnitsCount > 0
            ? intent.isSwahili
              ? ` (vyumba ${top.availableUnitsCount} wazi kwenye ghorofa ${top.totalFloors ?? 1})`
              : ` (${top.availableUnitsCount} rooms open across ${top.totalFloors ?? 1} floor(s))`
            : '';
        reply = intent.isSwahili
          ? `Nimepata chaguo ${listings.length} sahihi ${searchRes.budgetTzs ? `ndani ya bajeti yako (TZS ${searchRes.budgetTzs.toLocaleString()}) ` : ''}${searchedAllFallback ? 'nchini Tanzania' : `karibu na ${areaLabel}`}. Ya juu ni **${top.title}** kwa **TZS ${top.priceTzs.toLocaleString()} (~$${top.priceUsd})/${top.priceUnit}**${floorInfo}:`
          : `I found ${listings.length} matching options ${searchRes.budgetTzs ? `within your budget (TZS ${searchRes.budgetTzs.toLocaleString()}) ` : ''}${searchedAllFallback ? 'across Tanzania' : `near ${areaLabel}`}. Top match: **${top.title}** at **TZS ${top.priceTzs.toLocaleString()} (~$${top.priceUsd})/${top.priceUnit}**${floorInfo}:`;
      }
    }
  }

  await prisma.agentMessage.create({
    data: {
      conversationId: convo.id,
      role: 'assistant',
      content: reply,
      metadata: {
        listingsCount: listings.length,
        rideOptionsCount: rideOptions.length,
        pendingAction,
      } as any,
    },
  });

  return {
    conversationId: convo.id,
    reply,
    listings,
    rideOptions,
    rideContext,
    pendingAction,
    mode,
  };
};
