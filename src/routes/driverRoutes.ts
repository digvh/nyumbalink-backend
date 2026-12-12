import { Router } from 'express';
import {
  applyAsDriver,
  getMyDriverProfile,
  updateDriverStatus,
  requestDriverPayout,
} from '../controllers/driverController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth } from '../middleware/auth';

export const driverRouter = Router();

driverRouter.use(requireAuth);

driverRouter.post('/apply', asyncHandler(applyAsDriver));
driverRouter.get('/me', asyncHandler(getMyDriverProfile));
driverRouter.put('/status', asyncHandler(updateDriverStatus));
driverRouter.post('/payouts', asyncHandler(requestDriverPayout));
