import { Router } from 'express';
import {
  approveReminder,
  createRentPayment,
  createTenantLease,
  deliveryStatusWebhook,
  getDashboard,
  getPreferences,
  regenerateReminder,
  reminderHistory,
  retryReminder,
  runDispatchSweep,
  savePreferences,
  triggerManualReminder,
  updateReminderMessage,
  updateReminderSchedule,
} from '../controllers/rentReminderController';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import {
  editReminderMessageSchema,
  manualReminderSchema,
  recordRentPaymentSchema,
  regenerateReminderSchema,
  registerTenantAgreementSchema,
  rescheduleReminderSchema,
  updateReminderPrefsSchema,
} from '../validators/rentReminderValidators';

export const rentReminderRouter = Router();

// Public provider delivery receipt webhook (Africa's Talking / WhatsApp / Resend)
rentReminderRouter.post('/webhooks/delivery', asyncHandler(deliveryStatusWebhook));

// Protected owner/admin routes
rentReminderRouter.use(requireAuth, requireRole('OWNER', 'ADMIN'));

rentReminderRouter.get('/dashboard', asyncHandler(getDashboard));
rentReminderRouter.get('/preferences', asyncHandler(getPreferences));
rentReminderRouter.put(
  '/preferences',
  validate(updateReminderPrefsSchema),
  asyncHandler(savePreferences)
);

rentReminderRouter.post(
  '/tenants',
  validate(registerTenantAgreementSchema),
  asyncHandler(createTenantLease)
);
rentReminderRouter.post(
  '/payments',
  validate(recordRentPaymentSchema),
  asyncHandler(createRentPayment)
);

rentReminderRouter.post('/dispatch-due', asyncHandler(runDispatchSweep));
rentReminderRouter.post(
  '/reminders/manual',
  validate(manualReminderSchema),
  asyncHandler(triggerManualReminder)
);
rentReminderRouter.post('/reminders/:id/approve', asyncHandler(approveReminder));
rentReminderRouter.put(
  '/reminders/:id/message',
  validate(editReminderMessageSchema),
  asyncHandler(updateReminderMessage)
);
rentReminderRouter.put(
  '/reminders/:id/reschedule',
  validate(rescheduleReminderSchema),
  asyncHandler(updateReminderSchedule)
);
rentReminderRouter.post(
  '/reminders/:id/regenerate',
  validate(regenerateReminderSchema),
  asyncHandler(regenerateReminder)
);
rentReminderRouter.post('/reminders/:id/retry', asyncHandler(retryReminder));
rentReminderRouter.get('/reminders/:id/history', asyncHandler(reminderHistory));
