import { Router } from 'express';
import {
  getSuperAdminOverview,
  listPlatformSettings,
  updatePlatformSetting,
  listCommissionRules,
  upsertCommissionRule,
  deleteCommissionRule,
  listVehicleTypes,
  upsertVehicleType,
  upsertFareConfig,
  listPaymentProvidersAdmin,
  updatePaymentProviderAdmin,
  listDriversAdmin,
  verifyDriverAdmin,
  listPayoutsAdmin,
  reviewPayoutAdmin,
  listAuditLogs,
  listAiProvidersAdmin,
  updateAiProviderAdmin,
} from '../controllers/superAdminController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth, requireRole } from '../middleware/auth';

export const superAdminRouter = Router();

superAdminRouter.use(requireAuth);

// Admin + Super Admin can review drivers
superAdminRouter.get('/drivers', requireRole('ADMIN', 'SUPER_ADMIN'), asyncHandler(listDriversAdmin));
superAdminRouter.put('/drivers/:id/verify', requireRole('ADMIN', 'SUPER_ADMIN'), asyncHandler(verifyDriverAdmin));

// Money, Commission, Fares, Payment Providers, Payouts, Settings -> SUPER_ADMIN only
superAdminRouter.use(requireRole('SUPER_ADMIN'));

superAdminRouter.get('/overview', asyncHandler(getSuperAdminOverview));

superAdminRouter.get('/settings', asyncHandler(listPlatformSettings));
superAdminRouter.put('/settings', asyncHandler(updatePlatformSetting));

superAdminRouter.get('/commissions', asyncHandler(listCommissionRules));
superAdminRouter.post('/commissions', asyncHandler(upsertCommissionRule));
superAdminRouter.delete('/commissions/:id', asyncHandler(deleteCommissionRule));

superAdminRouter.get('/vehicle-types', asyncHandler(listVehicleTypes));
superAdminRouter.post('/vehicle-types', asyncHandler(upsertVehicleType));
superAdminRouter.post('/fares', asyncHandler(upsertFareConfig));

superAdminRouter.get('/payment-providers', asyncHandler(listPaymentProvidersAdmin));
superAdminRouter.put('/payment-providers/:provider', asyncHandler(updatePaymentProviderAdmin));

superAdminRouter.get('/payouts', asyncHandler(listPayoutsAdmin));
superAdminRouter.put('/payouts/:id', asyncHandler(reviewPayoutAdmin));

superAdminRouter.get('/ai-providers', asyncHandler(listAiProvidersAdmin));
superAdminRouter.put('/ai-providers/:provider', asyncHandler(updateAiProviderAdmin));

superAdminRouter.get('/audit-logs', asyncHandler(listAuditLogs));
