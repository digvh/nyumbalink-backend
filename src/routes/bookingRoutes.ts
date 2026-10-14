import { Router } from 'express';
import {
  createBooking,
  myBookings,
  ownerBookings,
  getBooking,
  confirmBooking,
  completeBooking,
  cancelBooking,
} from '../controllers/bookingController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth, requireRole } from '../middleware/auth';
import { createBookingSchema } from '../validators/bookingValidators';

export const bookingRouter = Router();

bookingRouter.get('/owner', requireAuth, requireRole('OWNER', 'ADMIN'), asyncHandler(ownerBookings));

bookingRouter.post(
  '/',
  requireAuth,
  validate(createBookingSchema),
  asyncHandler(createBooking)
);

bookingRouter.get('/', requireAuth, asyncHandler(myBookings));

bookingRouter.get('/:id', requireAuth, asyncHandler(getBooking));

bookingRouter.put(
  '/:id/confirm',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(confirmBooking)
);

bookingRouter.put(
  '/:id/complete',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(completeBooking)
);

bookingRouter.put('/:id/cancel', requireAuth, asyncHandler(cancelBooking));