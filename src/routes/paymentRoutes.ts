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
  initiatePesapal,
  pesapalIpn,
} from '../controllers/paymentController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { initiatePaymentSchema } from '../validators/paymentValidators';

export const paymentRouter = Router();

// Public — AzamPay, Pesapal & Safaricom webhooks
paymentRouter.post('/azampay/callback', asyncHandler(azampayCallback));
paymentRouter.get('/pesapal-ipn', asyncHandler(pesapalIpn));
paymentRouter.post('/pesapal-ipn', asyncHandler(pesapalIpn));
paymentRouter.post('/mpesa/callback', asyncHandler(mpesaCallback));

// Active payment providers configured by Super Admin
paymentRouter.get('/providers', asyncHandler(listActivePaymentProviders));

// Initiate AzamPay / Pesapal payments
paymentRouter.post('/azampay/initiate', requireAuth, asyncHandler(initiateAzamPay));
paymentRouter.post('/pesapal/initiate', requireAuth, asyncHandler(initiatePesapal));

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