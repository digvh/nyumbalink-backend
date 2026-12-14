import crypto from 'crypto';
import { Request, Response } from 'express';
import { config } from '../config';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import {
  approveAndSendReminder,
  dispatchDueReminders,
  editReminderMessage,
  getOrCreateReminderPrefs,
  getOwnerRentDashboard,
  getReminderHistory,
  handleDeliveryConfirmationWebhook,
  recordRentPaymentAndRecalculate,
  regenerateReminderWithAi,
  registerTenantAndAgreement,
  rescheduleReminder,
  retryFailedReminder,
  sendManualReminder,
  updateReminderPrefs,
} from '../services/rentReminderService';

const audit = async (actorId: string, action: string, entity: string, entityId: string, details?: unknown) => {
  await prisma.auditLog
    .create({
      data: {
        actorId,
        action,
        entity,
        entityId,
        newValue: details as object | undefined,
      },
    })
    .catch(() => undefined);
};

export const getDashboard = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const data = await getOwnerRentDashboard(req.user.id);
  res.json({ success: true, data });
};

export const getPreferences = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const preferences = await getOrCreateReminderPrefs(req.user.id);
  res.json({ success: true, data: { preferences } });
};

export const savePreferences = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const preferences = await updateReminderPrefs(req.user.id, req.body);
  await audit(req.user.id, 'RENT_REMINDER_PREFS_UPDATED', 'RentReminderPreference', preferences.id, req.body);
  res.json({ success: true, message: 'Reminder preferences saved', data: { preferences } });
};

export const createTenantLease = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const b = req.body;
  const startDate = new Date(b.startDate);
  if (Number.isNaN(startDate.getTime())) {
    throw new AppError('Invalid startDate format', 400);
  }

  const result = await registerTenantAndAgreement(req.user.id, {
    listingId: b.listingId,
    unitId: b.unitId,
    unitLabel: b.unitLabel,
    fullName: b.fullName,
    phone: b.phone,
    email: b.email || undefined,
    preferredLanguage: b.preferredLanguage,
    preferredChannels: b.preferredChannels,
    rentAmount: Number(b.rentAmount),
    currency: b.currency,
    durationValue: Number(b.durationValue),
    durationUnit: b.durationUnit,
    startDate,
    timezone: b.timezone,
    initialPaymentStatus: b.initialPaymentStatus,
    paymentProvider: b.paymentProvider,
    notes: b.notes,
  });

  await audit(req.user.id, 'TENANT_AGREEMENT_CREATED', 'RentalAgreement', result.agreement.id, {
    tenantId: result.tenant.id,
    expirationDate: result.agreement.expirationDate,
    remindersScheduled: result.reminders.length,
  });

  res.status(201).json({
    success: true,
    message: `Tenant registered and ${result.reminders.length} rent reminder(s) scheduled.`,
    data: result,
  });
};

export const createRentPayment = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const b = req.body;
  const paidAt = b.paidAt ? new Date(b.paidAt) : undefined;
  if (paidAt && Number.isNaN(paidAt.getTime())) {
    throw new AppError('Invalid paidAt date', 400);
  }

  const result = await recordRentPaymentAndRecalculate(req.user.id, {
    agreementId: b.agreementId,
    amount: Number(b.amount),
    durationValue: Number(b.durationValue),
    durationUnit: b.durationUnit,
    provider: b.provider,
    status: b.status,
    providerRef: b.providerRef,
    paidAt,
    notes: b.notes,
  });

  await audit(req.user.id, 'RENT_PAYMENT_RECORDED', 'RentPayment', result.payment.id, {
    agreementId: result.agreement.id,
    status: result.payment.status,
    cancelledOldReminders: result.cancelledCount,
    scheduledNewReminders: result.newReminders.length,
  });

  res.status(201).json({
    success: true,
    message:
      result.payment.status === 'PAID'
        ? `Payment verified. Updated expiration date and scheduled ${result.newReminders.length} new reminder(s) (${result.cancelledCount} obsolete cancelled).`
        : `Payment recorded with status ${result.payment.status}. Existing schedule unchanged.`,
    data: result,
  });
};

export const approveReminder = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const reminder = await approveAndSendReminder(
    req.params.id,
    req.user.id,
    req.user.role,
    req.body?.messageBody
  );
  await audit(req.user.id, 'RENT_REMINDER_APPROVED_SENT', 'RentReminder', req.params.id, {
    status: reminder?.status,
  });
  res.json({ success: true, data: { reminder } });
};

export const updateReminderMessage = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const reminder = await editReminderMessage(
    req.params.id,
    req.user.id,
    req.body.messageBody,
    req.body.subject,
    req.user.role
  );
  await audit(req.user.id, 'RENT_REMINDER_EDITED', 'RentReminder', req.params.id);
  res.json({ success: true, data: { reminder } });
};

export const updateReminderSchedule = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const scheduledFor = new Date(req.body.scheduledFor);
  if (Number.isNaN(scheduledFor.getTime())) {
    throw new AppError('Invalid scheduledFor date', 400);
  }
  const reminder = await rescheduleReminder(
    req.params.id,
    req.user.id,
    scheduledFor,
    req.user.role
  );
  await audit(req.user.id, 'RENT_REMINDER_RESCHEDULED', 'RentReminder', req.params.id, {
    scheduledFor: scheduledFor.toISOString(),
  });
  res.json({ success: true, data: { reminder } });
};

export const regenerateReminder = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const reminder = await regenerateReminderWithAi(req.params.id, req.user.id, {
    language: req.body?.language,
    tone: req.body?.tone,
    role: req.user.role,
  });
  res.json({ success: true, data: { reminder } });
};

export const retryReminder = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const reminder = await retryFailedReminder(req.params.id, req.user.id, req.user.role);
  await audit(req.user.id, 'RENT_REMINDER_RETRIED', 'RentReminder', req.params.id, {
    status: reminder?.status,
  });
  res.json({ success: true, data: { reminder } });
};

export const triggerManualReminder = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const b = req.body;
  const scheduledFor = b.scheduledFor ? new Date(b.scheduledFor) : undefined;
  if (scheduledFor && Number.isNaN(scheduledFor.getTime())) {
    throw new AppError('Invalid scheduledFor date', 400);
  }

  const reminder = await sendManualReminder(
    req.user.id,
    {
      agreementId: b.agreementId,
      channel: b.channel,
      language: b.language,
      tone: b.tone,
      customMessage: b.customMessage,
      scheduledFor,
    },
    req.user.role
  );

  await audit(req.user.id, 'RENT_REMINDER_MANUAL', 'RentReminder', reminder?.id ?? b.agreementId, {
    channel: b.channel,
    status: reminder?.status,
  });

  res.status(201).json({ success: true, data: { reminder } });
};

export const reminderHistory = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const reminder = await getReminderHistory(req.params.id, req.user.id, req.user.role);
  res.json({ success: true, data: { reminder } });
};

export const runDispatchSweep = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const ownerScope =
    req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN'
      ? undefined
      : req.user.id;
  const summary = await dispatchDueReminders({ ownerId: ownerScope });
  res.json({ success: true, data: { summary } });
};

export const deliveryStatusWebhook = async (req: Request, res: Response): Promise<void> => {
  const secret = config.rentScheduler.deliveryWebhookSecret;
  if (secret) {
    const provided = String(req.headers['x-webhook-secret'] ?? req.query.token ?? '');
    const a = Buffer.from(provided);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ success: false, message: 'Invalid webhook secret' });
      return;
    }
  }

  const b = req.body as {
    id?: string;
    messageId?: string;
    providerMessageId?: string;
    status?: string;
    failureReason?: string;
  };
  const providerMessageId = b.providerMessageId ?? b.messageId ?? b.id ?? '';
  if (!providerMessageId) {
    res.status(200).json({ ok: true });
    return;
  }
  const s = (b.status ?? '').toLowerCase();
  const delivered = s === 'success' || s === 'delivered' || s === 'email.delivered';
  await handleDeliveryConfirmationWebhook({
    providerMessageId,
    delivered,
    errorMessage: delivered ? undefined : b.failureReason || b.status,
    rawPayload: b,
  });
  res.json({ success: true });
};
