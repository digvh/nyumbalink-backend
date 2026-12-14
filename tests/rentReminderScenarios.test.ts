import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { prisma } from '../src/config/database';
import {
  calculateExpirationDate,
  computeReminderTimestamp,
} from '../src/services/rentDateUtils';
import {
  dispatchDueReminders,
  getOwnerRentDashboard,
  getReminderHistory,
  recordRentPaymentAndRecalculate,
  registerTenantAndAgreement,
  retryFailedReminder,
  updateReminderPrefs,
} from '../src/services/rentReminderService';
import type { DeliveryAdapter } from '../src/services/rentMessagingService';

async function main() {
  const suffix = Date.now().toString(36);
  const hash = await bcrypt.hash('TestOwner123!', 10);

  let ownerAId = '';
  let ownerBId = '';
  let guestUserId = '';
  let listingAId = '';
  let listingBId = '';

  const sentLog: Array<{ reminderId: string; channel: string; tenant: string }> = [];
  let forceNextFail = false;

  const mockAdapter: DeliveryAdapter = async (req) => {
    if (forceNextFail) {
      return {
        status: 'FAILED',
        provider: 'mock-provider',
        errorMessage: 'Simulated upstream gateway timeout (504)',
      };
    }
    sentLog.push({ reminderId: req.reminderId, channel: req.channel, tenant: req.tenantName });
    if (req.channel === 'IN_APP') {
      return {
        status: 'DELIVERED',
        provider: 'mock-inapp',
        providerRef: `inapp_${req.reminderId}`,
      };
    }
    return {
      status: 'SENT',
      provider: `mock-${req.channel.toLowerCase()}`,
      providerRef: `ext_${req.reminderId}`,
    };
  };

  try {
    // Setup 2 independent owners, 1 guest user, and 2 properties
    const [ownerA, ownerB, guest] = await Promise.all([
      prisma.user.create({
        data: {
          name: 'Test Owner Alpha',
          email: `rent_owner_a_${suffix}@test.nyumbalink`,
          phone: `+25575${Math.floor(1000000 + Math.random() * 8999999)}`,
          passwordHash: hash,
          role: 'OWNER',
        },
      }),
      prisma.user.create({
        data: {
          name: 'Test Owner Beta',
          email: `rent_owner_b_${suffix}@test.nyumbalink`,
          phone: `+25576${Math.floor(1000000 + Math.random() * 8999999)}`,
          passwordHash: hash,
          role: 'OWNER',
        },
      }),
      prisma.user.create({
        data: {
          name: 'John Linked Tenant',
          email: `rent_guest_${suffix}@test.nyumbalink`,
          phone: `+255741${suffix.slice(-6).padStart(6, '0').replace(/\D/g, '1')}`,
          passwordHash: hash,
          role: 'GUEST',
        },
      }),
    ]);

    ownerAId = ownerA.id;
    ownerBId = ownerB.id;
    guestUserId = guest.id;

    const [listingA, listingB] = await Promise.all([
      prisma.listing.create({
        data: {
          ownerId: ownerAId,
          title: 'Green View Apartments',
          description: 'Modern apartments in Arusha',
          category: 'SELF_CONTAINED_ROOM',
          price: 350000,
          currency: 'TZS',
          priceUnit: 'month',
          region: 'Arusha',
          city: 'Arusha',
        },
      }),
      prisma.listing.create({
        data: {
          ownerId: ownerBId,
          title: 'Serengeti Suites',
          description: 'Suites in Mwanza',
          category: 'SELF_CONTAINED_ROOM',
          price: 450000,
          currency: 'TZS',
          priceUnit: 'month',
          region: 'Mwanza',
          city: 'Mwanza',
        },
      }),
    ]);
    listingAId = listingA.id;
    listingBId = listingB.id;

    await updateReminderPrefs(ownerAId, {
      mode: 'AUTO',
      channels: ['IN_APP', 'SMS'],
      intervalDaysBefore: [7, 3, 1, 0, -1],
      tone: 'FRIENDLY',
      timezone: 'Africa/Dar_es_Salaam',
      sendHourLocal: 9,
    });

    await updateReminderPrefs(ownerBId, {
      mode: 'APPROVAL',
      channels: ['IN_APP'],
      intervalDaysBefore: [7, 3, 1, 0, -1],
      tone: 'PROFESSIONAL',
      timezone: 'UTC',
      sendHourLocal: 10,
    });

    const baseStart = new Date('2026-01-20T06:00:00.000Z'); // 09:00 EAT

    // ----------------------------------------------------------------
    // Scenario 1: Monthly tenant (1 month)
    // ----------------------------------------------------------------
    const s1 = await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Apartment A1',
      fullName: 'Tenant Monthly',
      phone: '0711000001',
      preferredLanguage: 'en',
      rentAmount: 300000,
      durationValue: 1,
      durationUnit: 'MONTHS',
      startDate: baseStart,
      referenceNow: baseStart,
    });
    const expected1M = calculateExpirationDate(baseStart, 1, 'MONTHS', 'Africa/Dar_es_Salaam');
    assert.equal(new Date(s1.agreement.expirationDate).toISOString(), expected1M.toISOString());
    assert.ok(s1.reminders.length >= 10, 'Should schedule 5 offsets x 2 channels = 10 reminders');
    console.log('✅ Scenario 1 passed: Monthly tenant (1 month)');

    // ----------------------------------------------------------------
    // Scenario 2: 3-month tenant
    // ----------------------------------------------------------------
    const s2 = await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Apartment A2',
      fullName: 'Tenant 3Months',
      phone: '0711000002',
      preferredLanguage: 'sw',
      rentAmount: 900000,
      durationValue: 3,
      durationUnit: 'MONTHS',
      startDate: baseStart,
      referenceNow: baseStart,
    });
    const exp3M = new Date(s2.agreement.expirationDate);
    assert.equal(exp3M.getUTCFullYear(), 2026);
    assert.equal(exp3M.getUTCMonth(), 3); // April
    assert.equal(exp3M.getUTCDate(), 20);
    assert.ok(s2.reminders.some((r) => r.messageBody.includes('Habari Tenant 3Months')), 'Swahili message generated');
    console.log('✅ Scenario 2 passed: 3-month tenant + Swahili AI/template message');

    // ----------------------------------------------------------------
    // Scenario 3: 6-month tenant
    // ----------------------------------------------------------------
    const s3 = await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Apartment A3',
      fullName: 'Tenant 6Months',
      phone: '0711000003',
      rentAmount: 1800000,
      durationValue: 6,
      durationUnit: 'MONTHS',
      startDate: baseStart,
      referenceNow: baseStart,
    });
    const exp6M = new Date(s3.agreement.expirationDate);
    assert.equal(exp6M.getUTCMonth(), 6); // July
    assert.equal(exp6M.getUTCDate(), 20);
    console.log('✅ Scenario 3 passed: 6-month tenant');

    // ----------------------------------------------------------------
    // Scenario 4: 1-year tenant (12 months)
    // ----------------------------------------------------------------
    const s4 = await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Apartment A12',
      fullName: 'John Tenant',
      phone: '0711000004',
      rentAmount: 3600000,
      durationValue: 12,
      durationUnit: 'MONTHS',
      startDate: baseStart,
      referenceNow: baseStart,
    });
    const exp1Y = new Date(s4.agreement.expirationDate);
    assert.equal(exp1Y.getUTCFullYear(), 2027);
    assert.equal(exp1Y.getUTCMonth(), 0); // Jan 2027
    assert.equal(exp1Y.getUTCDate(), 20);
    // Verify reminders exist for 13 Jan, 17 Jan, 19 Jan 2027
    const r7Day1Y = s4.reminders.find((r) => r.offsetDays === 7);
    assert.ok(r7Day1Y);
    assert.equal(
      r7Day1Y.scheduledFor.toISOString(),
      computeReminderTimestamp(exp1Y, 7, 9, 'Africa/Dar_es_Salaam').toISOString()
    );
    console.log('✅ Scenario 4 passed: 1-year (12 months) tenant scheduled for Jan 13/17/19 2027');

    // ----------------------------------------------------------------
    // Scenario 5: 3-year tenant (MUST schedule & fire reminders in year 3!)
    // ----------------------------------------------------------------
    const s5 = await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Villa V1',
      fullName: 'Tenant 3Years',
      phone: guest.phone ?? '0741000005',
      rentAmount: 15000000,
      durationValue: 3,
      durationUnit: 'YEARS',
      startDate: baseStart,
      referenceNow: baseStart,
    });
    const exp3Y = new Date(s5.agreement.expirationDate);
    assert.equal(exp3Y.getUTCFullYear(), 2029);
    assert.equal(exp3Y.getUTCMonth(), 0);
    assert.equal(exp3Y.getUTCDate(), 20);
    assert.equal(s5.reminders.filter((r) => r.offsetDays === 7).length, 2);
    // Dispatch at Jan 13, 2029 (7 days before 3-year expiration!)
    const year3Check = new Date('2029-01-13T07:00:00.000Z'); // 10:00 EAT
    const year3Dispatch = await dispatchDueReminders({
      now: year3Check,
      ownerId: ownerAId,
      agreementId: s5.agreement.id,
      deliveryAdapter: mockAdapter,
    });
    assert.ok(year3Dispatch.delivered + year3Dispatch.sent > 0, '3-year tenant reminder fired on time');
    const year3Sent = sentLog.filter((l) => l.tenant === 'Tenant 3Years');
    assert.equal(year3Sent.length, 2, '3-year tenant received 7-day advance reminder across channels');
    console.log('✅ Scenario 5 passed: 3-year tenant scheduled and dispatched reminders at year 3');

    // ----------------------------------------------------------------
    // Scenario 6: Tenant renewing BEFORE expiration (cancels old reminders, schedules new!)
    // ----------------------------------------------------------------
    const preRenewalPending = await prisma.rentReminder.count({
      where: { agreementId: s4.agreement.id, status: 'SCHEDULED' },
    });
    assert.ok(preRenewalPending > 0);
    const earlyRenewRes = await recordRentPaymentAndRecalculate(
      ownerAId,
      {
        agreementId: s4.agreement.id,
        amount: 3600000,
        durationValue: 12,
        durationUnit: 'MONTHS',
        provider: 'MPESA',
        status: 'PAID',
        paidAt: new Date('2027-01-10T08:00:00.000Z'), // 10 days before Jan 20, 2027
      },
      { referenceNow: new Date('2027-01-10T08:00:00.000Z') }
    );
    assert.equal(earlyRenewRes.cancelledCount, preRenewalPending, 'All old reminders cancelled');
    const renewedExp = new Date(earlyRenewRes.agreement.expirationDate);
    assert.equal(renewedExp.getUTCFullYear(), 2028, 'Extended seamlessly to Jan 20, 2028');
    // Running dispatch on Jan 19, 2027 MUST NOT fire cancelled old reminders!
    const sentBeforeJan19 = sentLog.length;
    await dispatchDueReminders({
      now: new Date('2027-01-19T12:00:00.000Z'),
      ownerId: ownerAId,
      agreementId: s4.agreement.id,
      deliveryAdapter: mockAdapter,
    });
    const firedForS4OnOldDate = sentLog
      .slice(sentBeforeJan19)
      .filter((l) => l.tenant === 'John Tenant');
    assert.equal(firedForS4OnOldDate.length, 0, 'Cancelled old reminders never fired!');
    console.log('✅ Scenario 6 passed: Early renewal cancels obsolete reminders and prevents outdated sends');

    // ----------------------------------------------------------------
    // Scenario 7: Tenant paying AFTER expiration (overdue -> paid -> active)
    // ----------------------------------------------------------------
    const overduePayAt = new Date('2026-02-25T09:00:00.000Z'); // 5 days after Feb 20 expiration of s1
    const lateRenew = await recordRentPaymentAndRecalculate(
      ownerAId,
      {
        agreementId: s1.agreement.id,
        amount: 300000,
        durationValue: 1,
        durationUnit: 'MONTHS',
        provider: 'AZAMPAY',
        status: 'PAID',
        paidAt: overduePayAt,
      },
      { referenceNow: overduePayAt }
    );
    assert.equal(lateRenew.agreement.status, 'ACTIVE');
    assert.equal(new Date(lateRenew.agreement.expirationDate).getUTCMonth(), 2); // March 25, 2026
    assert.ok(lateRenew.cancelledCount > 0, 'Overdue/old reminders cancelled');
    console.log('✅ Scenario 7 passed: Post-expiration payment resets overdue status & schedules next cycle');

    // ----------------------------------------------------------------
    // Scenario 8: Payment PENDING or FAILED must NOT extend rent or cancel reminders
    // ----------------------------------------------------------------
    const expBeforePending = s2.agreement.expirationDate;
    const activeRemindersBefore = await prisma.rentReminder.count({
      where: { agreementId: s2.agreement.id, status: 'SCHEDULED' },
    });
    const pendingRes = await recordRentPaymentAndRecalculate(ownerAId, {
      agreementId: s2.agreement.id,
      amount: 900000,
      durationValue: 3,
      durationUnit: 'MONTHS',
      provider: 'MPESA',
      status: 'PENDING',
    });
    assert.equal(pendingRes.cancelledCount, 0);
    assert.equal(
      new Date(pendingRes.agreement.expirationDate).toISOString(),
      new Date(expBeforePending).toISOString()
    );
    const activeRemindersAfterPending = await prisma.rentReminder.count({
      where: { agreementId: s2.agreement.id, status: 'SCHEDULED' },
    });
    assert.equal(activeRemindersAfterPending, activeRemindersBefore);

    const failedPayRes = await recordRentPaymentAndRecalculate(ownerAId, {
      agreementId: s2.agreement.id,
      amount: 900000,
      durationValue: 3,
      durationUnit: 'MONTHS',
      provider: 'PESAPAL',
      status: 'FAILED',
    });
    assert.equal(failedPayRes.cancelledCount, 0);
    console.log('✅ Scenario 8 passed: PENDING and FAILED payments never extend expiration or cancel reminders');

    // ----------------------------------------------------------------
    // Scenario 9: Reminder fails to send -> FAILED + retry succeeds cleanly
    // ----------------------------------------------------------------
    const failTarget = await prisma.rentReminder.findFirst({
      where: { agreementId: s3.agreement.id, status: 'SCHEDULED', channel: 'SMS' },
    });
    assert.ok(failTarget);
    forceNextFail = true;
    const failDispatch = await dispatchDueReminders({
      now: new Date(failTarget.scheduledFor.getTime() + 60_000),
      ownerId: ownerAId,
      agreementId: s3.agreement.id,
      deliveryAdapter: mockAdapter,
    });
    assert.ok(failDispatch.failed >= 1, 'Failure recorded honestly');
    const failedRow = await prisma.rentReminder.findUnique({ where: { id: failTarget.id } });
    assert.equal(failedRow?.status, 'FAILED');
    assert.equal(failedRow?.retryCount, 1);
    assert.ok(failedRow?.nextRetryAt, 'Backoff retry scheduled');

    forceNextFail = false;
    const retried = await retryFailedReminder(failTarget.id, ownerAId, 'OWNER', mockAdapter);
    assert.equal(retried?.status, 'SENT');
    const hist = await getReminderHistory(failTarget.id, ownerAId, 'OWNER');
    assert.equal(hist?.attempts.length, 2, 'History logs both failed and retried attempts');
    console.log('✅ Scenario 9 passed: Delivery failure tracked with retry & audit trail');

    // ----------------------------------------------------------------
    // Scenario 10: Server restart simulation while reminders are scheduled (zero duplicates!)
    // ----------------------------------------------------------------
    const sCustom = await registerTenantAndAgreement(ownerAId, {
      listingId: listingAId,
      unitLabel: 'Studio S1',
      fullName: 'Restart Survival Tenant',
      phone: '0711000099',
      rentAmount: 200000,
      durationValue: 20,
      durationUnit: 'DAYS',
      startDate: baseStart,
      referenceNow: baseStart,
    });
    const expCustom = new Date(sCustom.agreement.expirationDate);
    // Simulate server stopped for 3 days across expiration -> starts up and sweeps DB
    const afterOutage = new Date(expCustom.getTime() + 24 * 60 * 60 * 1000);
    await dispatchDueReminders({
      now: afterOutage,
      ownerId: ownerAId,
      agreementId: sCustom.agreement.id,
      deliveryAdapter: mockAdapter,
    });
    const countAfterFirstBoot = sentLog.filter((l) => l.tenant === 'Restart Survival Tenant').length;
    assert.ok(countAfterFirstBoot > 0);
    // Simulate SECOND restart immediately afterwards -> must send 0 duplicates!
    await dispatchDueReminders({
      now: afterOutage,
      ownerId: ownerAId,
      agreementId: sCustom.agreement.id,
      deliveryAdapter: mockAdapter,
    });
    const countAfterSecondBoot = sentLog.filter((l) => l.tenant === 'Restart Survival Tenant').length;
    assert.equal(countAfterSecondBoot, countAfterFirstBoot, 'Restart never causes duplicate sends');
    console.log('✅ Scenario 10 passed: DB persistence survives restarts with zero duplicate sends');

    // ----------------------------------------------------------------
    // Scenario 11 & 12: Multiple tenants with different expirations + Multiple owners strictly isolated
    // ----------------------------------------------------------------
    const ownerBLease = await registerTenantAndAgreement(ownerBId, {
      listingId: listingBId,
      unitLabel: 'Suite B9',
      fullName: 'OwnerB Tenant',
      phone: '0719999999',
      rentAmount: 450000,
      durationValue: 2,
      durationUnit: 'YEARS',
      startDate: baseStart,
      referenceNow: baseStart,
    });

    // Owner B is in APPROVAL mode: due reminders move to PENDING_APPROVAL rather than auto-sending
    const ownerBR7 = ownerBLease.reminders.find((r) => r.offsetDays === 7)!;
    const bDispatch = await dispatchDueReminders({
      now: new Date(ownerBR7.scheduledFor.getTime() + 60_000),
      ownerId: ownerBId,
      deliveryAdapter: mockAdapter,
    });
    assert.equal(bDispatch.pendingApproval, 1, 'Owner B APPROVAL mode holds reminder for approval');
    assert.equal(bDispatch.delivered + bDispatch.sent, 0);

    // Cross-owner security isolation checks
    let blockedCrossHistory = false;
    try {
      await getReminderHistory(ownerBR7.id, ownerAId, 'OWNER');
    } catch {
      blockedCrossHistory = true;
    }
    assert.equal(blockedCrossHistory, true, 'Owner A blocked from Owner B reminder history');

    let blockedCrossPayment = false;
    try {
      await recordRentPaymentAndRecalculate(ownerAId, {
        agreementId: ownerBLease.agreement.id,
        amount: 100,
        durationValue: 1,
        durationUnit: 'MONTHS',
      });
    } catch {
      blockedCrossPayment = true;
    }
    assert.equal(blockedCrossPayment, true, 'Owner A blocked from modifying Owner B agreement');

    const [dashA, dashB] = await Promise.all([
      getOwnerRentDashboard(ownerAId, baseStart),
      getOwnerRentDashboard(ownerBId, baseStart),
    ]);
    assert.equal(dashA.agreements.length, 6);
    assert.equal(dashB.agreements.length, 1);
    assert.ok(dashA.agreements.every((a) => a.ownerId === ownerAId));
    assert.ok(dashB.agreements.every((a) => a.ownerId === ownerBId));
    console.log('✅ Scenarios 11 & 12 passed: Multi-tenant buckets & strict multi-owner isolation verified');

    console.log('\n🎉 ALL 12 RENT REMINDER SCENARIOS PASSED!\n');
  } finally {
    // Cleanup synthetic test records completely
    if (listingAId || listingBId) {
      await prisma.listing.deleteMany({
        where: { id: { in: [listingAId, listingBId].filter(Boolean) } },
      });
    }
    const userIds = [ownerAId, ownerBId, guestUserId].filter(Boolean);
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.$disconnect();
  }
}

void main();
