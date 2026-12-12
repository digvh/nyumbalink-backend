// src/routes/adminRoutes.ts
import { Router } from 'express';
import {
  getStats,
  listOwnerRequests,
  approveOwnerRequest,
  rejectOwnerRequest,
  listUsersAdmin,
  updateUserAdmin,
  listListingsAdmin,
  moderateListingAdmin,
  deleteListingAdmin,
  listReportsAdmin,
  updateReportAdmin,
  getRevenueAdmin,
} from '../controllers/adminController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth, requireRole } from '../middleware/auth';

export const adminRouter = Router();

// All admin routes require ADMIN (or SUPER_ADMIN, which inherits ADMIN)
adminRouter.use(requireAuth);
adminRouter.use(requireRole('ADMIN'));

adminRouter.get('/stats', asyncHandler(getStats));

adminRouter.get('/owner-requests', asyncHandler(listOwnerRequests));
adminRouter.post('/owner-requests/:id/approve', asyncHandler(approveOwnerRequest));
adminRouter.post('/owner-requests/:id/reject', asyncHandler(rejectOwnerRequest));

adminRouter.get('/users', asyncHandler(listUsersAdmin));
adminRouter.put('/users/:id', asyncHandler(updateUserAdmin));

adminRouter.get('/listings', asyncHandler(listListingsAdmin));
adminRouter.put('/listings/:id/moderate', asyncHandler(moderateListingAdmin));
adminRouter.delete('/listings/:id', asyncHandler(deleteListingAdmin));

adminRouter.get('/reports', asyncHandler(listReportsAdmin));
adminRouter.put('/reports/:id', asyncHandler(updateReportAdmin));

adminRouter.get('/revenue', asyncHandler(getRevenueAdmin));
