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
  sandboxConfirmPayment,
  getMyRentLeases,
  initiateRentPayment,
  ownerLedger,
  ownerGetPayoutProfile,
  ownerSavePayoutProfile,
  ownerRequestPayout,
  ownerPaymentItemDetail,
} from '../controllers/paymentController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth, requireRole } from '../middleware/auth';
import { initiatePaymentSchema } from '../validators/paymentValidators';

export const paymentRouter = Router();

// Public — AzamPay, Pesapal & Safaricom webhooks (verified before crediting)
paymentRouter.post('/azampay/callback', asyncHandler(azampayCallback));
paymentRouter.get('/pesapal-ipn', asyncHandler(pesapalIpn));
paymentRouter.post('/pesapal-ipn', asyncHandler(pesapalIpn));
paymentRouter.post('/mpesa/callback', asyncHandler(mpesaCallback));

// Active payment providers configured by Super Admin
paymentRouter.get('/providers', asyncHandler(listActivePaymentProviders));

// Initiate AzamPay / Pesapal / M-Pesa payments (authenticated guest)
paymentRouter.post('/azampay/initiate', requireAuth, asyncHandler(initiateAzamPay));
paymentRouter.post('/pesapal/initiate', requireAuth, asyncHandler(initiatePesapal));
paymentRouter.post('/sandbox/confirm', requireAuth, asyncHandler(sandboxConfirmPayment));

// Customer self-service rent renewal payments
paymentRouter.get('/rent/my-leases', requireAuth, asyncHandler(getMyRentLeases));
paymentRouter.post('/rent/initiate', requireAuth, asyncHandler(initiateRentPayment));

// Private Owner Payment Control Center (each owner sees/controls ONLY their own payments!)
paymentRouter.get('/owner/ledger', requireAuth, requireRole('OWNER', 'ADMIN'), asyncHandler(ownerLedger));
paymentRouter.get(
  '/owner/payout-profile',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(ownerGetPayoutProfile)
);
paymentRouter.put(
  '/owner/payout-profile',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(ownerSavePayoutProfile)
);
paymentRouter.post(
  '/owner/payouts',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(ownerRequestPayout)
);
paymentRouter.get(
  '/owner/item/:paymentId',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(ownerPaymentItemDetail)
);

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

// Initiate payment for a booking (M-Pesa STK Push)
paymentRouter.post(
  '/mpesa/initiate',
  requireAuth,
  validate(initiatePaymentSchema),
  asyncHandler(initiatePayment)
);

// My payments (as a guest)
paymentRouter.get('/my', requireAuth, asyncHandler(myPayments));

// Payment for a specific booking (specific-last catchall)
paymentRouter.get('/:bookingId', requireAuth, asyncHandler(getPaymentForBooking));
