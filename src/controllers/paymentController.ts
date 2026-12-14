import { Request, Response } from 'express';
import { PaymentProvider } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { serviceStatus, isDevelopment } from '../config';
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
import { ensurePlatformDefaults } from '../config/seedPlatformDefaults';
import { logger } from '../utils/logger';
import { handleBookingPaidForRentReminder } from '../services/rentReminderService';
import type { InitiatePaymentInput } from '../validators/paymentValidators';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

const serializePayment = (p: { amount: unknown; [k: string]: unknown }) => ({
  ...p,
  amount: Number(p.amount),
});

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
    include: { listing: { select: { title: true } } },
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

  let payment = await prisma.payment.findUnique({ where: { bookingId } });
  if (payment && payment.status === 'SUCCESS') {
    throw new AppError('Payment already completed', 400);
  }

  if (!payment) {
    payment = await prisma.payment.create({
      data: {
        bookingId,
        userId: req.user.id,
        amount: booking.totalPrice,
        currency: booking.currency,
        provider,
        status: 'PENDING',
        phoneNumber: phone,
      },
    });
  } else {
    payment = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        provider,
        status: 'PENDING',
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

    const success = parsed.resultCode === '0';

    await prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: success ? 'SUCCESS' : 'FAILED',
          receiptUrl: success ? parsed.mpesaReceiptNumber ?? null : null,
          metadata: {
            ...(typeof payment.metadata === 'object' && payment.metadata !== null
              ? (payment.metadata as Record<string, unknown>)
              : {}),
            resultCode: parsed.resultCode,
            resultDesc: parsed.resultDesc,
            mpesaReceiptNumber: parsed.mpesaReceiptNumber,
            transactionDate: parsed.transactionDate,
            callbackPhone: parsed.phoneNumber,
          },
        },
      });

      if (success) {
        await tx.booking.update({
          where: { id: payment.bookingId },
          data: { status: 'PAID' },
        });

        // Notify the guest + owner
        const booking = await tx.booking.findUnique({
          where: { id: payment.bookingId },
          include: { listing: { select: { ownerId: true, title: true } } },
        });

        if (booking) {
          await tx.notification.createMany({
            data: [
              {
                userId: booking.guestId,
                type: 'PAYMENT',
                title: 'Payment received',
                message: `Your payment of ${Number(payment.amount).toLocaleString()} ${payment.currency} was successful. Receipt: ${parsed.mpesaReceiptNumber ?? 'n/a'}`,
                link: `/bookings/${booking.id}`,
              },
              {
                userId: booking.listing.ownerId,
                type: 'PAYMENT',
                title: 'Guest paid',
                message: `A guest paid for "${booking.listing.title}". Booking is now PAID.`,
                link: `/bookings/${booking.id}`,
              },
            ],
          });
        }
      }
    });

    logger.info(
      `M-Pesa callback processed for booking ${payment.bookingId} — resultCode=${parsed.resultCode}`
    );

    if (success) {
      void handleBookingPaidForRentReminder(payment.bookingId).catch((err) =>
        logger.error('Rent reminder payment sync error (M-Pesa):', err)
      );
    }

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
  const isAdmin = req.user.role === 'ADMIN';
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
    const booking = await prisma.booking.findUnique({ where: { id: targetId } });
    if (!booking) throw new AppError('Booking not found', 404);
    if (booking.guestId !== req.user.id) throw new AppError('Forbidden', 403);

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
        provider: 'AZAMPAY',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
        providerRef: result.providerRef ?? externalId,
        phoneNumber: normalizedPhone,
      },
      create: {
        bookingId: booking.id,
        userId: req.user.id,
        amount: booking.totalPrice,
        currency: booking.currency,
        provider: 'AZAMPAY',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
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
    if (existing && existing.status !== 'SUCCESS') {
      await prisma.$transaction(async (tx) => {
        await tx.payment.update({
          where: { id: existing.id },
          data: {
            status: isSuccess ? 'SUCCESS' : 'FAILED',
            providerRef: payload.transactionId ?? existing.providerRef,
            metadata: payload as any,
          },
        });
        if (isSuccess) {
          await tx.booking.update({
            where: { id: bookingId },
            data: { status: 'PAID' },
          });
        }
      });
      if (isSuccess) {
        void handleBookingPaidForRentReminder(bookingId).catch((err) =>
          logger.error('Rent reminder payment sync error (AzamPay):', err)
        );
      }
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
      include: { listing: { select: { title: true } } },
    });
    if (!booking) throw new AppError('Booking not found', 404);
    if (booking.guestId !== req.user.id) throw new AppError('Forbidden', 403);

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
        provider: 'PESAPAL',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
        providerRef: result.providerRef ?? externalId,
        phoneNumber: payerPhone || null,
      },
      create: {
        bookingId: booking.id,
        userId: req.user.id,
        amount: booking.totalPrice,
        currency: booking.currency,
        provider: 'PESAPAL',
        status: result.status === 'FAILED' ? 'FAILED' : 'PENDING',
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

  if (merchantRef.startsWith('BOOKING_')) {
    const bookingId = merchantRef.replace('BOOKING_', '');
    const existing = await prisma.payment.findUnique({ where: { bookingId } });
    if (existing && existing.status !== 'SUCCESS' && trackingId) {
      await prisma.$transaction(async (tx) => {
        await tx.payment.update({
          where: { id: existing.id },
          data: { status: 'SUCCESS', providerRef: trackingId },
        });
        await tx.booking.update({
          where: { id: bookingId },
          data: { status: 'PAID' },
        });
      });
      void handleBookingPaidForRentReminder(bookingId).catch((err) =>
        logger.error('Rent reminder payment sync error (Pesapal):', err)
      );
    }
  } else if (merchantRef.startsWith('RIDE_') && trackingId) {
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