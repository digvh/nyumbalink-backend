import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import { normalizeTanzaniaPhone } from '../../utils/helpers';
import { resolveCommissionRate } from '../ridePricingService';
import { calendarDaysRemaining } from '../rentDateUtils';

export interface PayoutDestinationSnapshot {
  recipientOwnerId: string;
  ownerName: string;
  payoutMethod: string;
  networkOrBank: string;
  accountName: string;
  accountNumber: string;
  isVerified: boolean;
}

export const resolveOwnerPayoutDestination = async (
  ownerId: string
): Promise<PayoutDestinationSnapshot> => {
  const [owner, profile] = await Promise.all([
    prisma.user.findUnique({
      where: { id: ownerId },
      select: { id: true, name: true, phone: true, phoneVerified: true, idVerificationStatus: true },
    }),
    prisma.ownerPayoutProfile.findUnique({ where: { ownerId } }),
  ]);

  if (!owner) {
    throw new AppError('Recipient property owner account not found', 404);
  }

  if (profile) {
    return {
      recipientOwnerId: owner.id,
      ownerName: owner.name ?? 'Property Owner',
      payoutMethod: profile.payoutMethod,
      networkOrBank: profile.networkOrBank,
      accountName: profile.accountName,
      accountNumber: profile.accountNumber,
      isVerified: profile.isVerified,
    };
  }

  return {
    recipientOwnerId: owner.id,
    ownerName: owner.name ?? 'Property Owner',
    payoutMethod: 'MOBILE_MONEY',
    networkOrBank: 'MPESA',
    accountName: owner.name ?? 'Property Owner',
    accountNumber: owner.phone ?? 'Owner account (no payout number saved yet)',
    isVerified: Boolean(owner.phoneVerified || owner.idVerificationStatus === 'VERIFIED'),
  };
};

export const computeOwnerPaymentSplit = async (params: {
  amount: number;
  city?: string;
  target?: 'BOOKING' | 'RIDE';
}) => {
  const commissionRate = await resolveCommissionRate({
    target: params.target ?? 'BOOKING',
    city: params.city,
  });

  const commissionAmount = Number(((params.amount * commissionRate) / 100).toFixed(2));
  const ownerNetAmount = Number(Math.max(0, params.amount - commissionAmount).toFixed(2));

  return {
    commissionRate,
    commissionAmount,
    ownerNetAmount,
  };
};

export const getOwnerPayoutProfile = async (ownerId: string) => {
  const [profile, owner] = await Promise.all([
    prisma.ownerPayoutProfile.findUnique({ where: { ownerId } }),
    prisma.user.findUnique({
      where: { id: ownerId },
      select: { id: true, name: true, phone: true, email: true, idVerificationStatus: true },
    }),
  ]);
  return { profile, owner };
};

export const upsertOwnerPayoutProfile = async (
  ownerId: string,
  input: {
    payoutMethod: 'MOBILE_MONEY' | 'BANK';
    networkOrBank: string;
    accountName: string;
    accountNumber: string;
  }
) => {
  const method = input.payoutMethod === 'BANK' ? 'BANK' : 'MOBILE_MONEY';
  const network = input.networkOrBank.trim().toUpperCase().slice(0, 40);
  const accountName = input.accountName.trim();
  const cleanNumber =
    method === 'MOBILE_MONEY'
      ? normalizeTanzaniaPhone(input.accountNumber.trim())
      : input.accountNumber.trim();

  if (accountName.length < 2) {
    throw new AppError('Account holder name must be at least 2 characters', 400);
  }
  if (method === 'MOBILE_MONEY' && !/^\+255[67]\d{8}$/.test(cleanNumber)) {
    throw new AppError('Enter a valid Tanzanian mobile money number (e.g. 0712345678)', 400);
  }
  if (method === 'BANK' && cleanNumber.length < 6) {
    throw new AppError('Enter a valid bank account number', 400);
  }

  const profile = await prisma.ownerPayoutProfile.upsert({
    where: { ownerId },
    update: {
      payoutMethod: method,
      networkOrBank: network,
      accountName,
      accountNumber: cleanNumber,
      isVerified: true,
    },
    create: {
      ownerId,
      payoutMethod: method,
      networkOrBank: network,
      accountName,
      accountNumber: cleanNumber,
      isVerified: true,
    },
  });

  await prisma.auditLog
    .create({
      data: {
        actorId: ownerId,
        action: 'OWNER_PAYOUT_PROFILE_UPDATED',
        entity: 'OwnerPayoutProfile',
        entityId: profile.id,
        newValue: {
          payoutMethod: profile.payoutMethod,
          networkOrBank: profile.networkOrBank,
          accountNumberMasked:
            cleanNumber.length > 4 ? `****${cleanNumber.slice(-4)}` : '****',
        },
      },
    })
    .catch(() => undefined);

  return profile;
};

export const getOwnerPaymentLedger = async (ownerId: string) => {
  const [payoutProfileInfo, bookingPayments, rentPayments, payouts] = await Promise.all([
    getOwnerPayoutProfile(ownerId),
    prisma.payment.findMany({
      where: {
        OR: [
          { recipientOwnerId: ownerId },
          { booking: { listing: { ownerId } } },
        ],
      },
      include: {
        user: { select: { id: true, name: true, phone: true } },
        booking: {
          select: {
            id: true,
            checkIn: true,
            checkOut: true,
            unitLabel: true,
            status: true,
            listing: { select: { id: true, title: true, ownerId: true, city: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.rentPayment.findMany({
      where: { ownerId },
      include: {
        tenant: { select: { id: true, fullName: true, phone: true } },
        agreement: {
          select: {
            id: true,
            unitLabel: true,
            expirationDate: true,
            listing: { select: { id: true, title: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.ownerPayout.findMany({
      where: { ownerId },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  // Extra defense-in-depth filter so an owner NEVER receives another owner's row
  const ownedBookingPayments = bookingPayments.filter(
    (p) => (p.recipientOwnerId ?? p.booking.listing.ownerId) === ownerId
  );

  const succeededBookingNet = ownedBookingPayments
    .filter((p) => p.status === 'SUCCESS')
    .reduce((sum, p) => {
      const net = Number(p.ownerNetAmount);
      return sum + (net > 0 ? net : Number(p.amount) * (1 - (p.commissionRate ?? 10) / 100));
    }, 0);

  const succeededBookingGross = ownedBookingPayments
    .filter((p) => p.status === 'SUCCESS')
    .reduce((sum, p) => sum + Number(p.amount), 0);

  const bookingCommissionTotal = ownedBookingPayments
    .filter((p) => p.status === 'SUCCESS')
    .reduce((sum, p) => sum + Number(p.commissionAmount), 0);

  const paidRentTotal = rentPayments
    .filter((rp) => rp.status === 'PAID' && !rp.bookingId) // avoid double-counting linked booking payments
    .reduce((sum, rp) => {
      const net = Number(rp.ownerNetAmount);
      return sum + (net > 0 ? net : Number(rp.amount));
    }, 0);

  const pendingCollections =
    ownedBookingPayments
      .filter((p) => p.status === 'PENDING')
      .reduce((sum, p) => sum + Number(p.amount), 0) +
    rentPayments
      .filter((rp) => rp.status === 'PENDING')
      .reduce((sum, rp) => sum + Number(rp.amount), 0);

  const committedPayouts = payouts
    .filter((po) => po.status !== 'REJECTED')
    .reduce((sum, po) => sum + Number(po.amount), 0);

  const completedPayouts = payouts
    .filter((po) => po.status === 'PAID')
    .reduce((sum, po) => sum + Number(po.amount), 0);

  const totalNetEarned = Number((succeededBookingNet + paidRentTotal).toFixed(2));
  const availableBalance = Number(Math.max(0, totalNetEarned - committedPayouts).toFixed(2));

  return {
    payoutProfile: payoutProfileInfo.profile,
    owner: payoutProfileInfo.owner,
    summary: {
      grossBookingPayments: Number(succeededBookingGross.toFixed(2)),
      platformCommissionTotal: Number(bookingCommissionTotal.toFixed(2)),
      netEarnedTotal: totalNetEarned,
      pendingCollections: Number(pendingCollections.toFixed(2)),
      totalPaidOut: Number(completedPayouts.toFixed(2)),
      availableBalance,
      totalTransactions: ownedBookingPayments.length + rentPayments.length,
    },
    bookingPayments: ownedBookingPayments.map((p) => ({
      ...p,
      amount: Number(p.amount),
      commissionAmount: Number(p.commissionAmount),
      ownerNetAmount: Number(p.ownerNetAmount),
    })),
    rentPayments: rentPayments.map((rp) => ({
      ...rp,
      amount: Number(rp.amount),
      commissionAmount: Number(rp.commissionAmount),
      ownerNetAmount: Number(rp.ownerNetAmount),
    })),
    payouts: payouts.map((po) => ({
      ...po,
      amount: Number(po.amount),
    })),
  };
};

export const getOwnedPaymentDetail = async (ownerId: string, paymentId: string) => {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      booking: {
        include: {
          listing: { select: { id: true, title: true, ownerId: true } },
          guest: { select: { id: true, name: true, phone: true } },
        },
      },
    },
  });

  if (!payment) throw new AppError('Payment not found', 404);
  const actualOwnerId = payment.recipientOwnerId ?? payment.booking.listing.ownerId;
  if (actualOwnerId !== ownerId) {
    throw new AppError('Forbidden: you cannot access another owner payment record', 403);
  }

  return {
    ...payment,
    amount: Number(payment.amount),
    commissionAmount: Number(payment.commissionAmount),
    ownerNetAmount: Number(payment.ownerNetAmount),
  };
};

export const createOwnerPayoutRequest = async (
  ownerId: string,
  input: { amount: number; note?: string }
) => {
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new AppError('Withdrawal amount must be greater than 0', 400);
  }

  const profile = await prisma.ownerPayoutProfile.findUnique({ where: { ownerId } });
  if (!profile) {
    throw new AppError(
      'Please save your payout mobile money or bank account first before withdrawing.',
      400
    );
  }

  const ledger = await getOwnerPaymentLedger(ownerId);
  if (input.amount > ledger.summary.availableBalance) {
    throw new AppError(
      `Insufficient available balance (${ledger.summary.availableBalance.toLocaleString()} TZS available)`,
      400
    );
  }

  const payout = await prisma.ownerPayout.create({
    data: {
      ownerId,
      amount: new Prisma.Decimal(input.amount),
      currency: 'TZS',
      payoutMethod: profile.payoutMethod,
      networkOrBank: profile.networkOrBank,
      accountName: profile.accountName,
      accountNumber: profile.accountNumber,
      status: 'PENDING',
      reference: `OPO-${Date.now().toString().slice(-8)}`,
      note: input.note?.trim() || null,
    },
  });

  await prisma.auditLog
    .create({
      data: {
        actorId: ownerId,
        action: 'OWNER_PAYOUT_REQUESTED',
        entity: 'OwnerPayout',
        entityId: payout.id,
        newValue: {
          amount: Number(payout.amount),
          networkOrBank: payout.networkOrBank,
          reference: payout.reference,
        },
      },
    })
    .catch(() => undefined);

  return {
    ...payout,
    amount: Number(payout.amount),
  };
};

export const getCustomerTenantLeases = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, phone: true, email: true },
  });
  if (!user) throw new AppError('User not found', 404);

  const normalizedPhone = user.phone ? normalizeTanzaniaPhone(user.phone) : null;

  const agreements = await prisma.rentalAgreement.findMany({
    where: {
      status: { in: ['ACTIVE', 'EXPIRING_SOON', 'OVERDUE'] },
      tenant: {
        OR: [
          { guestUserId: userId },
          ...(normalizedPhone ? [{ phone: normalizedPhone }] : []),
          ...(user.email ? [{ email: user.email.toLowerCase() }] : []),
        ],
      },
    },
    include: {
      tenant: { select: { id: true, fullName: true, phone: true, email: true } },
      listing: { select: { id: true, title: true, city: true, region: true } },
      owner: { select: { id: true, name: true, phone: true } },
      payments: { orderBy: { createdAt: 'desc' }, take: 5 },
    },
    orderBy: { expirationDate: 'asc' },
  });

  const now = new Date();
  return agreements.map((ag) => ({
    ...ag,
    rentAmount: Number(ag.rentAmount),
    outstandingBalance: Number(ag.outstandingBalance),
    daysRemaining: calendarDaysRemaining(ag.expirationDate, now, ag.timezone),
    payments: ag.payments.map((p) => ({
      ...p,
      amount: Number(p.amount),
      commissionAmount: Number(p.commissionAmount),
      ownerNetAmount: Number(p.ownerNetAmount),
    })),
  }));
};
