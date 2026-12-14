import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { prisma } from '../src/config/database';
import {
  computeOwnerPaymentSplit,
  createOwnerPayoutRequest,
  getCustomerTenantLeases,
  getOwnedPaymentDetail,
  getOwnerPaymentLedger,
  resolveOwnerPayoutDestination,
  upsertOwnerPayoutProfile,
} from '../src/services/payments/ownerSettlementService';
import { registerTenantAndAgreement } from '../src/services/rentReminderService';

async function main() {
  const suffix = Date.now().toString(36);
  const hash = await bcrypt.hash('PayTest123!', 10);

  let ownerAId = '';
  let ownerBId = '';
  let guestId = '';
  let listingAId = '';

  try {
    const [ownerA, ownerB, guest] = await Promise.all([
      prisma.user.create({
        data: {
          name: 'Owner Pay Alpha',
          email: `pay_owner_a_${suffix}@test.nyumbalink`,
          phone: `+255751${Math.floor(100000 + Math.random() * 899999)}`,
          passwordHash: hash,
          role: 'OWNER',
        },
      }),
      prisma.user.create({
        data: {
          name: 'Owner Pay Beta',
          email: `pay_owner_b_${suffix}@test.nyumbalink`,
          phone: `+255752${Math.floor(100000 + Math.random() * 899999)}`,
          passwordHash: hash,
          role: 'OWNER',
        },
      }),
      prisma.user.create({
        data: {
          name: 'Guest Payer',
          email: `pay_guest_${suffix}@test.nyumbalink`,
          phone: `+255742${Math.floor(100000 + Math.random() * 899999)}`,
          passwordHash: hash,
          role: 'GUEST',
        },
      }),
    ]);

    ownerAId = ownerA.id;
    ownerBId = ownerB.id;
    guestId = guest.id;

    // 1. Owner A configures private payout account (e.g. M-Pesa 0755111222)
    const profileA = await upsertOwnerPayoutProfile(ownerAId, {
      payoutMethod: 'MOBILE_MONEY',
      networkOrBank: 'MPESA',
      accountName: 'Owner Pay Alpha',
      accountNumber: '0755111222',
    });
    assert.equal(profileA.accountNumber, '+255755111222');

    // Owner B configures separate payout profile (CRDB bank)
    const profileB = await upsertOwnerPayoutProfile(ownerBId, {
      payoutMethod: 'BANK',
      networkOrBank: 'CRDB',
      accountName: 'Owner Pay Beta',
      accountNumber: '0152000999900',
    });
    assert.equal(profileB.networkOrBank, 'CRDB');

    const listingA = await prisma.listing.create({
      data: {
        ownerId: ownerAId,
        title: 'Alpha Beach Lodge',
        description: 'Oceanfront lodge',
        category: 'LODGE',
        price: 200000,
        currency: 'TZS',
        priceUnit: 'night',
        region: 'Zanzibar',
        city: 'Nungwi',
      },
    });
    listingAId = listingA.id;

    // 2. Booking confirmed for Guest on Owner A's listing
    const booking = await prisma.booking.create({
      data: {
        listingId: listingAId,
        guestId,
        checkIn: new Date('2026-06-01'),
        checkOut: new Date('2026-06-03'),
        guests: 2,
        totalPrice: new Prisma.Decimal(400000),
        currency: 'TZS',
        status: 'CONFIRMED',
      },
    });

    const split = await computeOwnerPaymentSplit({
      amount: 400000,
      city: 'Nungwi',
      target: 'BOOKING',
    });
    const dest = await resolveOwnerPayoutDestination(ownerAId);
    assert.equal(dest.recipientOwnerId, ownerAId);
    assert.equal(dest.accountNumber, '+255755111222');

    const payment = await prisma.payment.create({
      data: {
        bookingId: booking.id,
        userId: guestId,
        recipientOwnerId: ownerAId,
        amount: new Prisma.Decimal(400000),
        commissionRate: split.commissionRate,
        commissionAmount: new Prisma.Decimal(split.commissionAmount),
        ownerNetAmount: new Prisma.Decimal(split.ownerNetAmount),
        payoutDestination: dest as unknown as Prisma.InputJsonValue,
        currency: 'TZS',
        provider: 'AZAMPAY',
        status: 'SUCCESS',
        settlementStatus: 'CREDITED',
        providerRef: `SEC_TEST_${suffix}`,
      },
    });

    // 3. Verify Owner A sees their payment and net balance, while Owner B sees NOTHING
    const [ledgerA, ledgerB] = await Promise.all([
      getOwnerPaymentLedger(ownerAId),
      getOwnerPaymentLedger(ownerBId),
    ]);
    assert.equal(ledgerA.bookingPayments.length, 1);
    assert.equal(ledgerA.summary.netEarnedTotal, split.ownerNetAmount);
    assert.equal(ledgerA.summary.availableBalance, split.ownerNetAmount);
    assert.equal(ledgerB.bookingPayments.length, 0, 'Owner B must NEVER see Owner A booking payments');
    assert.equal(ledgerB.summary.netEarnedTotal, 0, 'Owner B balance must stay 0');

    // 4. Verify Owner B receives 403 Forbidden when trying to access Owner A's payment detail
    let denied = false;
    try {
      await getOwnedPaymentDetail(ownerBId, payment.id);
    } catch {
      denied = true;
    }
    assert.equal(denied, true, 'Cross-owner payment inspection blocked');

    // 5. Owner B cannot withdraw from Owner A's funds
    let payoutBlocked = false;
    try {
      await createOwnerPayoutRequest(ownerBId, { amount: 50000 });
    } catch {
      payoutBlocked = true;
    }
    assert.equal(payoutBlocked, true, 'Cross-owner withdrawal blocked');

    // 6. Owner A CAN withdraw from their own available balance -> updates availableBalance cleanly
    const poA = await createOwnerPayoutRequest(ownerAId, {
      amount: Math.min(100000, split.ownerNetAmount),
      note: 'Verified payout test',
    });
    assert.equal(poA.accountNumber, '+255755111222');
    const ledgerAAfter = await getOwnerPaymentLedger(ownerAId);
    assert.equal(
      ledgerAAfter.summary.availableBalance,
      Number((split.ownerNetAmount - Number(poA.amount)).toFixed(2))
    );

    // 7. Tenant rent self-service matches ONLY the linked customer
    await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Villa 2',
      fullName: 'Guest Payer',
      phone: guest.phone!,
      rentAmount: 500000,
      durationValue: 3,
      durationUnit: 'MONTHS',
      startDate: new Date('2026-06-01'),
    });
    const guestLeases = await getCustomerTenantLeases(guestId);
    assert.equal(guestLeases.length, 1);
    assert.equal(guestLeases[0].ownerId, ownerAId);
    const ownerBLeasesAsGuest = await getCustomerTenantLeases(ownerBId);
    assert.equal(ownerBLeasesAsGuest.length, 0);

    console.log('\n🎉 ALL PAYMENT SECURITY & OWNER ISOLATION TESTS PASSED!\n');
  } finally {
    if (listingAId) {
      await prisma.listing.deleteMany({ where: { id: listingAId } });
    }
    const uids = [ownerAId, ownerBId, guestId].filter(Boolean);
    if (uids.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: uids } } });
    }
    await prisma.$disconnect();
  }
}

void main();
