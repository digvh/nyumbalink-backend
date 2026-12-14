import fs from 'fs/promises';
import path from 'path';
import type { AiProvider } from '@prisma/client';
import { prisma } from '../config/database';
import { config } from '../config';
import { AppError } from '../middleware/errorHandler';
import { getIO } from '../utils/ioRegistry';
import { getTzsPerUsd } from './ridePricingService';
import { detectLanguageProfile, fuzzyHas, tokenize } from './fuzzyText';
import { encryptAiApiKey, generateTextWithAi, maskEncryptedKey } from './aiGatewayService';

export type InquiryChannel = 'IN_APP' | 'EMAIL' | 'SMS' | 'WHATSAPP';
export type PostFrequency = 'ONCE_WEEKLY' | 'TWICE_WEEKLY' | 'THREE_TIMES_WEEKLY';

const FREQUENCY_DAYS: Record<PostFrequency, number> = {
  ONCE_WEEKLY: 7,
  TWICE_WEEKLY: 3.5,
  THREE_TIMES_WEEKLY: 2.33,
};

const computeNextRunAt = (frequency: PostFrequency, from = new Date()): Date => {
  const days = FREQUENCY_DAYS[frequency] ?? 7;
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
};

const formatPricePair = (price: number, currency: string, tzsPerUsd: number) => {
  const tzs = currency === 'USD' ? Math.round(price * tzsPerUsd) : Math.round(price);
  const usd = currency === 'USD' ? Math.round(price * 100) / 100 : Math.round((price / tzsPerUsd) * 100) / 100;
  return { tzs, usd };
};

const callGeminiText = async (systemText: string, promptText: string): Promise<string | null> => {
  if (!config.gemini.apiKey) return null;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${config.gemini.model}:generateContent?key=${encodeURIComponent(
        config.gemini.apiKey
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemText }] },
          contents: [{ role: 'user', parts: [{ text: promptText }] }],
          generationConfig: { temperature: 0.5 },
        }),
        signal: AbortSignal.timeout(12000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('\n')
      .trim();
    return text && text.length > 0 ? text : null;
  } catch {
    return null;
  }
};

const detectSwahili = (text: string): boolean => {
  return detectLanguageProfile(text).isSwahili;
};

const serializeOwnerAgentConfig = (cfg: {
  id: string;
  ownerId: string;
  autoReplyEnabled: boolean;
  channels: string[];
  languageMode: string;
  customInstructions: string | null;
  autoRemindMissingPhotos: boolean;
  preferredAiProvider: AiProvider;
  byokProvider: AiProvider | null;
  byokApiKeyEncrypted: string | null;
  byokModel: string | null;
  updatedAt: Date;
}) => ({
  id: cfg.id,
  ownerId: cfg.ownerId,
  autoReplyEnabled: cfg.autoReplyEnabled,
  channels: cfg.channels,
  languageMode: cfg.languageMode,
  customInstructions: cfg.customInstructions,
  autoRemindMissingPhotos: cfg.autoRemindMissingPhotos,
  preferredAiProvider: cfg.preferredAiProvider,
  byokProvider: cfg.byokProvider,
  byokModel: cfg.byokModel,
  hasByokKey: Boolean(cfg.byokApiKeyEncrypted),
  byokKeyMasked: maskEncryptedKey(cfg.byokApiKeyEncrypted),
  updatedAt: cfg.updatedAt,
});

// ------------------------------------------------------------------
// Owner Agent Settings
// ------------------------------------------------------------------
export const getOrCreateOwnerAgentConfig = async (ownerId: string) => {
  const existing = await prisma.ownerAgentConfig.findUnique({ where: { ownerId } });
  if (existing) return serializeOwnerAgentConfig(existing);
  const created = await prisma.ownerAgentConfig.create({
    data: {
      ownerId,
      autoReplyEnabled: false,
      channels: ['IN_APP', 'WHATSAPP'],
      languageMode: 'BILINGUAL',
      autoRemindMissingPhotos: true,
    },
  });
  return serializeOwnerAgentConfig(created);
};

export const updateOwnerAgentConfig = async (
  ownerId: string,
  input: {
    autoReplyEnabled?: boolean;
    channels?: InquiryChannel[];
    languageMode?: string;
    customInstructions?: string | null;
    autoRemindMissingPhotos?: boolean;
    preferredAiProvider?: AiProvider;
    byokProvider?: AiProvider | null;
    byokApiKey?: string | null;
    byokModel?: string | null;
    clearByokKey?: boolean;
  }
) => {
  await getOrCreateOwnerAgentConfig(ownerId);
  const encryptedByok = input.clearByokKey
    ? null
    : input.byokApiKey && input.byokApiKey.trim().length >= 8
    ? encryptAiApiKey(input.byokApiKey.trim())
    : undefined;

  const updated = await prisma.ownerAgentConfig.update({
    where: { ownerId },
    data: {
      ...(input.autoReplyEnabled !== undefined ? { autoReplyEnabled: input.autoReplyEnabled } : {}),
      ...(input.channels !== undefined ? { channels: input.channels } : {}),
      ...(input.languageMode !== undefined ? { languageMode: input.languageMode } : {}),
      ...(input.customInstructions !== undefined
        ? { customInstructions: input.customInstructions }
        : {}),
      ...(input.autoRemindMissingPhotos !== undefined
        ? { autoRemindMissingPhotos: input.autoRemindMissingPhotos }
        : {}),
      ...(input.preferredAiProvider !== undefined
        ? { preferredAiProvider: input.preferredAiProvider }
        : {}),
      ...(input.clearByokKey
        ? { byokProvider: null, byokApiKeyEncrypted: null, byokModel: null }
        : {
            ...(input.byokProvider !== undefined ? { byokProvider: input.byokProvider } : {}),
            ...(encryptedByok !== undefined ? { byokApiKeyEncrypted: encryptedByok } : {}),
            ...(input.byokModel !== undefined ? { byokModel: input.byokModel || null } : {}),
          }),
    },
  });
  return serializeOwnerAgentConfig(updated);
};

// ------------------------------------------------------------------
// Inquiry Auto-Reply (In-App Chat / Email / SMS / WhatsApp)
// ------------------------------------------------------------------
export const draftOwnerInquiryReply = async (params: {
  ownerId: string;
  channel: InquiryChannel;
  customerMessage: string;
  customerName?: string;
  listingId?: string;
}) => {
  const [owner, agentConfig, tzsPerUsd, listings] = await Promise.all([
    prisma.user.findUnique({
      where: { id: params.ownerId },
      select: { id: true, name: true, phone: true, email: true },
    }),
    getOrCreateOwnerAgentConfig(params.ownerId),
    getTzsPerUsd(),
    prisma.listing.findMany({
      where: {
        ownerId: params.ownerId,
        ...(params.listingId ? { id: params.listingId } : {}),
      },
      include: {
        photos: { orderBy: { order: 'asc' }, take: 3 },
        units: { orderBy: [{ floorNumber: 'asc' }, { unitNumber: 'asc' }], take: 12 },
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
  ]);

  if (!owner) throw new AppError('Owner account not found', 404);

  const lowerQ = params.customerMessage.toLowerCase();
  const matchedByName =
    !params.listingId
      ? listings.find((l) => lowerQ.includes(l.title.toLowerCase()))
      : undefined;
  const primary = matchedByName ?? listings[0] ?? null;
  const pricePair = primary
    ? formatPricePair(Number(primary.price), primary.currency, tzsPerUsd)
    : null;

  const listingContext = listings.map((l) => {
    const p = formatPricePair(Number(l.price), l.currency, tzsPerUsd);
    const availableUnits = l.units.filter((u) => u.status === 'AVAILABLE');
    return {
      id: l.id,
      title: l.title,
      category: l.category,
      city: l.city,
      region: l.region,
      address: l.address,
      priceTzs: p.tzs,
      priceUsd: p.usd,
      priceUnit: l.priceUnit,
      bedrooms: l.bedrooms,
      bathrooms: l.bathrooms,
      maxGuests: l.maxGuests,
      totalFloors: l.totalFloors,
      availableUnitsCount: availableUnits.length,
      sampleUnits: availableUnits.slice(0, 4).map((u) => ({
        floorNumber: u.floorNumber,
        unitNumber: u.unitNumber,
        viewType: u.viewType,
        price: Number(u.price),
      })),
      amenities: l.amenities,
      photosCount: l.photos.length,
    };
  });

  const channelGuidance: Record<InquiryChannel, string> = {
    SMS: 'Keep it under 280 characters (concise SMS format), clear price + location + callback phone.',
    WHATSAPP: 'Friendly WhatsApp tone with crisp line breaks, exact price, location, and quick booking invite.',
    EMAIL: 'Include a polite greeting, structured property details (price, location, rooms, amenities), and sign-off.',
    IN_APP: 'Helpful instant chat reply referencing exact price, rooms/floors if available, and next booking step.',
  };

  const langRule =
    agentConfig.languageMode === 'SW'
      ? 'Reply strictly in natural Tanzanian Swahili.'
      : agentConfig.languageMode === 'EN'
      ? 'Reply strictly in clear English.'
      : 'Match the customer language (Swahili, English, or if they mix Swahili+English Swanglish/shorthand/typos, understand it naturally and reply clearly in the dominant language or brief bilingual Swahili+English).';

  const systemText =
    `You are the official Property Co-Pilot Agent for ${owner.name ?? 'Property Host'} on NyumbaLink Tanzania. ` +
    `${langRule} ` +
    `Channel: ${params.channel}. ${channelGuidance[params.channel]} ` +
    `Use ONLY the verified listing data provided below. Never invent prices, rooms, or discounts. ` +
    (agentConfig.customInstructions
      ? `Owner custom instructions: ${agentConfig.customInstructions}`
      : '');

  const promptText = JSON.stringify({
    customerName: params.customerName ?? 'Guest',
    customerMessage: params.customerMessage,
    ownerContact: {
      name: owner.name ?? 'NyumbaLink Host',
      phone: owner.phone,
      email: owner.email,
    },
    properties: listingContext,
  });

  const aiOut = await generateTextWithAi({
    systemPrompt: systemText,
    userPrompt: promptText,
    temperature: 0.5,
    ownerId: params.ownerId,
  });
  const aiReply = aiOut.text;
  const useSw =
    agentConfig.languageMode === 'SW' ||
    (agentConfig.languageMode !== 'EN' && detectSwahili(params.customerMessage));

  let reply = aiReply;
  let mode: string = aiReply ? aiOut.providerUsed.toLowerCase() : 'smart-fallback';

  if (!reply) {
    if (!primary || !pricePair) {
      reply = useSw
        ? `Habari ${params.customerName ?? 'Mgeni'}! Asante kwa kuwasiliana na ${owner.name ?? 'mwenye nyumba'} kupitia NyumbaLink. Tafadhali tuambie tarehe au mahitaji yako na tutakujibu mara moja${owner.phone ? ` au piga ${owner.phone}` : ''}.`
        : `Hello ${params.customerName ?? 'there'}! Thanks for reaching out to ${owner.name ?? 'our host'} via NyumbaLink. Share your preferred dates and we will assist you promptly${owner.phone ? ` or call ${owner.phone}` : ''}.`;
    } else {
      const availUnits = primary.units.filter((u) => u.status === 'AVAILABLE');
      const unitSnippet =
        availUnits.length > 0
          ? useSw
            ? ` Tuna vyumba ${availUnits.length} wazi (mfano Ghorofa ${availUnits[0].floorNumber}, Chumba ${availUnits[0].unitNumber} - ${availUnits[0].viewType}).`
            : ` ${availUnits.length} room(s) currently open (e.g., Floor ${availUnits[0].floorNumber}, Unit ${availUnits[0].unitNumber} - ${availUnits[0].viewType} view).`
          : '';
      const amen = primary.amenities.slice(0, 6).join(', ');
      const qTokens = tokenize(params.customerMessage);
      const asksPrice =
        /bei|cost|price|how much|ngapi|punguzo|discount/i.test(lowerQ) ||
        fuzzyHas(qTokens, ['price', 'cost', 'bei', 'punguzo', 'shilingi', 'discount'], {
          exactShort: ['px'],
        });
      const asksRooms =
        /floor|ghorofa|room|chumba|vyumba|wazi|avail|book/i.test(lowerQ) ||
        fuzzyHas(qTokens, ['floor', 'ghorofa', 'room', 'rooms', 'chumba', 'vyumba', 'available', 'booking'], {
          exactShort: ['rm', 'rms'],
        });
      const asksAmen =
        /wifi|ac|water|maji|umeme|parking|security|usalama|breakfast|pool|amenit/i.test(lowerQ) ||
        fuzzyHas(qTokens, ['wifi', 'water', 'maji', 'umeme', 'parking', 'security', 'usalama', 'breakfast', 'pool', 'amenities']);
      const asksWhere =
        /where|wapi|address|anwani|location|map|direction/i.test(lowerQ) ||
        fuzzyHas(qTokens, ['where', 'wapi', 'address', 'anwani', 'location', 'directions']);
      const asksPay =
        /pay|malipo|lipa|mpesa|azam|cash/i.test(lowerQ) ||
        fuzzyHas(qTokens, ['payment', 'malipo', 'mpesa', 'azampay', 'tigo', 'airtel', 'cash']);

      const unitSwMap: Record<string, string> = {
        night: 'usiku',
        month: 'mwezi',
        sale: 'mauzo',
      };
      const unitSw = unitSwMap[primary.priceUnit] ?? primary.priceUnit;

      if (params.channel === 'SMS') {
        const payShortSw = asksPay ? ' Malipo: AzamPay/M-Pesa/Cash.' : '';
        const payShortEn = asksPay ? ' Pay via AzamPay/M-Pesa/Cash.' : '';
        reply = useSw
          ? `${primary.title} (${primary.city}): TZS ${pricePair.tzs.toLocaleString()} (~$${pricePair.usd})/${unitSw}.${unitSnippet}${payShortSw} Weka nafasi NyumbaLink${owner.phone ? ` au piga ${owner.phone}` : ''}.`
          : `${primary.title} in ${primary.city}: TZS ${pricePair.tzs.toLocaleString()} (~$${pricePair.usd})/${primary.priceUnit}.${unitSnippet}${payShortEn} Book on NyumbaLink${owner.phone ? ` or call ${owner.phone}` : ''}.`;
      } else if (useSw) {
        const lines: string[] = [
          `Habari ${params.customerName ?? 'Mgeni'}! Asante kwa kuulizia *${primary.title}* (${primary.city}, ${primary.region}).`,
        ];
        if (asksPrice || (!asksRooms && !asksAmen && !asksWhere && !asksPay)) {
          lines.push(`• Bei kamili: TZS ${pricePair.tzs.toLocaleString()} (~USD $${pricePair.usd}) kwa ${unitSw}.`);
        }
        if (asksRooms || availUnits.length > 0) {
          lines.push(
            unitSnippet
              ? `• Vyumba & Ghorofa:${unitSnippet}`
              : `• Ukubwa: ${primary.bedrooms ?? '-'} vyumba vya kulala, ${primary.bathrooms ?? '-'} bafu (hadi wageni ${primary.maxGuests ?? 2}).`
          );
        }
        if (asksAmen || amen) {
          lines.push(`• Huduma zilizopo: ${amen || 'Maji, Ulinzi & huduma za msingi'}.`);
        }
        if (asksWhere || primary.address) {
          lines.push(`• Mahali: ${primary.address ?? `${primary.city}, ${primary.region}`}.`);
        }
        if (asksPay) {
          lines.push(`• Malipo: Tunapokea AzamPay, M-Pesa, Tigo Pesa, Airtel Money, Kadi, na Cash moja kwa moja kupitia NyumbaLink.`);
        }
        if (agentConfig.customInstructions?.trim()) {
          lines.push(`• Taarifa ya ziada: ${agentConfig.customInstructions.trim()}`);
        }
        lines.push(
          `Weka nafasi moja kwa moja kwenye NyumbaLink${owner.phone ? ` au tupigie/WhatsApp: ${owner.phone}` : ''}. Karibu sana!`
        );
        reply = lines.join('\n');
      } else {
        const lines: string[] = [
          `Hello ${params.customerName ?? 'Guest'}! Thank you for asking about *${primary.title}* in ${primary.city}, ${primary.region}.`,
        ];
        if (asksPrice || (!asksRooms && !asksAmen && !asksWhere && !asksPay)) {
          lines.push(`• Exact Rate: TZS ${pricePair.tzs.toLocaleString()} (~USD $${pricePair.usd}) per ${primary.priceUnit}.`);
        }
        if (asksRooms || availUnits.length > 0) {
          lines.push(
            unitSnippet
              ? `• Rooms & Floors:${unitSnippet}`
              : `• Layout: ${primary.bedrooms ?? '-'} bedroom(s), ${primary.bathrooms ?? '-'} bathroom(s) (up to ${primary.maxGuests ?? 2} guests).`
          );
        }
        if (asksAmen || amen) {
          lines.push(`• Amenities: ${amen || 'Water, Security & essentials'}.`);
        }
        if (asksWhere || primary.address) {
          lines.push(`• Location: ${primary.address ?? `${primary.city}, ${primary.region}`}.`);
        }
        if (asksPay) {
          lines.push(`• Payments: We accept AzamPay, M-Pesa, Tigo Pesa, Airtel Money, Card, and Cash directly on NyumbaLink.`);
        }
        if (agentConfig.customInstructions?.trim()) {
          lines.push(`• Host Note: ${agentConfig.customInstructions.trim()}`);
        }
        lines.push(
          `You can book directly on NyumbaLink with zero broker fees${owner.phone ? ` or call/WhatsApp us at ${owner.phone}` : ''}.`
        );
        reply = lines.join('\n');
      }
    }
  }

  const subject = primary
    ? `Re: ${primary.title} (${primary.city}) — NyumbaLink Inquiry`
    : `Re: Property Inquiry — NyumbaLink`;

  const whatsappUrl = owner.phone
    ? `https://wa.me/${owner.phone.replace(/[^\d]/g, '')}?text=${encodeURIComponent(reply)}`
    : null;

  return {
    reply,
    subject,
    channel: params.channel,
    mode,
    whatsappUrl,
    listingUsed: primary
      ? {
          id: primary.id,
          title: primary.title,
          city: primary.city,
          priceTzs: pricePair?.tzs ?? Number(primary.price),
          priceUsd: pricePair?.usd ?? 0,
        }
      : null,
  };
};

// Auto-reply hook called after customer sends in-app message to an owner
export const maybeAutoReplyOwnerMessage = async (params: {
  senderId: string;
  receiverId: string;
  listingId?: string;
  content: string;
}): Promise<void> => {
  try {
    if (params.content.startsWith('[AI Co-Pilot]')) return;

    const agentConfig = await prisma.ownerAgentConfig.findUnique({
      where: { ownerId: params.receiverId },
    });
    if (!agentConfig || !agentConfig.autoReplyEnabled) return;
    if (!agentConfig.channels.includes('IN_APP')) return;

    const sender = await prisma.user.findUnique({
      where: { id: params.senderId },
      select: { name: true },
    });

    const drafted = await draftOwnerInquiryReply({
      ownerId: params.receiverId,
      channel: 'IN_APP',
      customerName: sender?.name ?? 'Guest',
      customerMessage: params.content,
      listingId: params.listingId,
    });

    const autoMsg = await prisma.message.create({
      data: {
        senderId: params.receiverId,
        receiverId: params.senderId,
        listingId: params.listingId ?? drafted.listingUsed?.id ?? null,
        content: `[AI Co-Pilot] ${drafted.reply}`,
      },
      include: {
        sender: { select: { id: true, name: true, avatarUrl: true } },
        receiver: { select: { id: true, name: true, avatarUrl: true } },
      },
    });

    const io = getIO();
    if (io) {
      io.to(`user:${params.senderId}`).emit('message:new', autoMsg);
      io.to(`user:${params.receiverId}`).emit('message:new', autoMsg);
    }
  } catch (err) {
    console.warn('Owner auto-reply skipped:', err);
  }
};

// ------------------------------------------------------------------
// Missing Photo & Image Quality Audit / Reminders
// ------------------------------------------------------------------
export interface PhotoAuditIssue {
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  code: 'NO_PHOTOS' | 'FEW_PHOTOS' | 'ROOM_PHOTOS_MISSING' | 'LOW_QUALITY_PHOTO';
  message: string;
  photoUrl?: string;
}

export interface PhotoAuditListingItem {
  listingId: string;
  title: string;
  category: string;
  city: string;
  photosCount: number;
  unitsCount: number;
  unitsMissingPanorama: number;
  coverPhotoUrl: string | null;
  qualityScore: number;
  issues: PhotoAuditIssue[];
}

export const auditOwnerPhotos = async (
  ownerId: string,
  createNotification = false
) => {
  const listings = await prisma.listing.findMany({
    where: { ownerId },
    include: {
      photos: { orderBy: { order: 'asc' } },
      units: { orderBy: [{ floorNumber: 'asc' }, { unitNumber: 'asc' }] },
    },
    orderBy: { createdAt: 'desc' },
  });

  const items: PhotoAuditListingItem[] = [];
  let criticalCount = 0;
  let warningCount = 0;

  for (const listing of listings) {
    const issues: PhotoAuditIssue[] = [];
    let score = 100;

    if (listing.photos.length === 0) {
      score -= 60;
      criticalCount++;
      issues.push({
        severity: 'CRITICAL',
        code: 'NO_PHOTOS',
        message: 'No photos uploaded yet! Add exterior, room, and bathroom photos so guests trust your listing.',
      });
    } else if (listing.photos.length < 3) {
      score -= 25;
      warningCount++;
      issues.push({
        severity: 'WARNING',
        code: 'FEW_PHOTOS',
        message: `Only ${listing.photos.length} photo(s) uploaded. Add at least 3 clear photos (exterior, room view, bathroom).`,
      });
    }

    // Multi-room 3D buildings check
    const unitsMissing = listing.units.filter((u) => !u.panoramaUrl);
    if (listing.units.length > 0 && unitsMissing.length > 0) {
      score -= 15;
      warningCount++;
      const sample = unitsMissing
        .slice(0, 3)
        .map((u) => `Floor ${u.floorNumber} Room ${u.unitNumber}`)
        .join(', ');
      issues.push({
        severity: 'WARNING',
        code: 'ROOM_PHOTOS_MISSING',
        message: `${unitsMissing.length} of ${listing.units.length} rooms are missing 360°/room view photos (${sample}${unitsMissing.length > 3 ? '...' : ''}).`,
      });
    }

    // Inspect local uploaded photos for tiny/low-res files (< 30KB) or broken links
    for (const photo of listing.photos) {
      if (photo.url.includes('/uploads/listings/')) {
        const fileName = path.basename(photo.url.split('?')[0]);
        const fullPath = path.join(config.upload.localDir, fileName);
        try {
          const stat = await fs.stat(fullPath);
          if (stat.size < 30 * 1024) {
            score -= 15;
            warningCount++;
            issues.push({
              severity: 'WARNING',
              code: 'LOW_QUALITY_PHOTO',
              photoUrl: photo.url,
              message: `Photo "${fileName}" is very small (${Math.round(stat.size / 1024)} KB) and may look blurry. Upload a sharper daytime photo.`,
            });
          }
        } catch {
          score -= 20;
          warningCount++;
          issues.push({
            severity: 'WARNING',
            code: 'LOW_QUALITY_PHOTO',
            photoUrl: photo.url,
            message: `Local photo "${fileName}" could not be verified on storage. Re-upload if it does not display.`,
          });
        }
      }
    }

    items.push({
      listingId: listing.id,
      title: listing.title,
      category: listing.category,
      city: listing.city,
      photosCount: listing.photos.length,
      unitsCount: listing.units.length,
      unitsMissingPanorama: unitsMissing.length,
      coverPhotoUrl: listing.photos[0]?.url ?? null,
      qualityScore: Math.max(10, score),
      issues,
    });
  }

  const listingsNeedingAttention = items.filter((i) => i.issues.length > 0).length;

  if (createNotification && listingsNeedingAttention > 0) {
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000);
    const recentReminder = await prisma.notification.findFirst({
      where: {
        userId: ownerId,
        type: 'SYSTEM',
        title: { startsWith: 'Photo Reminder:' },
        createdAt: { gte: twelveHoursAgo },
      },
    });
    if (!recentReminder) {
      await prisma.notification.create({
        data: {
          userId: ownerId,
          type: 'SYSTEM',
          title: `Photo Reminder: ${listingsNeedingAttention} property needs photos/quality upgrade`,
          message: `${criticalCount} critical & ${warningCount} quality suggestions found. Open AI Co-Pilot to fix them.`,
          link: '/dashboard/owner/agent',
        },
      });
    }
  }

  return {
    summary: {
      totalListings: items.length,
      listingsNeedingAttention,
      criticalCount,
      warningCount,
    },
    items,
  };
};

// ------------------------------------------------------------------
// Social Media Poster & Weekly Scheduler
// ------------------------------------------------------------------
const buildFallbackSocialCaptions = (params: {
  title: string;
  category: string;
  city: string;
  region: string;
  priceTzs: number;
  priceUsd: number;
  priceUnit: string;
  amenities: string[];
  listingId: string;
}) => {
  const topAmen = params.amenities.slice(0, 4).join(' • ');
  const cityTag = params.city.replace(/\s+/g, '');
  const shareLink = `${config.frontendUrl}/listing/${params.listingId}`;

  const captionEn =
    `✨ ${params.title} — ${params.city}, ${params.region}!\n` +
    `💰 Only TZS ${params.priceTzs.toLocaleString()} (~USD $${params.priceUsd}) / ${params.priceUnit}\n` +
    (topAmen ? `✅ ${topAmen}\n` : '') +
    `📍 Book directly with verified host (no broker fees): ${shareLink}\n` +
    `#NyumbaLink #Tanzania #${cityTag} #ExploreTanzania`;

  const captionSw =
    `🏡 ${params.title} — ipo ${params.city}, ${params.region}!\n` +
    `💵 Bei nafuu: TZS ${params.priceTzs.toLocaleString()} (~$${params.priceUsd}) kwa ${params.priceUnit}\n` +
    (topAmen ? `⭐ Huduma: ${topAmen}\n` : '') +
    `📲 Wasiliana na mwenye nyumba moja kwa moja kupitia NyumbaLink: ${shareLink}\n` +
    `#NyumbaLink #Tanzania #${cityTag} #NyumbaZaKupangisha`;

  return { captionEn, captionSw };
};

export const generateListingSocialCopy = async (ownerId: string, listingId: string) => {
  const [listing, tzsPerUsd] = await Promise.all([
    prisma.listing.findFirst({
      where: { id: listingId, ownerId },
      include: { photos: { orderBy: { order: 'asc' }, take: 3 } },
    }),
    getTzsPerUsd(),
  ]);
  if (!listing) throw new AppError('Listing not found in your account', 404);

  const pair = formatPricePair(Number(listing.price), listing.currency, tzsPerUsd);
  const fallback = buildFallbackSocialCaptions({
    title: listing.title,
    category: listing.category,
    city: listing.city,
    region: listing.region,
    priceTzs: pair.tzs,
    priceUsd: pair.usd,
    priceUnit: listing.priceUnit,
    amenities: listing.amenities,
    listingId: listing.id,
  });

    const prompt =
      `Create two short high-converting social media posts (one English, one Swahili) for this Tanzanian property. ` +
      `Respond as strict JSON {"captionEn":"...","captionSw":"..."}. Data: ${JSON.stringify({
        title: listing.title,
        category: listing.category,
        city: listing.city,
        region: listing.region,
        priceTzs: pair.tzs,
        priceUsd: pair.usd,
        priceUnit: listing.priceUnit,
        amenities: listing.amenities.slice(0, 6),
        url: `${config.frontendUrl}/listing/${listing.id}`,
      })}`;

    const aiRes = await generateTextWithAi({
      systemPrompt:
        'You are a Tanzania hospitality & real estate social media marketer. Always include exact TZS and USD prices and the booking link.',
      userPrompt: prompt,
      temperature: 0.6,
      ownerId,
    });
    const raw = aiRes.text;
    if (raw) {
      const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      try {
        const parsed = JSON.parse(cleaned) as { captionEn?: string; captionSw?: string };
        if (parsed.captionEn && parsed.captionSw) {
          return {
            captionEn: parsed.captionEn,
            captionSw: parsed.captionSw,
            posterImageUrl: listing.photos[0]?.url ?? null,
            priceTzs: pair.tzs,
            priceUsd: pair.usd,
          };
        }
      } catch {
        // fallback below
      }
    }

  return {
    ...fallback,
    posterImageUrl: listing.photos[0]?.url ?? null,
    priceTzs: pair.tzs,
    priceUsd: pair.usd,
  };
};

export const listSocialPosts = async (ownerId: string) => {
  const rows = await prisma.socialPostSchedule.findMany({
    where: { ownerId },
    include: {
      listing: {
        select: {
          id: true,
          title: true,
          category: true,
          city: true,
          region: true,
          price: true,
          currency: true,
          priceUnit: true,
          photos: { orderBy: { order: 'asc' }, take: 1 },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  return rows.map((r) => ({
    ...r,
    listing: {
      ...r.listing,
      price: Number(r.listing.price),
      coverPhotoUrl: r.listing.photos[0]?.url ?? null,
    },
  }));
};

export const createSocialPostSchedule = async (
  ownerId: string,
  input: {
    listingId: string;
    frequency: PostFrequency;
    platforms: string[];
    captionEn?: string;
    captionSw?: string;
    posterImageUrl?: string;
  }
) => {
  const listing = await prisma.listing.findFirst({
    where: { id: input.listingId, ownerId },
    include: { photos: { orderBy: { order: 'asc' }, take: 1 } },
  });
  if (!listing) throw new AppError('Listing not found in your account', 404);

  const generated =
    !input.captionEn || !input.captionSw
      ? await generateListingSocialCopy(ownerId, input.listingId)
      : null;

  const frequency: PostFrequency =
    input.frequency in FREQUENCY_DAYS ? input.frequency : 'ONCE_WEEKLY';

  return prisma.socialPostSchedule.create({
    data: {
      ownerId,
      listingId: input.listingId,
      frequency,
      platforms:
        input.platforms.length > 0 ? input.platforms : ['WHATSAPP', 'INSTAGRAM', 'FACEBOOK'],
      captionEn: input.captionEn?.trim() || generated!.captionEn,
      captionSw: input.captionSw?.trim() || generated!.captionSw,
      posterImageUrl: input.posterImageUrl ?? listing.photos[0]?.url ?? null,
      isActive: true,
      nextRunAt: computeNextRunAt(frequency),
    },
    include: {
      listing: {
        select: {
          id: true,
          title: true,
          category: true,
          city: true,
          region: true,
          price: true,
          currency: true,
          priceUnit: true,
          photos: { orderBy: { order: 'asc' }, take: 1 },
        },
      },
    },
  });
};

export const runSocialPostNow = async (ownerId: string, scheduleId: string) => {
  const schedule = await prisma.socialPostSchedule.findFirst({
    where: { id: scheduleId, ownerId },
    include: { listing: { select: { id: true, title: true } } },
  });
  if (!schedule) throw new AppError('Social schedule not found', 404);

  const now = new Date();
  const freq = (schedule.frequency as PostFrequency) || 'ONCE_WEEKLY';
  const nextRunAt = computeNextRunAt(freq, now);

  const updated = await prisma.socialPostSchedule.update({
    where: { id: schedule.id },
    data: {
      lastPostedAt: now,
      nextRunAt,
      postsCount: { increment: 1 },
    },
  });

  await prisma.notification.create({
    data: {
      userId: ownerId,
      type: 'SYSTEM',
      title: `Social Poster Ready: ${schedule.listing.title}`,
      message: `Post #${updated.postsCount} prepared for ${schedule.platforms.join(', ')}. Next weekly reminder: ${nextRunAt.toDateString()}.`,
      link: '/dashboard/owner/agent',
    },
  });

  const combinedText = `${schedule.captionSw}\n\n---\n\n${schedule.captionEn}`;
  const shareUrl = `${config.frontendUrl}/listing/${schedule.listingId}`;

  return {
    schedule: updated,
    shareLinks: {
      whatsapp: `https://wa.me/?text=${encodeURIComponent(combinedText)}`,
      facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}&quote=${encodeURIComponent(schedule.captionEn)}`,
      x: `https://twitter.com/intent/tweet?text=${encodeURIComponent(schedule.captionEn.slice(0, 260))}`,
    },
  };
};

export const deleteSocialPostSchedule = async (ownerId: string, scheduleId: string) => {
  const existing = await prisma.socialPostSchedule.findFirst({
    where: { id: scheduleId, ownerId },
  });
  if (!existing) throw new AppError('Social schedule not found', 404);
  await prisma.socialPostSchedule.delete({ where: { id: scheduleId } });
};
