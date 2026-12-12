// src/routes/adminRoutes.ts
import { Router } from 'express';
import {
  getStats,
  listOwnerRequests,
  approveOwnerRequest,
  rejectOwnerRequest,
} from '../controllers/adminController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth, requireRole } from '../middleware/auth';

export const adminRouter = Router();

// All admin routes require the ADMIN role
adminRouter.use(requireAuth);
adminRouter.use(requireRole('ADMIN'));

adminRouter.get('/stats', asyncHandler(getStats));

adminRouter.get('/owner-requests', asyncHandler(listOwnerRequests));
adminRouter.post(
  '/owner-requests/:id/approve',
  asyncHandler(approveOwnerRequest)
);
adminRouter.post(
  '/owner-requests/:id/reject',
  asyncHandler(rejectOwnerRequest)
);