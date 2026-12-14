import crypto from 'crypto';
import { Request, Response } from 'express';
import { PaymentProvider, Prisma, RentalDurationUnit } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { config, serviceStatus, isDevelopment } from '../config';
import { normalizeTanzaniaPhone } from '../utils/helpers';
import {
  initiateStkPush,
  queryStkStatus,
  parseCallback,
} from '../services/mpesaService';
import {
  getEnabledPaymentProviders,
  initiateProviderCollection,
} from '../services/payments/paymentGateway';
import { verifyPesapalTransaction } from '../services/payments/pesapalAdapter';
import {
  computeOwnerPaymentSplit,
  createOwnerPayoutRequest,
  getCustomerTenantLeases,
  getOwnedPaymentDetail,
  getOwnerPaymentLedger,
  getOwnerPayoutProfile,
  resolveOwnerPayoutDestination,
  upsertOwnerPayoutProfile,
} from '../services/payments/ownerSettlementService';
import { calculateExpirationDate, calendarDaysRemaining } from '../services/rentDateUtils';
import { getOrCreateReminderPrefs, scheduleRemindersForAgreement } from '../services/rentReminderService';
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { logger } from '../utils/logger';
import { handleBookingPaidForRentReminder } from '../services/rentReminderService';
import type { InitiatePaymentInput } from '../validators/paymentValidators';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

const serializePayment = (p: {
  amount: unknown;
  commissionAmount?: unknown;
  ownerNetAmount?: unknown;
  [k: string]: unknown;
}) => ({
  ...p,
  amount: Number(p.amount),
  ...(p.commissionAmount !== undefined ? { commissionAmount: Number(p.commissionAmount) } : {}),
  ...(p.ownerNetAmount !== undefined ? { ownerNetAmount: Number(p.ownerNetAmount) } : {}),
});

const safeTimingCompare = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const markBookingPaidAtomic = async (params: {
  paymentId: string;
  bookingId: string;
  providerRef?: string;
  receiptUrl?: string | null;
  metadata?: Record<string, unknown>;
}) => {
  await prisma.$transaction(async (tx) => {
    const existing = await tx.payment.findUnique({ where: { id: params.paymentId } });
    if (!existing || existing.status === 'SUCCESS') return;

    await tx.payment.update({
      where: { id: existing.id },
      data: {
        status: 'SUCCESS',
        settlementStatus: 'CREDITED',
        ...(params.providerRef ? { providerRef: params.providerRef } : {}),
        ...(params.receiptUrl !== undefined ? { receiptUrl: params.receiptUrl } : {}),
        ...(params.metadata
          ? {
              metadata: {
                ...(typeof existing.metadata === 'object' && existing.metadata !== null
                  ? (existing.metadata as Record<string, unknown>)
                  : {}),
                ...params.metadata,
              } as Prisma.InputJsonValue,
            }
          : {}),
      },
    });

    await tx.booking.update({
      where: { id: params.bookingId },
      data: { status: 'PAID' },
    });

    const booking = await tx.booking.findUnique({
      where: { id: params.bookingId },
      include: { listing: { select: { ownerId: true, title: true } } },
    });

    if (booking) {
      const net = Number(existing.ownerNetAmount) > 0
        ? Number(existing.ownerNetAmount)
        : Number(existing.amount);
      await tx.notification.createMany({
        data: [
          {
            userId: booking.guestId,
            type: 'PAYMENT',
            title: 'Payment confirmed',
            message: `Your payment of ${Number(existing.amount).toLocaleString()} ${existing.currency} for "${booking.listing.title}" is confirmed.`,
            link: `/dashboard/guest/bookings`,
          },
          {
            userId: booking.listing.ownerId,
            type: 'PAYMENT',
            title: 'Payment credited to your owner account',
            message: `Received ${Number(existing.amount).toLocaleString()} ${existing.currency} for "${booking.listing.title}". Net owner payout (${net.toLocaleString()} ${existing.currency}) credited to your private payment ledger.`,
            link: `/dashboard/owner/payments`,
          },
        ],
      });
    }
  });

  void handleBookingPaidForRentReminder(params.bookingId).catch((err) =>
    logger.error('Rent reminder payment sync error:', err)
  );
};

const markRentPaymentPaidAtomic = async (rentPaymentId: string, providerRef?: string) => {
  const rp = await prisma.rentPayment.findUnique({
    where: { id: rentPaymentId },
    include: {
      agreement: {
        include: {
          tenant: true,
          listing: { select: { title: true } },
          owner: { select: { id: true, name: true, phone: true } },
        },
      },
    },
  });
  if (!rp || rp.status === 'PAID') return rp;

  const now = new Date();
  const ag = rp.agreement;
  const isEarlyOrOnTime = now.getTime() <= ag.expirationDate.getTime();
  const newStart = isEarlyOrOnTime ? ag.expirationDate : now;
  const newEnd = calculateExpirationDate(newStart, rp.durationValue, rp.durationUnit, ag.timezone);
  const newVersion = ag.periodVersion + 1;
  const daysLeft = calendarDaysRemaining(newEnd, now, ag.timezone);
  const nextStatus = daysLeft < 0 ? 'OVERDUE' : daysLeft <= 7 ? 'EXPIRING_SOON' : 'ACTIVE';
  const prefs = await getOrCreateReminderPrefs(ag.ownerId);

  return prisma.$transaction(async (tx) => {
    const updatedRp = await tx.rentPayment.update({
      where: { id: rp.id },
      data: {
        status: 'PAID',
        settlementStatus: 'CREDITED',
        periodStart: newStart,
        periodEnd: newEnd,
        paidAt: now,
        ...(providerRef ? { providerRef } : {}),
      },
    });

    const updatedAg = await tx.rentalAgreement.update({
      where: { id: ag.id },
      data: {
        currentPeriodStart: newStart,
        expirationDate: newEnd,
        durationValue: rp.durationValue,
        durationUnit: rp.durationUnit,
        rentAmount: rp.amount,
        outstandingBalance: new Prisma.Decimal(0),
        status: nextStatus,
        periodVersion: newVersion,
        lastPaidAt: now,
      },
    });

    await tx.rentReminder.updateMany({
      where: {
        agreementId: ag.id,
        periodVersion: { lt: newVersion },
        status: { in: ['SCHEDULED', 'PENDING_APPROVAL', 'FAILED', 'PROCESSING'] },
      },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
        cancelReason: `Superseded by verified online rent payment (${rp.id})`,
      },
    });

    await scheduleRemindersForAgreement(tx, {
      agreement: updatedAg,
      tenant: ag.tenant,
      listing: ag.listing,
      owner: ag.owner,
      prefs,
      referenceNow: now,
    });

    await tx.notification.create({
      data: {
        userId: ag.ownerId,
        type: 'PAYMENT',
        title: 'Tenant Rent Payment Received',
        message: `${ag.tenant.fullName} paid ${Number(rp.amount).toLocaleString()} ${rp.currency} for "${ag.listing.title}". Net owner payout credited to your private ledger.`,
        link: '/dashboard/owner/payments',
      },
    });

    return updatedRp;
  });
};

/**
 * Map a provider selection to the service-availability check.
 * Currently only M-Pesa has a real implementation; the other two
 * providers are stored on the payment row but always reply "Coming Soon".
 */
const isProviderAvailable = (provider: PaymentProvider): boolean => {
  if (provider === 'MPESA') return serviceStatus.mpesa;
  // Tigo Pesa + Airtel Money: not integrated yet
  return false;
};

const providerComingSoonMessage = (provider: PaymentProvider): string => {
  switch (provider) {
    case 'MPESA':
      return 'M-Pesa payments are coming soon. Please check back later.';
    case 'TIGO_PESA':
      return 'Tigo Pesa payments are coming soon. Please check back later.';
    case 'AIRTEL_MONEY':
      return 'Airtel Money payments are coming soon. Please check back later.';
    case 'CARD':
      return 'Card payments are coming soon. Please check back later.';
    case 'AZAMPAY':
      return 'AzamPay payments are coming soon. Please check back later.';
    case 'PESAPAL':
      return 'Pesapal international Visa/Mastercard payments are coming soon. Please check back later.';
    case 'CASH':
      return 'Pay cash directly.';
    default:
      return 'This payment method is coming soon.';
  }
};

// ------------------------------------------------------------------
// POST /api/payments/mpesa/initiate
// ------------------------------------------------------------------
export const initiatePayment = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { bookingId, provider: rawProvider, phone: rawPhone } =
    req.body as InitiatePaymentInput;

  const provider: PaymentProvider = rawProvider ?? 'MPESA';

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { listing: { select: { title: true, ownerId: true, city: true } } },
  });

  if (!booking) throw new AppError('Booking not found', 404);
  if (booking.guestId !== req.user.id) {
    throw new AppError('You can only pay for your own bookings', 403);
  }
  if (booking.status === 'CANCELLED') {
    throw new AppError('Booking is cancelled', 400);
  }
  if (booking.status === 'PAID' || booking.status === 'COMPLETED') {
    throw new AppError('Booking has already been paid', 400);
  }
  if (booking.status !== 'CONFIRMED') {
    throw new AppError(
      'Booking must be confirmed by the owner before payment',
      400
    );
  }

  // Friendly "Coming Soon" for unavailable providers
  if (!isProviderAvailable(provider)) {
    throw new AppError(providerComingSoonMessage(provider), 503);
  }

  // Reuse or create the payment row
  const phoneSource = rawPhone ?? req.user.phone;
  if (!phoneSource) {
    throw new AppError(
      'No phone number on file. Please add a phone number to your profile before paying with M-Pesa.',
      400
    );
  }
  const phone = normalizeTanzaniaPhone(phoneSource);

  const [split, destination] = await Promise.all([
    computeOwnerPaymentSplit({
      amount: Number(booking.totalPrice),
      city: booking.listing.city,
      target: 'BOOKING',
    }),
    resolveOwnerPayoutDestination(booking.listing.ownerId),
  ]);

  let payment = await prisma.payment.findUnique({ where: { bookingId } });
  if (payment && payment.status === 'SUCCESS') {
    throw new AppError('Payment already completed', 400);
  }

  if (!payment) {
    payment = await prisma.payment.create({
      data: {
        bookingId,
        userId: req.user.id,
        recipientOwnerId: booking.listing.ownerId,
        amount: booking.totalPrice,
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: destination as unknown as Prisma.InputJsonValue,
        currency: booking.currency,
        provider,
        status: 'PENDING',
        settlementStatus: 'PENDING_SETTLEMENT',
        phoneNumber: phone,
      },
    });
  } else {
    payment = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        recipientOwnerId: booking.listing.ownerId,
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: destination as unknown as Prisma.InputJsonValue,
        provider,
        status: 'PENDING',
        settlementStatus: 'PENDING_SETTLEMENT',
        phoneNumber: phone,
        providerRef: null,
      },
    });
  }

  // Trigger STK Push
  const stk = await initiateStkPush({
    phone,
    amount: Number(booking.totalPrice),
    accountRef: booking.id,
    description: `NyumbaLink — ${booking.listing.title}`,
  });

  // Save the CheckoutRequestID as providerRef so the callback can find us
  const updated = await prisma.payment.update({
    where: { id: payment.id },
    data: {
      providerRef: stk.checkoutRequestId,
      metadata: {
        merchantRequestId: stk.merchantRequestId,
        customerMessage: stk.customerMessage,
      },
    },
  });

  res.status(201).json({
    success: true,
    message:
      'STK Push sent. Ask the customer to enter their M-Pesa PIN on their phone.',
    data: {
      payment: serializePayment(updated),
      customerMessage: stk.customerMessage,
    },
  });
};

// ------------------------------------------------------------------
// POST /api/payments/mpesa/callback
// Public — called by Safaricom. Must return 200 quickly.
// ------------------------------------------------------------------
export const mpesaCallback = async (
  req: Request,
  res: Response
): Promise<void> => {
  // Always respond 200 to Daraja — even on internal error — so it stops retrying
  try {
    if (config.mpesa.webhookSecret) {
      const provided = String(req.headers['x-webhook-secret'] ?? req.query.token ?? '');
      const a = Buffer.from(provided);
      const b = Buffer.from(config.mpesa.webhookSecret);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        logger.warn('M-Pesa callback rejected: invalid webhook secret');
        res.status(401).json({ ResultCode: 1, ResultDesc: 'Unauthorized' });
        return;
      }
    }

    const parsed = parseCallback(req.body);
    if (!parsed) {
      logger.warn('M-Pesa callback: malformed body');
      res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
      return;
    }

    const payment = await prisma.payment.findFirst({
      where: { providerRef: parsed.checkoutRequestId },
    });

    if (!payment) {
      logger.warn(
        `M-Pesa callback: no payment with providerRef ${parsed.checkoutRequestId}`
      );
      res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
      return;
    }

    if (payment.status === 'SUCCESS') {
      res.json({ ResultCode: 0, ResultDesc: 'Already processed' });
      return;
    }

    const success = parsed.resultCode === '0';

    if (success) {
      // Re-verify directly with Daraja STK Query when live credentials are configured
      if (serviceStatus.mpesa) {
        try {
          const verified = await queryStkStatus(parsed.checkoutRequestId);
          if (verified.resultCode !== '0') {
            logger.warn(
              `M-Pesa callback spoof/mismatch rejected for ${parsed.checkoutRequestId}: Daraja returned ${verified.resultCode}`
            );
            res.json({ ResultCode: 0, ResultDesc: 'Rejected unverified' });
            return;
          }
        } catch (verifyErr) {
          logger.warn(
            `M-Pesa STK Query verification failed for ${parsed.checkoutRequestId}: ${(verifyErr as Error).message}`
          );
          if (!config.mpesa.webhookSecret) {
            res.json({ ResultCode: 0, ResultDesc: 'Deferred verification' });
            return;
          }
        }
      }

      await markBookingPaidAtomic({
        paymentId: payment.id,
        bookingId: payment.bookingId,
        receiptUrl: parsed.mpesaReceiptNumber ?? null,
        metadata: {
          resultCode: parsed.resultCode,
          resultDesc: parsed.resultDesc,
          mpesaReceiptNumber: parsed.mpesaReceiptNumber,
          transactionDate: parsed.transactionDate,
          callbackPhone: parsed.phoneNumber,
        },
      });
    } else {
      await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: 'FAILED',
          settlementStatus: 'FAILED',
          metadata: {
            ...(typeof payment.metadata === 'object' && payment.metadata !== null
              ? (payment.metadata as Record<string, unknown>)
              : {}),
            resultCode: parsed.resultCode,
            resultDesc: parsed.resultDesc,
          },
        },
      });
    }

    logger.info(
      `M-Pesa callback processed for booking ${payment.bookingId} — resultCode=${parsed.resultCode}`
    );

    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    logger.error(`M-Pesa callback error: ${(err as Error).message}`);
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  }
};

// ------------------------------------------------------------------
// POST /api/payments/mpesa/simulate  (DEV ONLY)
// Marks a pending payment as SUCCESS and flips the booking to PAID.
// Lets the frontend test the full flow without real Daraja credentials.
// ------------------------------------------------------------------
export const simulatePaymentSuccess = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!isDevelopment) {
    throw new AppError('This endpoint is only available in development', 403);
  }
  if (!req.user) throw new AppError('Authentication required', 401);

  const { bookingId } = req.body as { bookingId: string };
  if (!bookingId) throw new AppError('bookingId is required', 400);

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { listing: { select: { ownerId: true, title: true } } },
  });
  if (!booking) throw new AppError('Booking not found', 404);
  if (booking.guestId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('You can only simulate payments for your own bookings', 403);
  }
  if (booking.status === 'PAID' || booking.status === 'COMPLETED') {
    throw new AppError('Booking is already paid', 400);
  }

  const fakeReceipt = `SIM${Date.now().toString().slice(-8)}`;

  const result = await prisma.$transaction(async (tx) => {
    let payment = await tx.payment.findUnique({ where: { bookingId } });
    if (!payment) {
      payment = await tx.payment.create({
        data: {
          bookingId,
          userId: booking.guestId,
          amount: booking.totalPrice,
          currency: booking.currency,
          provider: 'MPESA',
          status: 'SUCCESS',
          phoneNumber: req.user!.phone,
          providerRef: `SIM-${Date.now()}`,
          receiptUrl: fakeReceipt,
          metadata: {
            simulated: true,
            simulatedAt: new Date().toISOString(),
          },
        },
      });
    } else {
      payment = await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'SUCCESS',
          receiptUrl: fakeReceipt,
          providerRef: payment.providerRef ?? `SIM-${Date.now()}`,
          metadata: {
            ...(typeof payment.metadata === 'object' && payment.metadata !== null
              ? (payment.metadata as Record<string, unknown>)
              : {}),
            simulated: true,
            simulatedAt: new Date().toISOString(),
          },
        },
      });
    }

    await tx.booking.update({
      where: { id: bookingId },
      data: { status: 'PAID' },
    });

    await tx.notification.createMany({
      data: [
        {
          userId: booking.guestId,
          type: 'PAYMENT',
          title: 'Payment received (simulated)',
          message: `Simulated payment of ${Number(booking.totalPrice).toLocaleString()} ${booking.currency} succeeded. Receipt: ${fakeReceipt}`,
          link: `/bookings/${booking.id}`,
        },
        {
          userId: booking.listing.ownerId,
          type: 'PAYMENT',
          title: 'Guest paid (simulated)',
          message: `A guest paid for "${booking.listing.title}". Booking is now PAID.`,
          link: `/bookings/${booking.id}`,
        },
      ],
    });

    return payment;
  });

  res.json({
    success: true,
    message: 'Payment simulated successfully (development only)',
    data: { payment: serializePayment(result), receipt: fakeReceipt },
  });
};

// ------------------------------------------------------------------
// GET /api/payments/:bookingId
// ------------------------------------------------------------------
export const getPaymentForBooking = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const booking = await prisma.booking.findUnique({
    where: { id: req.params.bookingId },
    include: { listing: { select: { ownerId: true } }, payment: true },
  });

  if (!booking) throw new AppError('Booking not found', 404);

  const isGuest = booking.guestId === req.user.id;
  const isOwner = booking.listing.ownerId === req.user.id;
  const isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  if (!isGuest && !isOwner && !isAdmin) {
    throw new AppError('You do not have access to this payment', 403);
  }

  res.json({
    success: true,
    data: {
      bookingId: booking.id,
      bookingStatus: booking.status,
      payment: booking.payment ? serializePayment(booking.payment) : null,
    },
  });
};

// ------------------------------------------------------------------
// GET /api/payments/my  — all payments I made as a guest
// ------------------------------------------------------------------
export const myPayments = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const payments = await prisma.payment.findMany({
    where: { userId: req.user.id },
    orderBy: { createdAt: 'desc' },
    include: {
      booking: {
        select: {
          id: true,
          status: true,
          checkIn: true,
          checkOut: true,
          listing: { select: { id: true, title: true, city: true, region: true } },
        },
      },
    },
  });

  res.json({
    success: true,
    data: { payments: payments.map(serializePayment) },
  });
};

// ------------------------------------------------------------------
// GET /api/payments/mpesa/status/:checkoutRequestId  (dev helper)
// Queries Daraja for the current state of an STK push.
// ------------------------------------------------------------------
export const mpesaStatus = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const result = await queryStkStatus(req.params.checkoutRequestId);
  res.json({ success: true, data: result });
};

// ------------------------------------------------------------------
// GET /api/payments/providers — active payment methods configured by Super Admin
// ------------------------------------------------------------------
export const listActivePaymentProviders = async (
  _req: Request,
  res: Response
): Promise<void> => {
  await ensurePlatformDefaults();
  const providers = await getEnabledPaymentProviders();
  res.json({ success: true, data: { providers } });
};

// ------------------------------------------------------------------
// POST /api/payments/azampay/initiate — pay for booking or ride via AzamPay
// ------------------------------------------------------------------
export const initiateAzamPay = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { targetType, targetId, phone, method } = req.body as {
    targetType: 'BOOKING' | 'RIDE';
    targetId: string;
    phone: string;
    method?: string;
  };

  if (!targetType || !targetId || !phone) {
    throw new AppError('targetType, targetId, and phone are required', 400);
  }

  const normalizedPhone = normalizeTanzaniaPhone(phone);

  if (targetType === 'BOOKING') {
    const booking = await prisma.booking.findUnique({
      where: { id: targetId },
      include: { listing: { select: { ownerId: true, title: true, city: true } } },
    });
    if (!booking) throw new AppError('Booking not found', 404);
    if (booking.guestId !== req.user.id) throw new AppError('Forbidden', 403);
    if (booking.status === 'CANCELLED') throw new AppError('Booking is cancelled', 400);
    if (booking.status === 'PAID' || booking.status === 'COMPLETED') {
      throw new AppError('Booking has already been paid', 400);
    }
    if (booking.status !== 'CONFIRMED') {
      throw new AppError('Booking must be confirmed by the owner before payment', 400);
    }

    const [split, destination] = await Promise.all([
      computeOwnerPaymentSplit({
        amount: Number(booking.totalPrice),
        city: booking.listing.city,
        target: 'BOOKING',
      }),
      resolveOwnerPayoutDestination(booking.listing.ownerId),
    ]);

    const externalId = `BOOKING_${booking.id}`;
    const result = await initiateProviderCollection('AZAMPAY', {
      amount: Number(booking.totalPrice),
      currency: booking.currency,
      phoneNumber: normalizedPhone,
      externalId,
      method,
    });

    const payment = await prisma.payment.upsert({
      where: { bookingId: booking.id },
      update: {
        recipientOwnerId: booking.listing.ownerId,
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: destination as unknown as Prisma.InputJsonValue,
        provider: 'AZAMPAY',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
        settlementStatus: result.status === 'FAILED' ? 'FAILED' : 'PENDING_SETTLEMENT',
        providerRef: result.providerRef ?? externalId,
        phoneNumber: normalizedPhone,
      },
      create: {
        bookingId: booking.id,
        userId: req.user.id,
        recipientOwnerId: booking.listing.ownerId,
        amount: booking.totalPrice,
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: destination as unknown as Prisma.InputJsonValue,
        currency: booking.currency,
        provider: 'AZAMPAY',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
        settlementStatus: result.status === 'FAILED' ? 'FAILED' : 'PENDING_SETTLEMENT',
        providerRef: result.providerRef ?? externalId,
        phoneNumber: normalizedPhone,
      },
    });

    res.json({
      success: result.status !== 'FAILED',
      message: result.message,
      data: {
        status: result.status,
        providerRef: result.providerRef,
        sandboxMode: !serviceStatus.azampay,
        recipientOwner: destination.ownerName,
        payment: serializePayment(payment),
      },
    });
    return;
  }

  // targetType === 'RIDE'
  const ride = await prisma.ride.findUnique({ where: { id: targetId } });
  if (!ride) throw new AppError('Ride not found', 404);
  if (ride.riderId !== req.user.id) throw new AppError('Forbidden', 403);

  const fare = Number(ride.finalFare ?? ride.estimatedFare);
  const externalId = `RIDE_${ride.id}`;
  const result = await initiateProviderCollection('AZAMPAY', {
    amount: fare,
    currency: ride.currency,
    phoneNumber: normalizedPhone,
    externalId,
    method,
  });

  await prisma.ride.update({
    where: { id: ride.id },
    data: {
      paymentProvider: 'AZAMPAY',
      providerRef: result.providerRef ?? externalId,
    },
  });

  res.json({
    success: result.status !== 'FAILED',
    message: result.message,
    data: { status: result.status, providerRef: result.providerRef },
  });
};

// ------------------------------------------------------------------
// POST /api/payments/azampay/callback — idempotent AzamPay webhook
// ------------------------------------------------------------------
export const azampayCallback = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (config.azampay.webhookSecret) {
    const provided = String(
      req.headers['x-azampay-signature'] ??
        req.headers['x-webhook-secret'] ??
        req.headers.authorization?.replace(/^Bearer\s+/i, '') ??
        ''
    );
    if (!provided || !safeTimingCompare(provided, config.azampay.webhookSecret)) {
      throw new AppError('Invalid AzamPay webhook signature', 401);
    }
  } else if (!serviceStatus.azampay && !isDevelopment) {
    throw new AppError('AzamPay webhook verification secret not configured', 403);
  }

  const payload = req.body as {
    utilityref?: string;
    externalId?: string;
    transactionId?: string;
    transactionstatus?: string;
    status?: string;
  };

  const ref = payload.utilityref ?? payload.externalId ?? '';
  const txStatus = (payload.transactionstatus ?? payload.status ?? '').toLowerCase();
  const isSuccess = txStatus === 'success' || txStatus === 'completed';

  if (ref.startsWith('BOOKING_')) {
    const bookingId = ref.replace('BOOKING_', '');
    const existing = await prisma.payment.findUnique({ where: { bookingId } });
    if (existing && existing.status === 'PENDING') {
      if (isSuccess) {
        await markBookingPaidAtomic({
          paymentId: existing.id,
          bookingId,
          providerRef: payload.transactionId ?? existing.providerRef ?? undefined,
          metadata: payload as Record<string, unknown>,
        });
      } else {
        await prisma.payment.update({
          where: { id: existing.id },
          data: {
            status: 'FAILED',
            settlementStatus: 'FAILED',
            providerRef: payload.transactionId ?? existing.providerRef,
            metadata: payload as Prisma.InputJsonValue,
          },
        });
      }
    }
  } else if (ref.startsWith('RENT_')) {
    const rentPaymentId = ref.replace('RENT_', '');
    if (isSuccess) {
      await markRentPaymentPaidAtomic(rentPaymentId, payload.transactionId);
    } else {
      await prisma.rentPayment.updateMany({
        where: { id: rentPaymentId, status: 'PENDING' },
        data: { status: 'FAILED', settlementStatus: 'FAILED' },
      });
    }
  } else if (ref.startsWith('RIDE_')) {
    const rideId = ref.replace('RIDE_', '');
    const ride = await prisma.ride.findUnique({ where: { id: rideId } });
    if (ride && ride.paymentStatus !== 'SUCCESS' && isSuccess) {
      await prisma.ride.update({
        where: { id: rideId },
        data: {
          paymentStatus: 'SUCCESS',
          status: ride.status === 'COMPLETED' ? 'PAID' : ride.status,
          providerRef: payload.transactionId ?? ride.providerRef,
        },
      });
    }
  }

  res.json({ success: true });
};

// ------------------------------------------------------------------
// POST /api/payments/pesapal/initiate — international Visa/Mastercard checkout
// ------------------------------------------------------------------
export const initiatePesapal = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { targetType, targetId, email, phone } = req.body as {
    targetType: 'BOOKING' | 'RIDE';
    targetId: string;
    email?: string;
    phone?: string;
  };

  if (!targetType || !targetId) {
    throw new AppError('targetType and targetId are required', 400);
  }

  const payer = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { email: true, phone: true },
  });
  const payerEmail = email?.trim() || payer?.email || 'guest@nyumbalink.co.tz';
  const payerPhone = phone?.trim() || payer?.phone || '';

  if (targetType === 'BOOKING') {
    const booking = await prisma.booking.findUnique({
      where: { id: targetId },
      include: { listing: { select: { title: true, ownerId: true, city: true } } },
    });
    if (!booking) throw new AppError('Booking not found', 404);
    if (booking.guestId !== req.user.id) throw new AppError('Forbidden', 403);
    if (booking.status === 'CANCELLED') throw new AppError('Booking is cancelled', 400);
    if (booking.status === 'PAID' || booking.status === 'COMPLETED') {
      throw new AppError('Booking has already been paid', 400);
    }
    if (booking.status !== 'CONFIRMED') {
      throw new AppError('Booking must be confirmed by the owner before payment', 400);
    }

    const [split, destination] = await Promise.all([
      computeOwnerPaymentSplit({
        amount: Number(booking.totalPrice),
        city: booking.listing.city,
        target: 'BOOKING',
      }),
      resolveOwnerPayoutDestination(booking.listing.ownerId),
    ]);

    const externalId = `BOOKING_${booking.id}`;
    const result = await initiateProviderCollection('PESAPAL', {
      amount: Number(booking.totalPrice),
      currency: booking.currency,
      phoneNumber: payerPhone,
      email: payerEmail,
      description: `NyumbaLink Booking — ${booking.listing.title}`,
      externalId,
    });

    const payment = await prisma.payment.upsert({
      where: { bookingId: booking.id },
      update: {
        recipientOwnerId: booking.listing.ownerId,
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: destination as unknown as Prisma.InputJsonValue,
        provider: 'PESAPAL',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
        settlementStatus: result.status === 'FAILED' ? 'FAILED' : 'PENDING_SETTLEMENT',
        providerRef: result.providerRef ?? externalId,
        phoneNumber: payerPhone || null,
      },
      create: {
        bookingId: booking.id,
        userId: req.user.id,
        recipientOwnerId: booking.listing.ownerId,
        amount: booking.totalPrice,
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: destination as unknown as Prisma.InputJsonValue,
        currency: booking.currency,
        provider: 'PESAPAL',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
        settlementStatus: result.status === 'FAILED' ? 'FAILED' : 'PENDING_SETTLEMENT',
        providerRef: result.providerRef ?? externalId,
        phoneNumber: payerPhone || null,
      },
    });

    res.json({
      success: result.status !== 'FAILED',
      message: result.message,
      data: {
        status: result.status,
        providerRef: result.providerRef,
        redirectUrl: result.redirectUrl,
        sandboxMode: !serviceStatus.pesapal,
        recipientOwner: destination.ownerName,
        payment: serializePayment(payment),
      },
    });
    return;
  }

  // targetType === 'RIDE'
  const ride = await prisma.ride.findUnique({ where: { id: targetId } });
  if (!ride) throw new AppError('Ride not found', 404);
  if (ride.riderId !== req.user.id) throw new AppError('Forbidden', 403);

  const fare = Number(ride.finalFare ?? ride.estimatedFare);
  const externalId = `RIDE_${ride.id}`;
  const result = await initiateProviderCollection('PESAPAL', {
    amount: fare,
    currency: ride.currency,
    phoneNumber: payerPhone,
    email: payerEmail,
    description: `NyumbaRide ${ride.pickupAddress} to ${ride.dropoffAddress}`,
    externalId,
  });

  await prisma.ride.update({
    where: { id: ride.id },
    data: {
      paymentProvider: 'PESAPAL',
      providerRef: result.providerRef ?? externalId,
    },
  });

  res.json({
    success: result.status !== 'FAILED',
    message: result.message,
    data: {
      status: result.status,
      providerRef: result.providerRef,
      redirectUrl: result.redirectUrl,
    },
  });
};

// ------------------------------------------------------------------
// GET / POST /api/payments/pesapal-ipn — Pesapal webhook / IPN handler
// ------------------------------------------------------------------
export const pesapalIpn = async (req: Request, res: Response): Promise<void> => {
  const merchantRef = String(
    req.query.OrderMerchantReference ?? req.body?.OrderMerchantReference ?? ''
  );
  const trackingId = String(
    req.query.OrderTrackingId ?? req.body?.OrderTrackingId ?? ''
  );

  if (!trackingId || !merchantRef) {
    res.json({ orderNotificationType: 'IPNCHANGE', orderTrackingId: trackingId, status: 200 });
    return;
  }

  // When Pesapal API credentials are configured, verify transaction completion server-to-server!
  if (serviceStatus.pesapal) {
    const cfg = await prisma.paymentProviderConfig.findUnique({ where: { provider: 'PESAPAL' } });
    const mode = cfg?.mode === 'live' ? 'live' : 'sandbox';
    const verification = await verifyPesapalTransaction(trackingId, mode);
    if (!verification.verified || !verification.completed) {
      logger.warn(`Pesapal IPN rejected or incomplete for ${merchantRef} (${trackingId}): ${verification.statusDescription}`);
      res.json({ orderNotificationType: 'IPNCHANGE', orderTrackingId: trackingId, status: 200 });
      return;
    }
  } else if (!isDevelopment) {
    throw new AppError('Pesapal IPN verification requires configured credentials in production', 403);
  }

  if (merchantRef.startsWith('BOOKING_')) {
    const bookingId = merchantRef.replace('BOOKING_', '');
    const existing = await prisma.payment.findUnique({ where: { bookingId } });
    if (existing && existing.status === 'PENDING') {
      await markBookingPaidAtomic({
        paymentId: existing.id,
        bookingId,
        providerRef: trackingId,
      });
    }
  } else if (merchantRef.startsWith('RENT_')) {
    const rentPaymentId = merchantRef.replace('RENT_', '');
    await markRentPaymentPaidAtomic(rentPaymentId, trackingId);
  } else if (merchantRef.startsWith('RIDE_')) {
    const rideId = merchantRef.replace('RIDE_', '');
    const ride = await prisma.ride.findUnique({ where: { id: rideId } });
    if (ride && ride.paymentStatus !== 'SUCCESS') {
      await prisma.ride.update({
        where: { id: rideId },
        data: {
          paymentStatus: 'SUCCESS',
          status: ride.status === 'COMPLETED' ? 'PAID' : ride.status,
          providerRef: trackingId,
        },
      });
    }
  }

  res.json({ orderNotificationType: 'IPNCHANGE', orderTrackingId: trackingId, status: 200 });
};

// ------------------------------------------------------------------
// POST /api/payments/sandbox/confirm — strictly guarded sandbox-only confirmation
// Never works when provider is in LIVE mode or live credentials are active!
// ------------------------------------------------------------------
export const sandboxConfirmPayment = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { targetType, targetId } = req.body as {
    targetType: 'BOOKING' | 'RENT';
    targetId: string;
  };

  if (targetType === 'BOOKING') {
    const booking = await prisma.booking.findUnique({
      where: { id: targetId },
      include: { listing: { select: { ownerId: true, city: true } }, payment: true },
    });
    if (!booking) throw new AppError('Booking not found', 404);
    if (booking.guestId !== req.user.id) {
      throw new AppError('You can only complete your own booking payment', 403);
    }
    if (booking.status !== 'CONFIRMED') {
      throw new AppError('Booking must be confirmed by the owner before payment', 400);
    }
    if (!booking.payment) {
      throw new AppError('Initiate payment checkout first', 400);
    }

    const cfg = await prisma.paymentProviderConfig.findUnique({
      where: { provider: booking.payment.provider },
    });
    const isLiveConfigured =
      (booking.payment.provider === 'AZAMPAY' && serviceStatus.azampay) ||
      (booking.payment.provider === 'PESAPAL' && serviceStatus.pesapal) ||
      (booking.payment.provider === 'MPESA' && serviceStatus.mpesa);

    if (cfg?.mode === 'live' || isLiveConfigured) {
      throw new AppError(
        'Sandbox confirmation is disabled when live payment credentials or LIVE mode are active.',
        403
      );
    }

    const ref = `SBX-${Date.now().toString().slice(-8)}`;
    await markBookingPaidAtomic({
      paymentId: booking.payment.id,
      bookingId: booking.id,
      providerRef: ref,
      receiptUrl: ref,
      metadata: { sandboxConfirmed: true, confirmedBy: req.user.id },
    });

    const updated = await prisma.payment.findUnique({ where: { id: booking.payment.id } });
    res.json({
      success: true,
      message: 'Sandbox payment confirmed and credited to the property owner.',
      data: { payment: updated ? serializePayment(updated) : null, receipt: ref },
    });
    return;
  }

  if (targetType === 'RENT') {
    const rp = await prisma.rentPayment.findUnique({
      where: { id: targetId },
      include: { agreement: { include: { tenant: true } } },
    });
    if (!rp) throw new AppError('Rent payment record not found', 404);

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { phone: true, email: true },
    });
    const userPhone = user?.phone ? normalizeTanzaniaPhone(user.phone) : null;
    const isTenant =
      rp.agreement.tenant.guestUserId === req.user.id ||
      (userPhone && rp.agreement.tenant.phone === userPhone) ||
      (user?.email && rp.agreement.tenant.email === user.email.toLowerCase());
    if (!isTenant && rp.ownerId !== req.user.id) {
      throw new AppError('You do not have permission for this rent payment', 403);
    }

    const cfg = await prisma.paymentProviderConfig.findUnique({
      where: { provider: rp.provider },
    });
    const isLiveConfigured =
      (rp.provider === 'AZAMPAY' && serviceStatus.azampay) ||
      (rp.provider === 'PESAPAL' && serviceStatus.pesapal) ||
      (rp.provider === 'MPESA' && serviceStatus.mpesa);
    if (cfg?.mode === 'live' || isLiveConfigured) {
      throw new AppError(
        'Sandbox confirmation is disabled when live payment credentials or LIVE mode are active.',
        403
      );
    }

    const ref = `SBX-RENT-${Date.now().toString().slice(-7)}`;
    const updated = await markRentPaymentPaidAtomic(rp.id, ref);
    res.json({
      success: true,
      message: 'Sandbox rent renewal payment credited to the owner and schedule recalculated.',
      data: { rentPayment: updated ? serializePayment(updated as unknown as { amount: unknown }) : null, receipt: ref },
    });
    return;
  }

  throw new AppError('Unsupported targetType', 400);
};

// ------------------------------------------------------------------
// Customer Self-Service Rent Renewal Portal
// ------------------------------------------------------------------
export const getMyRentLeases = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const leases = await getCustomerTenantLeases(req.user.id);
  res.json({ success: true, data: { leases } });
};

export const initiateRentPayment = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { agreementId, durationValue, durationUnit, provider, phone, method, email } =
    req.body as {
      agreementId: string;
      durationValue: number;
      durationUnit: RentalDurationUnit;
      provider: 'AZAMPAY' | 'PESAPAL' | 'MPESA';
      phone?: string;
      method?: string;
      email?: string;
    };

  if (!agreementId || !durationValue || durationValue <= 0) {
    throw new AppError('agreementId and positive durationValue are required', 400);
  }

  const ag = await prisma.rentalAgreement.findUnique({
    where: { id: agreementId },
    include: {
      tenant: true,
      listing: { select: { id: true, title: true, city: true } },
    },
  });
  if (!ag) throw new AppError('Rental agreement not found', 404);

  const payerUser = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { phone: true, email: true },
  });
  const payerPhoneNorm = payerUser?.phone ? normalizeTanzaniaPhone(payerUser.phone) : null;
  const isThisTenant =
    ag.tenant.guestUserId === req.user.id ||
    (payerPhoneNorm && ag.tenant.phone === payerPhoneNorm) ||
    (payerUser?.email && ag.tenant.email === payerUser.email.toLowerCase());

  if (!isThisTenant) {
    throw new AppError('You can only pay rent for your own tenancy agreement', 403);
  }

  // Server computes exact total rent for requested renewal duration (never trusts client price!)
  const monthlyEquivalent =
    ag.durationUnit === 'YEARS'
      ? Number(ag.rentAmount) / (ag.durationValue * 12)
      : ag.durationUnit === 'MONTHS'
      ? Number(ag.rentAmount) / ag.durationValue
      : (Number(ag.rentAmount) / ag.durationValue) * 30;
  const requestedMonths =
    durationUnit === 'YEARS'
      ? durationValue * 12
      : durationUnit === 'MONTHS'
      ? durationValue
      : durationValue / 30;
  const serverAmount = Math.max(1000, Math.round(monthlyEquivalent * requestedMonths));

  const [split, destination] = await Promise.all([
    computeOwnerPaymentSplit({ amount: serverAmount, city: ag.listing.city, target: 'BOOKING' }),
    resolveOwnerPayoutDestination(ag.ownerId),
  ]);

  const now = new Date();
  const pendingPeriodEnd = calculateExpirationDate(
    now.getTime() <= ag.expirationDate.getTime() ? ag.expirationDate : now,
    durationValue,
    durationUnit,
    ag.timezone
  );

  const rp = await prisma.rentPayment.create({
    data: {
      agreementId: ag.id,
      ownerId: ag.ownerId,
      tenantId: ag.tenantId,
      amount: new Prisma.Decimal(serverAmount),
      commissionRate: split.commissionRate,
      commissionAmount: new Prisma.Decimal(split.commissionAmount),
      ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
      payoutDestination: destination as unknown as Prisma.InputJsonValue,
      currency: ag.currency,
      durationValue,
      durationUnit,
      periodStart: now.getTime() <= ag.expirationDate.getTime() ? ag.expirationDate : now,
      periodEnd: pendingPeriodEnd,
      provider,
      status: 'PENDING',
      settlementStatus: 'PENDING_SETTLEMENT',
      notes: `Self-service rent renewal via ${provider}`,
    },
  });

  const externalId = `RENT_${rp.id}`;
  const cleanPhone = normalizeTanzaniaPhone(phone || payerUser?.phone || ag.tenant.phone);
  const cleanEmail = email?.trim() || payerUser?.email || ag.tenant.email || 'guest@nyumbalink.co.tz';

  let gatewayRes;
  if (provider === 'PESAPAL') {
    gatewayRes = await initiateProviderCollection('PESAPAL', {
      amount: serverAmount,
      currency: ag.currency,
      phoneNumber: cleanPhone,
      email: cleanEmail,
      description: `NyumbaLink Rent Renewal — ${ag.listing.title}`,
      externalId,
      callbackUrl: `${config.frontendUrl}/dashboard/guest/rent`,
    });
  } else {
    gatewayRes = await initiateProviderCollection('AZAMPAY', {
      amount: serverAmount,
      currency: ag.currency,
      phoneNumber: cleanPhone,
      externalId,
      method: method ?? (provider === 'MPESA' ? 'Mpesa' : undefined),
    });
  }

  await prisma.rentPayment.update({
    where: { id: rp.id },
    data: { providerRef: gatewayRes.providerRef ?? externalId },
  });

  const isLiveConfigured =
    (provider === 'PESAPAL' && serviceStatus.pesapal) ||
    (provider !== 'PESAPAL' && serviceStatus.azampay);

  res.status(201).json({
    success: gatewayRes.status !== 'FAILED',
    message: gatewayRes.message,
    data: {
      rentPaymentId: rp.id,
      amount: serverAmount,
      currency: ag.currency,
      recipientOwner: destination.ownerName,
      provider,
      providerRef: gatewayRes.providerRef ?? externalId,
      redirectUrl: gatewayRes.redirectUrl,
      sandboxMode: !isLiveConfigured,
    },
  });
};

// ------------------------------------------------------------------
// Private Owner Payment Ledger, Payout Account & Withdrawals
// Strictly scoped to req.user.id — NO owner can see another owner's data!
// ------------------------------------------------------------------
export const ownerLedger = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const data = await getOwnerPaymentLedger(req.user.id);
  res.json({ success: true, data });
};

export const ownerGetPayoutProfile = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const data = await getOwnerPayoutProfile(req.user.id);
  res.json({ success: true, data });
};

export const ownerSavePayoutProfile = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const profile = await upsertOwnerPayoutProfile(req.user.id, req.body);
  res.json({
    success: true,
    message: 'Your private payout destination has been saved and verified.',
    data: { profile },
  });
};

export const ownerRequestPayout = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const payout = await createOwnerPayoutRequest(req.user.id, {
    amount: Number(req.body.amount),
    note: req.body.note,
  });
  res.status(201).json({
    success: true,
    message: `Payout request ${payout.reference} submitted to ${payout.networkOrBank}.`,
    data: { payout },
  });
};

export const ownerPaymentItemDetail = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const payment = await getOwnedPaymentDetail(req.user.id, req.params.paymentId);
  res.json({ success: true, data: { payment } });
};