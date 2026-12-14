import {
  Currency,
  PaymentProvider,
  Prisma,
  ReminderChannel,
  ReminderMode,
  ReminderStatus,
  ReminderTone,
  RentalDurationUnit,
  RentPaymentStatus,
  TenancyStatus,
} from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { normalizeTanzaniaPhone } from '../utils/helpers';
import { getIO } from '../utils/ioRegistry';
import { logger } from '../utils/logger';
import {
  calculateExpirationDate,
  calendarDaysRemaining,
  computeReminderTimestamp,
  DEFAULT_RENT_TIMEZONE,
  safeTimezone,
} from './rentDateUtils';
import { generatePersonalizedRentMessage } from './rentAiService';
import { defaultDeliveryAdapter, type DeliveryAdapter } from './rentMessagingService';

const DEFAULT_OFFSETS = [7, 3, 1, 0, -1];
const RETRY_BACKOFF_MINUTES = [15, 60, 240];

export const serializeDecimalFields = <T extends Record<string, unknown>>(obj: T): T => {
  const out: Record<string, unknown> = { ...obj };
  for (const key of ['rentAmount', 'outstandingBalance', 'amount', 'price']) {
    if (out[key] !== undefined && out[key] !== null) {
      out[key] = Number(out[key]);
    }
  }
  return out as T;
};

// ------------------------------------------------------------------
// Preferences
// ------------------------------------------------------------------

export const getOrCreateReminderPrefs = async (ownerId: string) => {
  const existing = await prisma.rentReminderPreference.findUnique({ where: { ownerId } });
  if (existing) return existing;

  return prisma.rentReminderPreference.create({
    data: {
      ownerId,
      mode: 'AUTO',
      channels: ['IN_APP', 'SMS'],
      intervalDaysBefore: DEFAULT_OFFSETS,
      tone: 'FRIENDLY',
      timezone: DEFAULT_RENT_TIMEZONE,
      defaultLanguage: 'BILINGUAL',
      sendHourLocal: 9,
    },
  });
};

export const updateReminderPrefs = async (
  ownerId: string,
  input: {
    mode?: ReminderMode;
    channels?: ReminderChannel[];
    intervalDaysBefore?: number[];
    tone?: ReminderTone;
    timezone?: string;
    defaultLanguage?: string;
    sendHourLocal?: number;
    customTemplateEn?: string | null;
    customTemplateSw?: string | null;
  }
) => {
  await getOrCreateReminderPrefs(ownerId);

  const cleanedOffsets = input.intervalDaysBefore
    ? Array.from(new Set(input.intervalDaysBefore.map((n) => Math.trunc(Number(n)))))
        .filter((n) => Number.isFinite(n) && n >= -30 && n <= 90)
        .sort((a, b) => b - a)
    : undefined;

  return prisma.rentReminderPreference.update({
    where: { ownerId },
    data: {
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.channels !== undefined && input.channels.length > 0
        ? { channels: Array.from(new Set(input.channels)) }
        : {}),
      ...(cleanedOffsets && cleanedOffsets.length > 0
        ? { intervalDaysBefore: cleanedOffsets }
        : {}),
      ...(input.tone !== undefined ? { tone: input.tone } : {}),
      ...(input.timezone !== undefined ? { timezone: safeTimezone(input.timezone) } : {}),
      ...(input.defaultLanguage !== undefined ? { defaultLanguage: input.defaultLanguage } : {}),
      ...(input.sendHourLocal !== undefined
        ? { sendHourLocal: Math.min(23, Math.max(0, Math.trunc(input.sendHourLocal))) }
        : {}),
      ...(input.customTemplateEn !== undefined ? { customTemplateEn: input.customTemplateEn } : {}),
      ...(input.customTemplateSw !== undefined ? { customTemplateSw: input.customTemplateSw } : {}),
    },
  });
};

// ------------------------------------------------------------------
// Scheduling Engine (Database-backed & Idempotent)
// ------------------------------------------------------------------

const resolveLanguage = (tenantLang: string | null | undefined, ownerPrefLang: string): string => {
  if (ownerPrefLang === 'SW') return 'sw';
  if (ownerPrefLang === 'EN') return 'en';
  return tenantLang && tenantLang.trim().length > 0 ? tenantLang : 'en';
};

export const scheduleRemindersForAgreement = async (
  tx: Prisma.TransactionClient,
  params: {
    agreement: {
      id: string;
      ownerId: string;
      tenantId: string;
      listingId: string;
      unitLabel: string | null;
      rentAmount: Prisma.Decimal;
      outstandingBalance: Prisma.Decimal;
      currency: Currency;
      expirationDate: Date;
      timezone: string;
      periodVersion: number;
    };
    tenant: { fullName: string; preferredLanguage: string; preferredChannels: ReminderChannel[] };
    listing: { title: string };
    owner: { name: string | null; phone: string | null };
    prefs: {
      channels: ReminderChannel[];
      intervalDaysBefore: number[];
      tone: ReminderTone;
      defaultLanguage: string;
      sendHourLocal: number;
      customTemplateEn: string | null;
      customTemplateSw: string | null;
    };
    referenceNow?: Date;
    allowAi?: boolean;
  }
) => {
  const { agreement, tenant, listing, owner, prefs } = params;
  const now = params.referenceNow ?? new Date();
  const offsets =
    prefs.intervalDaysBefore.length > 0 ? prefs.intervalDaysBefore : DEFAULT_OFFSETS;
  const channels =
    tenant.preferredChannels.length > 0
      ? tenant.preferredChannels
      : prefs.channels.length > 0
      ? prefs.channels
      : (['IN_APP'] as ReminderChannel[]);

  const lang = resolveLanguage(tenant.preferredLanguage, prefs.defaultLanguage);
  const created: Prisma.RentReminderCreateManyInput[] = [];

  for (const offsetDays of offsets) {
    let scheduledFor = computeReminderTimestamp(
      agreement.expirationDate,
      offsetDays,
      prefs.sendHourLocal,
      agreement.timezone
    );

    const daysRemainingAtNow = calendarDaysRemaining(
      agreement.expirationDate,
      now,
      agreement.timezone
    );

    // Smart skipping / clamping:
    // - Do NOT schedule past advance reminders (e.g. "7 days before") if agreement already started with fewer days left
    if (offsetDays > 0 && scheduledFor.getTime() < now.getTime()) {
      // Only fire immediately if we are STILL on that exact day (e.g. created at 2pm on reminder day after 9am sendHour)
      if (daysRemainingAtNow === offsetDays) {
        scheduledFor = now;
      } else {
        continue;
      }
    }

    // For expiration day (0) or overdue (<0), if expiration already passed, schedule immediately if missed
    if (offsetDays <= 0 && scheduledFor.getTime() < now.getTime() && daysRemainingAtNow <= 0) {
      if (offsetDays === 0 && daysRemainingAtNow < 0) continue;
      scheduledFor = now;
    }

    const msg = await generatePersonalizedRentMessage(
      {
        ownerId: agreement.ownerId,
        tenantName: tenant.fullName,
        propertyName: listing.title,
        unitLabel: agreement.unitLabel,
        expirationDate: agreement.expirationDate,
        timezone: agreement.timezone,
        rentAmount: Number(agreement.rentAmount),
        outstandingBalance: Number(agreement.outstandingBalance),
        currency: agreement.currency,
        offsetDays,
        language: lang,
        tone: prefs.tone,
        ownerName: owner.name,
        ownerPhone: owner.phone,
        customTemplateEn: prefs.customTemplateEn,
        customTemplateSw: prefs.customTemplateSw,
      },
      { allowAi: params.allowAi ?? false }
    );

    for (const channel of channels) {
      const dedupeKey = `${agreement.id}:v${agreement.periodVersion}:d${offsetDays}:${channel}`;
      created.push({
        ownerId: agreement.ownerId,
        tenantId: agreement.tenantId,
        agreementId: agreement.id,
        periodVersion: agreement.periodVersion,
        offsetDays,
        scheduledFor,
        targetExpirationDate: agreement.expirationDate,
        channel,
        status: 'SCHEDULED',
        language: lang,
        tone: prefs.tone,
        subject: msg.subject,
        messageBody: msg.messageBody,
        aiGenerated: msg.aiGenerated,
        dedupeKey,
      });
    }
  }

  if (created.length > 0) {
    await tx.rentReminder.createMany({
      data: created,
      skipDuplicates: true,
    });
  }

  return tx.rentReminder.findMany({
    where: {
      agreementId: agreement.id,
      periodVersion: agreement.periodVersion,
      status: { not: 'CANCELLED' },
    },
    orderBy: [{ scheduledFor: 'asc' }, { channel: 'asc' }],
  });
};

// ------------------------------------------------------------------
// Tenant & Rental Agreement Registration
// ------------------------------------------------------------------

export interface RegisterTenantAgreementInput {
  listingId: string;
  unitId?: string;
  unitLabel?: string;
  fullName: string;
  phone: string;
  email?: string;
  preferredLanguage?: string;
  preferredChannels?: ReminderChannel[];
  rentAmount: number;
  currency?: Currency;
  durationValue: number;
  durationUnit: RentalDurationUnit;
  startDate: Date;
  timezone?: string;
  initialPaymentStatus?: RentPaymentStatus;
  paymentProvider?: PaymentProvider;
  notes?: string;
  referenceNow?: Date;
}

export const registerTenantAndAgreement = async (
  ownerId: string,
  input: RegisterTenantAgreementInput
) => {
  const listing = await prisma.listing.findUnique({
    where: { id: input.listingId },
    select: { id: true, ownerId: true, title: true, currency: true },
  });
  if (!listing) throw new AppError('Property listing not found', 404);
  if (listing.ownerId !== ownerId) {
    throw new AppError('You can only register tenants for your own properties', 403);
  }

  let resolvedUnitLabel = input.unitLabel?.trim() || null;
  if (input.unitId) {
    const unit = await prisma.buildingUnit.findFirst({
      where: { id: input.unitId, listingId: listing.id },
      select: { id: true, floorNumber: true, unitNumber: true },
    });
    if (!unit) throw new AppError('Selected unit/room was not found on this property', 404);
    if (!resolvedUnitLabel) {
      resolvedUnitLabel =
        unit.floorNumber === 0
          ? `Ground Floor · Room ${unit.unitNumber}`
          : `Floor ${unit.floorNumber} · Room ${unit.unitNumber}`;
    }
  }

  const prefs = await getOrCreateReminderPrefs(ownerId);
  const owner = await prisma.user.findUnique({
    where: { id: ownerId },
    select: { id: true, name: true, phone: true },
  });
  if (!owner) throw new AppError('Owner account not found', 404);

  const normalizedPhone = normalizeTanzaniaPhone(input.phone);
  const cleanEmail = input.email?.trim().toLowerCase() || null;
  const matchedGuest = await prisma.user.findFirst({
    where: {
      OR: [
        { phone: normalizedPhone },
        ...(cleanEmail ? [{ email: cleanEmail }] : []),
      ],
    },
    select: { id: true },
  });

  const tz = safeTimezone(input.timezone ?? prefs.timezone);
  const expirationDate = calculateExpirationDate(
    input.startDate,
    input.durationValue,
    input.durationUnit,
    tz
  );
  const now = input.referenceNow ?? new Date();
  const initialStatus = input.initialPaymentStatus ?? 'PAID';
  const daysLeft = calendarDaysRemaining(expirationDate, now, tz);
  const tenancyStatus: TenancyStatus =
    daysLeft < 0 ? 'OVERDUE' : daysLeft <= 7 ? 'EXPIRING_SOON' : 'ACTIVE';

  const channelsToUse =
    input.preferredChannels && input.preferredChannels.length > 0
      ? input.preferredChannels
      : prefs.channels;

  return prisma.$transaction(async (tx) => {
    const tenant = await tx.tenant.create({
      data: {
        ownerId,
        guestUserId: matchedGuest?.id ?? null,
        fullName: input.fullName.trim(),
        phone: normalizedPhone,
        email: cleanEmail,
        preferredLanguage: input.preferredLanguage ?? 'en',
        preferredChannels: channelsToUse,
        notes: input.notes?.trim() || null,
      },
    });

    const agreement = await tx.rentalAgreement.create({
      data: {
        ownerId,
        tenantId: tenant.id,
        listingId: listing.id,
        unitId: input.unitId ?? null,
        unitLabel: resolvedUnitLabel,
        rentAmount: new Prisma.Decimal(input.rentAmount),
        currency: input.currency ?? listing.currency,
        outstandingBalance:
          initialStatus === 'PAID'
            ? new Prisma.Decimal(0)
            : new Prisma.Decimal(input.rentAmount),
        durationValue: input.durationValue,
        durationUnit: input.durationUnit,
        startDate: input.startDate,
        currentPeriodStart: input.startDate,
        expirationDate,
        timezone: tz,
        status: tenancyStatus,
        periodVersion: 1,
        lastPaidAt: initialStatus === 'PAID' ? now : null,
      },
    });

    const payment = await tx.rentPayment.create({
      data: {
        agreementId: agreement.id,
        ownerId,
        tenantId: tenant.id,
        amount: new Prisma.Decimal(input.rentAmount),
        currency: agreement.currency,
        durationValue: input.durationValue,
        durationUnit: input.durationUnit,
        periodStart: input.startDate,
        periodEnd: expirationDate,
        provider: input.paymentProvider ?? 'CASH',
        status: initialStatus,
        paidAt: initialStatus === 'PAID' ? now : null,
        notes: input.notes?.trim() || null,
      },
    });

    const reminders = await scheduleRemindersForAgreement(tx, {
      agreement,
      tenant,
      listing,
      owner,
      prefs,
      referenceNow: now,
    });

    return {
      tenant,
      agreement: serializeDecimalFields(agreement),
      payment: serializeDecimalFields(payment),
      reminders,
    };
  });
};

// ------------------------------------------------------------------
// Intelligent Payment Detection & Schedule Recalculation
// ------------------------------------------------------------------

export interface RecordRentPaymentInput {
  agreementId: string;
  amount: number;
  durationValue: number;
  durationUnit: RentalDurationUnit;
  provider?: PaymentProvider;
  status?: RentPaymentStatus;
  providerRef?: string;
  bookingId?: string;
  paidAt?: Date;
  notes?: string;
}

export const recordRentPaymentAndRecalculate = async (
  ownerId: string,
  input: RecordRentPaymentInput,
  options?: { bypassOwnerCheck?: boolean; referenceNow?: Date }
) => {
  const agreement = await prisma.rentalAgreement.findUnique({
    where: { id: input.agreementId },
    include: {
      tenant: true,
      listing: { select: { id: true, title: true } },
      owner: { select: { id: true, name: true, phone: true } },
    },
  });

  if (!agreement) throw new AppError('Rental agreement not found', 404);
  if (!options?.bypassOwnerCheck && agreement.ownerId !== ownerId) {
    throw new AppError('You do not have permission to update this rental agreement', 403);
  }

  const prefs = await getOrCreateReminderPrefs(agreement.ownerId);
  const payStatus = input.status ?? 'PAID';
  const now = options?.referenceNow ?? new Date();
  const paidAt = input.paidAt ?? now;

  // CRITICAL: Only verified PAID payments extend expiration & supersede reminders!
  // Pending or Failed payments must record cleanly WITHOUT extending rent or cancelling active reminders.
  if (payStatus !== 'PAID') {
    const failedOrPendingPayment = await prisma.rentPayment.create({
      data: {
        agreementId: agreement.id,
        ownerId: agreement.ownerId,
        tenantId: agreement.tenantId,
        bookingId: input.bookingId ?? null,
        amount: new Prisma.Decimal(input.amount),
        currency: agreement.currency,
        durationValue: input.durationValue,
        durationUnit: input.durationUnit,
        periodStart: agreement.currentPeriodStart,
        periodEnd: agreement.expirationDate,
        provider: input.provider ?? 'CASH',
        status: payStatus,
        providerRef: input.providerRef ?? null,
        paidAt: null,
        notes: input.notes?.trim() || null,
      },
    });

    return {
      payment: serializeDecimalFields(failedOrPendingPayment),
      agreement: serializeDecimalFields(agreement),
      cancelledCount: 0,
      newReminders: [],
    };
  }

  // Renewal period rule:
  // - If paying BEFORE (or on) current expiration date, extend seamlessly from current expirationDate!
  // - If paying AFTER expiration date (overdue renewal), new cycle starts on paidAt.
  const isEarlyOrOnTime = paidAt.getTime() <= agreement.expirationDate.getTime();
  const newPeriodStart = isEarlyOrOnTime ? agreement.expirationDate : paidAt;
  const newExpirationDate = calculateExpirationDate(
    newPeriodStart,
    input.durationValue,
    input.durationUnit,
    agreement.timezone
  );
  const newPeriodVersion = agreement.periodVersion + 1;
  const daysLeft = calendarDaysRemaining(newExpirationDate, now, agreement.timezone);
  const nextStatus: TenancyStatus =
    daysLeft < 0 ? 'OVERDUE' : daysLeft <= 7 ? 'EXPIRING_SOON' : 'ACTIVE';

  return prisma.$transaction(async (tx) => {
    const payment = await tx.rentPayment.create({
      data: {
        agreementId: agreement.id,
        ownerId: agreement.ownerId,
        tenantId: agreement.tenantId,
        bookingId: input.bookingId ?? null,
        amount: new Prisma.Decimal(input.amount),
        currency: agreement.currency,
        durationValue: input.durationValue,
        durationUnit: input.durationUnit,
        periodStart: newPeriodStart,
        periodEnd: newExpirationDate,
        provider: input.provider ?? 'CASH',
        status: 'PAID',
        providerRef: input.providerRef ?? null,
        paidAt,
        notes: input.notes?.trim() || null,
      },
    });

    const updatedAgreement = await tx.rentalAgreement.update({
      where: { id: agreement.id },
      data: {
        currentPeriodStart: newPeriodStart,
        expirationDate: newExpirationDate,
        durationValue: input.durationValue,
        durationUnit: input.durationUnit,
        rentAmount: new Prisma.Decimal(input.amount),
        outstandingBalance: new Prisma.Decimal(0),
        status: nextStatus,
        periodVersion: newPeriodVersion,
        lastPaidAt: paidAt,
      },
    });

    // Cancel ALL obsolete unresolved reminders from prior period versions
    const cancelRes = await tx.rentReminder.updateMany({
      where: {
        agreementId: agreement.id,
        periodVersion: { lt: newPeriodVersion },
        status: { in: ['SCHEDULED', 'PENDING_APPROVAL', 'FAILED', 'PROCESSING'] },
      },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
        cancelReason: `Superseded by verified rent payment (${payment.id})`,
      },
    });

    // Schedule fresh reminders for the updated expiration date
    const newReminders = await scheduleRemindersForAgreement(tx, {
      agreement: updatedAgreement,
      tenant: agreement.tenant,
      listing: agreement.listing,
      owner: agreement.owner,
      prefs,
      referenceNow: now,
    });

    return {
      payment: serializeDecimalFields(payment),
      agreement: serializeDecimalFields(updatedAgreement),
      cancelledCount: cancelRes.count,
      newReminders,
    };
  });
};

// Hook for existing online booking payment confirmations (M-Pesa / AzamPay / Pesapal)
export const handleBookingPaidForRentReminder = async (bookingId: string): Promise<void> => {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      payment: true,
      listing: { select: { id: true, ownerId: true } },
    },
  });
  if (!booking) return;

  // Skip if already recorded for this bookingId
  const existing = await prisma.rentPayment.findUnique({ where: { bookingId } });
  if (existing) return;

  // Match an active rental agreement for this tenant + property (+ unit if present)
  const agreement = await prisma.rentalAgreement.findFirst({
    where: {
      ownerId: booking.listing.ownerId,
      listingId: booking.listingId,
      ...(booking.unitId ? { unitId: booking.unitId } : {}),
      status: { in: ['ACTIVE', 'EXPIRING_SOON', 'OVERDUE'] },
      tenant: { guestUserId: booking.guestId },
    },
    orderBy: { expirationDate: 'desc' },
  });
  if (!agreement) return;

  const days = Math.max(
    1,
    Math.round((booking.checkOut.getTime() - booking.checkIn.getTime()) / (24 * 60 * 60 * 1000))
  );
  const approxMonths = days >= 28 ? Math.max(1, Math.round(days / 30)) : days;
  const durationUnit: RentalDurationUnit = days >= 28 ? 'MONTHS' : 'DAYS';

  await recordRentPaymentAndRecalculate(
    agreement.ownerId,
    {
      agreementId: agreement.id,
      bookingId: booking.id,
      amount: Number(booking.totalPrice),
      durationValue: approxMonths,
      durationUnit,
      provider: booking.payment?.provider ?? 'MPESA',
      status: 'PAID',
      providerRef: booking.payment?.providerRef ?? undefined,
      paidAt: new Date(),
      notes: `Auto-synced from NyumbaLink online booking ${booking.id}`,
    },
    { bypassOwnerCheck: true }
  );
};

// ------------------------------------------------------------------
// Delivery Execution & Background Tick
// ------------------------------------------------------------------

const executeReminderDelivery = async (
  reminderId: string,
  deliveryAdapter: DeliveryAdapter,
  now: Date
) => {
  const reminder = await prisma.rentReminder.findUnique({
    where: { id: reminderId },
    include: {
      tenant: true,
      agreement: true,
    },
  });
  if (!reminder) return null;

  // Double safety check: never send if agreement was renewed/superseded!
  if (
    reminder.periodVersion !== reminder.agreement.periodVersion &&
    !reminder.isManual
  ) {
    return prisma.rentReminder.update({
      where: { id: reminder.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
        cancelReason: 'Cancelled at dispatch: superseded by newer rental period',
      },
    });
  }

  const attemptNumber = reminder.retryCount + 1;
  const result = await deliveryAdapter({
    reminderId: reminder.id,
    ownerId: reminder.ownerId,
    tenantId: reminder.tenantId,
    guestUserId: reminder.tenant.guestUserId,
    tenantName: reminder.tenant.fullName,
    tenantPhone: reminder.tenant.phone,
    tenantEmail: reminder.tenant.email,
    channel: reminder.channel,
    subject: reminder.subject,
    messageBody: reminder.messageBody,
  });

  await prisma.rentReminderDeliveryAttempt.create({
    data: {
      reminderId: reminder.id,
      attemptNumber,
      channel: reminder.channel,
      provider: result.provider,
      status: result.status,
      providerRef: result.providerRef ?? null,
      errorMessage: result.errorMessage ?? null,
      rawResponse: (result.rawResponse ?? undefined) as Prisma.InputJsonValue | undefined,
      attemptedAt: now,
    },
  });

  if (result.status === 'DELIVERED') {
    return prisma.rentReminder.update({
      where: { id: reminder.id },
      data: {
        status: 'DELIVERED',
        sentAt: reminder.sentAt ?? now,
        deliveredAt: now,
        providerMessageId: result.providerRef ?? reminder.providerMessageId,
        lastError: null,
        nextRetryAt: null,
      },
    });
  }

  if (result.status === 'SENT') {
    return prisma.rentReminder.update({
      where: { id: reminder.id },
      data: {
        status: 'SENT',
        sentAt: now,
        providerMessageId: result.providerRef ?? reminder.providerMessageId,
        lastError: null,
        nextRetryAt: null,
      },
    });
  }

  // FAILED — schedule bounded retry if within maxRetries
  const backoffMinutes =
    RETRY_BACKOFF_MINUTES[Math.min(retryIndex(reminder.retryCount), RETRY_BACKOFF_MINUTES.length - 1)];
  const canRetryLater = reminder.retryCount + 1 < reminder.maxRetries;

  return prisma.rentReminder.update({
    where: { id: reminder.id },
    data: {
      status: 'FAILED',
      failedAt: now,
      retryCount: { increment: 1 },
      lastError: result.errorMessage ?? 'Delivery failed',
      nextRetryAt: canRetryLater
        ? new Date(now.getTime() + backoffMinutes * 60 * 1000)
        : null,
    },
  });
};

const retryIndex = (count: number) => Math.max(0, count);

export const refreshAgreementStatuses = async (now = new Date(), ownerId?: string) => {
  const activeAgreements = await prisma.rentalAgreement.findMany({
    where: {
      ...(ownerId ? { ownerId } : {}),
      status: { in: ['ACTIVE', 'EXPIRING_SOON', 'OVERDUE'] },
    },
    select: {
      id: true,
      ownerId: true,
      expirationDate: true,
      timezone: true,
      status: true,
    },
  });

  let updatedCount = 0;
  for (const ag of activeAgreements) {
    const daysLeft = calendarDaysRemaining(ag.expirationDate, now, ag.timezone);
    const desired: TenancyStatus =
      daysLeft < 0 ? 'OVERDUE' : daysLeft <= 7 ? 'EXPIRING_SOON' : 'ACTIVE';

    if (desired !== ag.status) {
      await prisma.rentalAgreement.update({
        where: { id: ag.id },
        data: { status: desired },
      });
      updatedCount++;
    }
  }
  return updatedCount;
};

export interface DispatchSummary {
  checked: number;
  delivered: number;
  sent: number;
  pendingApproval: number;
  failed: number;
  skipped: number;
}

export const dispatchDueReminders = async (options?: {
  now?: Date;
  ownerId?: string;
  agreementId?: string;
  deliveryAdapter?: DeliveryAdapter;
  batchLimit?: number;
}): Promise<DispatchSummary> => {
  const now = options?.now ?? new Date();
  const deliveryAdapter = options?.deliveryAdapter ?? defaultDeliveryAdapter;
  const batchLimit = options?.batchLimit ?? 100;

  await refreshAgreementStatuses(now, options?.ownerId);

  const due = await prisma.rentReminder.findMany({
    where: {
      ...(options?.ownerId ? { ownerId: options.ownerId } : {}),
      ...(options?.agreementId ? { agreementId: options.agreementId } : {}),
      agreement: { status: { in: ['ACTIVE', 'EXPIRING_SOON', 'OVERDUE'] } },
      OR: [
        { status: 'SCHEDULED', scheduledFor: { lte: now } },
        {
          status: 'FAILED',
          nextRetryAt: { not: null, lte: now },
        },
      ],
    },
    include: {
      agreement: { select: { periodVersion: true } },
    },
    orderBy: [{ scheduledFor: 'asc' }],
    take: batchLimit,
  });

  const summary: DispatchSummary = {
    checked: due.length,
    delivered: 0,
    sent: 0,
    pendingApproval: 0,
    failed: 0,
    skipped: 0,
  };

  const prefsCache = new Map<string, Awaited<ReturnType<typeof getOrCreateReminderPrefs>>>();

  for (const r of due) {
    if (r.status === 'FAILED' && r.retryCount >= r.maxRetries) {
      summary.skipped++;
      continue;
    }

    // Atomic claim prevents duplicates on restart / concurrent pollers
    const claim = await prisma.rentReminder.updateMany({
      where: { id: r.id, status: r.status },
      data: { status: 'PROCESSING' },
    });
    if (claim.count === 0) {
      summary.skipped++;
      continue;
    }

    // Cancel stale reminders immediately if periodVersion moved ahead
    if (r.periodVersion !== r.agreement.periodVersion && !r.isManual) {
      await prisma.rentReminder.update({
        where: { id: r.id },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          cancelReason: 'Superseded by newer rental period',
        },
      });
      summary.skipped++;
      continue;
    }

    let prefs = prefsCache.get(r.ownerId);
    if (!prefs) {
      prefs = await getOrCreateReminderPrefs(r.ownerId);
      prefsCache.set(r.ownerId, prefs);
    }
    if (prefs.mode === 'APPROVAL' && !r.approvedAt && !r.isManual) {
      await prisma.rentReminder.update({
        where: { id: r.id },
        data: { status: 'PENDING_APPROVAL' },
      });

      const notif = await prisma.notification.create({
        data: {
          userId: r.ownerId,
          type: 'SYSTEM',
          title: 'Rent Reminder Needs Approval',
          message: `A scheduled rent reminder is waiting for your approval before sending.`,
          link: '/dashboard/owner/rent-reminders?filter=PENDING_APPROVAL',
        },
      });

      const io = getIO();
      if (io) {
        io.to(`user:${r.ownerId}`).emit('notification:new', { notification: notif });
      }

      summary.pendingApproval++;
      continue;
    }

    const updated = await executeReminderDelivery(r.id, deliveryAdapter, now);
    if (updated?.status === 'DELIVERED') summary.delivered++;
    else if (updated?.status === 'SENT') summary.sent++;
    else if (updated?.status === 'FAILED') summary.failed++;
    else summary.skipped++;
  }

  return summary;
};

// ------------------------------------------------------------------
// Owner Dashboard Queries & Manual Actions
// ------------------------------------------------------------------

const assertReminderOwnership = async (reminderId: string, ownerId: string, role?: string) => {
  const reminder = await prisma.rentReminder.findUnique({
    where: { id: reminderId },
    include: {
      tenant: true,
      agreement: { include: { listing: { select: { title: true } } } },
      owner: { select: { id: true, name: true, phone: true } },
    },
  });
  if (!reminder) throw new AppError('Rent reminder not found', 404);
  if (reminder.ownerId !== ownerId && role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
    throw new AppError('You do not have access to this rent reminder', 403);
  }
  return reminder;
};

export const approveAndSendReminder = async (
  reminderId: string,
  ownerId: string,
  role?: string,
  overrideMessage?: string,
  deliveryAdapter: DeliveryAdapter = defaultDeliveryAdapter
) => {
  const existing = await assertReminderOwnership(reminderId, ownerId, role);
  if (existing.status === 'CANCELLED') {
    throw new AppError('Cannot send a cancelled reminder', 400);
  }

  const now = new Date();
  await prisma.rentReminder.update({
    where: { id: existing.id },
    data: {
      approvedAt: now,
      status: 'PROCESSING',
      ...(overrideMessage !== undefined && overrideMessage.trim().length > 0
        ? { messageBody: overrideMessage.trim(), ownerEdited: true }
        : {}),
    },
  });

  return executeReminderDelivery(existing.id, deliveryAdapter, now);
};

export const editReminderMessage = async (
  reminderId: string,
  ownerId: string,
  messageBody: string,
  subject?: string,
  role?: string
) => {
  const existing = await assertReminderOwnership(reminderId, ownerId, role);
  if (['SENT', 'DELIVERED', 'CANCELLED'].includes(existing.status)) {
    throw new AppError(`Cannot edit a reminder that is already ${existing.status}`, 400);
  }
  return prisma.rentReminder.update({
    where: { id: existing.id },
    data: {
      messageBody: messageBody.trim(),
      ...(subject ? { subject: subject.trim() } : {}),
      ownerEdited: true,
    },
  });
};

export const rescheduleReminder = async (
  reminderId: string,
  ownerId: string,
  scheduledFor: Date,
  role?: string
) => {
  const existing = await assertReminderOwnership(reminderId, ownerId, role);
  if (['SENT', 'DELIVERED', 'CANCELLED'].includes(existing.status)) {
    throw new AppError(`Cannot reschedule a reminder in status ${existing.status}`, 400);
  }
  return prisma.rentReminder.update({
    where: { id: existing.id },
    data: {
      scheduledFor,
      status: 'SCHEDULED',
      nextRetryAt: null,
    },
  });
};

export const retryFailedReminder = async (
  reminderId: string,
  ownerId: string,
  role?: string,
  deliveryAdapter: DeliveryAdapter = defaultDeliveryAdapter
) => {
  const existing = await assertReminderOwnership(reminderId, ownerId, role);
  if (existing.status !== 'FAILED') {
    throw new AppError('Only failed reminders can be retried', 400);
  }

  const now = new Date();
  await prisma.rentReminder.update({
    where: { id: existing.id },
    data: { status: 'PROCESSING', nextRetryAt: null },
  });

  return executeReminderDelivery(existing.id, deliveryAdapter, now);
};

export const regenerateReminderWithAi = async (
  reminderId: string,
  ownerId: string,
  options: { language?: string; tone?: ReminderTone; role?: string }
) => {
  const existing = await assertReminderOwnership(reminderId, ownerId, options.role);
  if (['SENT', 'DELIVERED', 'CANCELLED'].includes(existing.status)) {
    throw new AppError(`Cannot regenerate a reminder in status ${existing.status}`, 400);
  }

  const prefs = await getOrCreateReminderPrefs(existing.ownerId);
  const lang = options.language ?? existing.language;
  const tone = options.tone ?? existing.tone;

  const generated = await generatePersonalizedRentMessage({
    ownerId: existing.ownerId,
    tenantName: existing.tenant.fullName,
    propertyName: existing.agreement.listing.title,
    unitLabel: existing.agreement.unitLabel,
    expirationDate: existing.agreement.expirationDate,
    timezone: existing.agreement.timezone,
    rentAmount: Number(existing.agreement.rentAmount),
    outstandingBalance: Number(existing.agreement.outstandingBalance),
    currency: existing.agreement.currency,
    offsetDays: existing.offsetDays,
    language: lang,
    tone,
    ownerName: existing.owner.name,
    ownerPhone: existing.owner.phone,
    customTemplateEn: prefs.customTemplateEn,
    customTemplateSw: prefs.customTemplateSw,
  });

  return prisma.rentReminder.update({
    where: { id: existing.id },
    data: {
      language: lang,
      tone,
      subject: generated.subject,
      messageBody: generated.messageBody,
      aiGenerated: generated.aiGenerated,
      ownerEdited: false,
    },
  });
};

export const sendManualReminder = async (
  ownerId: string,
  input: {
    agreementId: string;
    channel: ReminderChannel;
    language?: string;
    tone?: ReminderTone;
    customMessage?: string;
    scheduledFor?: Date;
  },
  role?: string,
  deliveryAdapter: DeliveryAdapter = defaultDeliveryAdapter
) => {
  const agreement = await prisma.rentalAgreement.findUnique({
    where: { id: input.agreementId },
    include: {
      tenant: true,
      listing: { select: { title: true } },
      owner: { select: { id: true, name: true, phone: true } },
    },
  });
  if (!agreement) throw new AppError('Rental agreement not found', 404);
  if (agreement.ownerId !== ownerId && role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
    throw new AppError('You do not have access to this rental agreement', 403);
  }

  const prefs = await getOrCreateReminderPrefs(agreement.ownerId);
  const now = new Date();
  const offsetDays = calendarDaysRemaining(agreement.expirationDate, now, agreement.timezone);
  const lang = input.language ?? agreement.tenant.preferredLanguage ?? 'en';
  const tone = input.tone ?? prefs.tone;

  let subject = `Rent Reminder — ${agreement.listing.title}`;
  let messageBody = input.customMessage?.trim() ?? '';
  let aiGenerated = false;

  if (!messageBody) {
    const generated = await generatePersonalizedRentMessage({
      ownerId: agreement.ownerId,
      tenantName: agreement.tenant.fullName,
      propertyName: agreement.listing.title,
      unitLabel: agreement.unitLabel,
      expirationDate: agreement.expirationDate,
      timezone: agreement.timezone,
      rentAmount: Number(agreement.rentAmount),
      outstandingBalance: Number(agreement.outstandingBalance),
      currency: agreement.currency,
      offsetDays,
      language: lang,
      tone,
      ownerName: agreement.owner.name,
      ownerPhone: agreement.owner.phone,
      customTemplateEn: prefs.customTemplateEn,
      customTemplateSw: prefs.customTemplateSw,
    });
    subject = generated.subject;
    messageBody = generated.messageBody;
    aiGenerated = generated.aiGenerated;
  }

  const isScheduledFuture =
    input.scheduledFor && input.scheduledFor.getTime() > now.getTime() + 5000;

  const reminder = await prisma.rentReminder.create({
    data: {
      ownerId: agreement.ownerId,
      tenantId: agreement.tenantId,
      agreementId: agreement.id,
      periodVersion: agreement.periodVersion,
      offsetDays,
      scheduledFor: input.scheduledFor ?? now,
      targetExpirationDate: agreement.expirationDate,
      channel: input.channel,
      status: isScheduledFuture ? 'SCHEDULED' : 'PROCESSING',
      language: lang,
      tone,
      subject,
      messageBody,
      aiGenerated,
      ownerEdited: Boolean(input.customMessage?.trim()),
      isManual: true,
      approvedAt: now,
      dedupeKey: null,
    },
  });

  if (isScheduledFuture) return reminder;
  return executeReminderDelivery(reminder.id, deliveryAdapter, now);
};

export const getOwnerRentDashboard = async (ownerId: string, referenceNow = new Date()) => {
  await refreshAgreementStatuses(referenceNow, ownerId);

  const [prefs, agreements, reminders, recentPayments] = await Promise.all([
    getOrCreateReminderPrefs(ownerId),
    prisma.rentalAgreement.findMany({
      where: { ownerId },
      include: {
        tenant: true,
        listing: { select: { id: true, title: true, city: true, region: true } },
        unit: { select: { id: true, floorNumber: true, unitNumber: true } },
        payments: { orderBy: { createdAt: 'desc' }, take: 3 },
        reminders: {
          where: { status: { not: 'CANCELLED' } },
          orderBy: { scheduledFor: 'asc' },
          take: 5,
        },
      },
      orderBy: { expirationDate: 'asc' },
    }),
    prisma.rentReminder.findMany({
      where: { ownerId },
      include: {
        tenant: { select: { id: true, fullName: true, phone: true, email: true } },
        agreement: {
          select: {
            id: true,
            unitLabel: true,
            expirationDate: true,
            rentAmount: true,
            currency: true,
            status: true,
            listing: { select: { id: true, title: true } },
          },
        },
        attempts: { orderBy: { attemptedAt: 'desc' }, take: 5 },
      },
      orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'desc' }],
      take: 250,
    }),
    prisma.rentPayment.findMany({
      where: { ownerId },
      include: {
        tenant: { select: { fullName: true } },
        agreement: { select: { unitLabel: true, listing: { select: { title: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    }),
  ]);

  const enrichedAgreements = agreements.map((ag) => {
    const daysRemaining = calendarDaysRemaining(ag.expirationDate, referenceNow, ag.timezone);
    const latestReminder = ag.reminders[0] ?? null;
    return {
      ...serializeDecimalFields(ag),
      daysRemaining,
      latestReminderStatus:
        daysRemaining < 0 ? 'OVERDUE' : latestReminder?.status ?? 'SCHEDULED',
    };
  });

  const summary = {
    totalAgreements: enrichedAgreements.length,
    expiringWithin7Days: enrichedAgreements.filter(
      (a) => a.daysRemaining >= 0 && a.daysRemaining <= 7
    ).length,
    expiringWithin3Days: enrichedAgreements.filter(
      (a) => a.daysRemaining >= 0 && a.daysRemaining <= 3
    ).length,
    expiringTomorrow: enrichedAgreements.filter((a) => a.daysRemaining === 1).length,
    expiringToday: enrichedAgreements.filter((a) => a.daysRemaining === 0).length,
    overdueCount: enrichedAgreements.filter((a) => a.daysRemaining < 0).length,
    upcomingScheduledCount: reminders.filter((r) => r.status === 'SCHEDULED').length,
    pendingApprovalCount: reminders.filter((r) => r.status === 'PENDING_APPROVAL').length,
    sentCount: reminders.filter((r) => r.status === 'SENT' || r.status === 'DELIVERED').length,
    deliveredCount: reminders.filter((r) => r.status === 'DELIVERED').length,
    failedCount: reminders.filter((r) => r.status === 'FAILED').length,
  };

  return {
    preferences: prefs,
    summary,
    agreements: enrichedAgreements,
    reminders: reminders.map((r) => ({
      ...r,
      agreement: serializeDecimalFields(r.agreement),
    })),
    recentPayments: recentPayments.map(serializeDecimalFields),
  };
};

export const getReminderHistory = async (
  reminderId: string,
  ownerId: string,
  role?: string
) => {
  await assertReminderOwnership(reminderId, ownerId, role);
  return prisma.rentReminder.findUnique({
    where: { id: reminderId },
    include: {
      tenant: { select: { id: true, fullName: true, phone: true, email: true } },
      agreement: {
        select: {
          id: true,
          unitLabel: true,
          expirationDate: true,
          status: true,
          listing: { select: { title: true } },
        },
      },
      attempts: { orderBy: { attemptedAt: 'desc' } },
    },
  });
};

export const handleDeliveryConfirmationWebhook = async (input: {
  providerMessageId: string;
  delivered: boolean;
  errorMessage?: string;
  rawPayload?: unknown;
}) => {
  const reminder = await prisma.rentReminder.findFirst({
    where: { providerMessageId: input.providerMessageId },
  });
  if (!reminder) return null;

  const now = new Date();
  await prisma.rentReminderDeliveryAttempt.create({
    data: {
      reminderId: reminder.id,
      attemptNumber: reminder.retryCount + 1,
      channel: reminder.channel,
      provider: 'provider-webhook',
      status: input.delivered ? 'DELIVERED' : 'FAILED',
      providerRef: input.providerMessageId,
      errorMessage: input.errorMessage ?? null,
      rawResponse: (input.rawPayload ?? undefined) as Prisma.InputJsonValue | undefined,
      attemptedAt: now,
    },
  });

  return prisma.rentReminder.update({
    where: { id: reminder.id },
    data: input.delivered
      ? { status: 'DELIVERED', deliveredAt: now, lastError: null }
      : {
          status: 'FAILED',
          failedAt: now,
          lastError: input.errorMessage ?? 'Provider reported delivery failure',
        },
  });
};

export const logSchedulerBoot = () => {
  logger.info('📅 Rent reminder service initialized');
};
