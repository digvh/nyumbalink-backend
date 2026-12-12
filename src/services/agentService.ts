import { ListingCategory, Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { config } from '../config';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { estimateAllVehicleOptions, getTzsPerUsd } from './ridePricingService';
import { geocodePlace, haversineMeters } from './routingService';

export interface AgentListingCard {
  id: string;
  title: string;
  category: string;
  city: string;
  region: string;
  priceTzs: number;
  priceUnit: string;
  totalEstimatedTzs: number;
  withinBudget: boolean;
  averageRating: number;
  distanceKm?: number;
  photoUrl?: string;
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
  nights?: number;
  userLat?: number;
  userLng?: number;
}): Promise<{ listings: AgentListingCard[]; budgetTzs?: number }> {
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
  if (args.city && args.city.trim()) {
    where.OR = [
      { city: { contains: args.city.trim(), mode: 'insensitive' } },
      { region: { contains: args.city.trim(), mode: 'insensitive' } },
    ];
  }

  const raw = await prisma.listing.findMany({
    where,
    include: {
      photos: { orderBy: { order: 'asc' }, take: 1 },
    },
    take: 40,
  });

  const mapped: AgentListingCard[] = raw.map((l) => {
    const priceTzs = Number(l.price);
    const totalEstimatedTzs = l.priceUnit === 'night' ? priceTzs * nights : priceTzs;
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
      category: l.category,
      city: l.city,
      region: l.region,
      priceTzs,
      priceUnit: l.priceUnit,
      totalEstimatedTzs,
      withinBudget: budgetTzs ? totalEstimatedTzs <= budgetTzs : true,
      averageRating: l.averageRating,
      distanceKm,
      photoUrl: l.photos[0]?.url,
    };
  });

  const within = mapped
    .filter((m) => m.withinBudget)
    .sort((a, b) => {
      if (a.distanceKm != null && b.distanceKm != null) {
        return a.distanceKm - b.distanceKm;
      }
      return b.averageRating - a.averageRating;
    });

  if (within.length > 0) {
    return { listings: within.slice(0, 5), budgetTzs };
  }

  // Closest options slightly over budget
  const closest = [...mapped]
    .sort((a, b) => a.totalEstimatedTzs - b.totalEstimatedTzs)
    .slice(0, 4);
  return { listings: closest, budgetTzs };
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
  let pickupName = 'Your current location';

  if (args.pickupQuery) {
    const geo = await geocodePlace(args.pickupQuery, city);
    if (geo) {
      pickupLat = geo.lat;
      pickupLng = geo.lng;
      pickupName = geo.name;
    }
  }

  const dropGeo = await geocodePlace(args.dropoffQuery, city);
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

  return {
    city,
    pickup: { address: pickupName, lat: pickupLat, lng: pickupLng },
    dropoff: { address: dropoffName, lat: dropoffLat, lng: dropoffLng },
    options,
  };
}

// Simple Swahili/English fallback parser when GEMINI_API_KEY is not configured yet
function parseFallbackIntent(text: string) {
  const lower = text.toLowerCase();

  let currency: 'TZS' | 'USD' = lower.includes('$') || lower.includes('usd') || lower.includes('dollar') ? 'USD' : 'TZS';
  let budget: number | undefined;
  const numMatch = lower.match(/(\d[\d,._]*)\s*(k|m|elfu|milioni)?/);
  if (numMatch) {
    const rawNum = parseFloat(numMatch[1].replace(/[,_]/g, ''));
    if (Number.isFinite(rawNum)) {
      const unit = numMatch[2];
      if (unit === 'k' || unit === 'elfu') budget = rawNum * 1000;
      else if (unit === 'm' || unit === 'milioni') budget = rawNum * 1_000_000;
      else budget = rawNum;
    }
  }

  let category: string | undefined;
  if (lower.includes('lodge')) category = 'LODGE';
  else if (lower.includes('hotel') || lower.includes('hoteli')) category = 'HOTEL';
  else if (lower.includes('room') || lower.includes('chumba') || lower.includes('vyumba') || lower.includes('self')) {
    category = 'SELF_CONTAINED_ROOM';
  } else if (lower.includes('land') || lower.includes('ardhi') || lower.includes('kiwanja') || lower.includes('plot')) {
    category = 'LAND';
  } else if (lower.includes('restaurant') || lower.includes('chakula')) category = 'RESTAURANT';
  else if (lower.includes('bar')) category = 'BAR';

  const cities = ['Arusha', 'Dar es Salaam', 'Zanzibar', 'Mwanza', 'Dodoma', 'Moshi', 'Tanga', 'Mbeya'];
  const city = cities.find((c) => lower.includes(c.toLowerCase())) ?? (lower.includes('dar') ? 'Dar es Salaam' : undefined);

  const wantsRide =
    lower.includes('ride') ||
    lower.includes('taxi') ||
    lower.includes('bolt') ||
    lower.includes('boda') ||
    lower.includes('bajaji') ||
    lower.includes('usafiri') ||
    lower.includes('airport') ||
    lower.includes('pickup') ||
    lower.includes('take me');

  const isSwahili =
    lower.includes('nina') ||
    lower.includes('tafuta') ||
    lower.includes('chumba') ||
    lower.includes('karibu') ||
    lower.includes('usafiri') ||
    lower.includes('habari');

  return { budget, currency, category, city, wantsRide, isSwahili };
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

  // Check if AI agent is enabled and enforce daily limit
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

  // Load or create conversation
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
  let pendingAction: AgentPendingAction | null = null;
  let reply = '';
  let mode: 'gemini' | 'smart-fallback' = 'smart-fallback';

  if (config.gemini.apiKey) {
    try {
      mode = 'gemini';
      const systemText =
        `You are "Ask Nyumba", the bilingual (English & Swahili) booking and transport assistant for NyumbaLink Tanzania (pilot city: Arusha). ` +
        `User location hint: ${params.cityHint ?? 'Arusha'} (${params.userLat ?? -3.3869}, ${params.userLng ?? 36.683}). ` +
        `Always reply in the user's language (Swahili or English). ` +
        `Use tools to search real listings and real NyumbaRide fares. Never invent prices or listings. ` +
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
        } else if (fnCall.name === 'getVehicleOptions') {
          const resRide = await runToolVehicleOptions({
            pickupQuery: args.pickupQuery,
            dropoffQuery: args.dropoffQuery || params.cityHint || 'Arusha',
            city: args.city || params.cityHint || 'Arusha',
            userLat: params.userLat,
            userLng: params.userLng,
          });
          rideOptions = resRide.options;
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
          const chosen =
            resRide.options.find((o) => o.slug === args.vehicleSlug) ?? resRide.options[1] ?? resRide.options[0];
          if (chosen) {
            pendingAction = {
              type: 'CONFIRM_RIDE',
              summary: `Request ${chosen.name} from ${resRide.pickup.address} to ${resRide.dropoff.address} (~${chosen.estimatedFareTzs.toLocaleString()} TZS / $${chosen.estimatedFareUsd})`,
              payload: {
                vehicleTypeId: chosen.vehicleTypeId,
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

  // Fallback when GEMINI_API_KEY is missing or request failed
  if (!reply) {
    mode = 'smart-fallback';
    const intent = parseFallbackIntent(params.message);
    const city = intent.city ?? params.cityHint ?? 'Arusha';

    if (intent.wantsRide) {
      const rideRes = await runToolVehicleOptions({
        dropoffQuery: params.message,
        city,
        userLat: params.userLat,
        userLng: params.userLng,
      });
      rideOptions = rideRes.options;
      reply = intent.isSwahili
        ? `Hapa kuna machaguo ya usafiri wa NyumbaRide (${city}) kuelekea ${rideRes.dropoff.address}. Chagua gari, bajaji au boda unayotaka kuomba:`
        : `Here are NyumbaRide transport options in ${city} to ${rideRes.dropoff.address}. Tap any ride below to request it:`;
    } else {
      const searchRes = await runToolSearchListings({
        budget: intent.budget,
        currency: intent.currency,
        category: intent.category,
        city,
        userLat: params.userLat,
        userLng: params.userLng,
      });
      listings = searchRes.listings;

      if (listings.length === 0) {
        reply = intent.isSwahili
          ? `Samahani, sikupata nyumba au lodge zinazolingana moja kwa moja katika ${city}. Jaribu kuongeza bajeti au kubadili eneo.`
          : `I couldn't find an exact match in ${city} right now. Try adjusting your budget or choosing another city.`;
      } else if (searchRes.budgetTzs && !listings.some((l) => l.withinBudget)) {
        reply = intent.isSwahili
          ? `Hakuna iliyo chini ya ${searchRes.budgetTzs.toLocaleString()} TZS, lakini hizi ndizo chaguo za bei nafuu zaidi karibu na ${city}:`
          : `Nothing matched strictly under ${searchRes.budgetTzs.toLocaleString()} TZS, so here are the most affordable options near ${city}:`;
      } else {
        reply = intent.isSwahili
          ? `Nimepata chaguo ${listings.length} nzuri ${searchRes.budgetTzs ? `ndani ya bajeti yako (${searchRes.budgetTzs.toLocaleString()} TZS) ` : ''}karibu na ${city}:`
          : `I found ${listings.length} great options ${searchRes.budgetTzs ? `within your budget (${searchRes.budgetTzs.toLocaleString()} TZS) ` : ''}near ${city}:`;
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
    pendingAction,
    mode,
  };
};
