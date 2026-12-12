import { Router } from 'express';
import {
  initiatePayment,
  mpesaCallback,
  simulatePaymentSuccess,
  getPaymentForBooking,
  myPayments,
  mpesaStatus,
  listActivePaymentProviders,
  initiateAzamPay,
  azampayCallback,
} from '../controllers/paymentController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { initiatePaymentSchema } from '../validators/paymentValidators';

export const paymentRouter = Router();

// Public — AzamPay & Safaricom webhooks
paymentRouter.post('/azampay/callback', asyncHandler(azampayCallback));
paymentRouter.post('/mpesa/callback', asyncHandler(mpesaCallback));

// Active payment providers configured by Super Admin
paymentRouter.get('/providers', asyncHandler(listActivePaymentProviders));

// Initiate AzamPay payment
paymentRouter.post('/azampay/initiate', requireAuth, asyncHandler(initiateAzamPay));

// Dev-only simulate
paymentRouter.post(
  '/mpesa/simulate',
  requireAuth,
  asyncHandler(simulatePaymentSuccess)
);

// Dev-only status check against Daraja
paymentRouter.get(
  '/mpesa/status/:checkoutRequestId',
  requireAuth,
  asyncHandler(mpesaStatus)
);

// Initiate payment for a booking
paymentRouter.post(
  '/mpesa/initiate',
  requireAuth,
  validate(initiatePaymentSchema),
  asyncHandler(initiatePayment)
);

// My payments (as a guest)
paymentRouter.get('/my', requireAuth, asyncHandler(myPayments));

// Payment for a specific booking
paymentRouter.get('/:bookingId', requireAuth, asyncHandler(getPaymentForBooking));