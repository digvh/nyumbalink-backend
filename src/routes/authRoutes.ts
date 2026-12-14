// src/routes/authRoutes.ts
import { Router } from 'express';
import passport from 'passport';
import {
  register,
  verifyOtp,
  login,
  resendOtp,
  me,
  refresh,
  becomeOwner,
  updateProfile,
} from '../controllers/authController';
import {
  registerWithPassword,
  loginWithPassword,
  setPassword,
  changePassword,
  linkedMethods,
} from '../controllers/passwordController';
import { googleCallback, exchangeGoogleCode, unlinkGoogle } from '../controllers/googleController';
import {
  requestOwner,
  getOwnerRequest,
} from '../controllers/ownerRequestController';
import { asyncHandler, AppError } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { authLimiter } from '../middleware/rateLimiters';
import { serviceStatus } from '../config';
import {
  registerSchema,
  requestOtpSchema,
  verifyOtpSchema,
  refreshTokenSchema,
  updateProfileSchema,
} from '../validators/authValidators';
import {
  passwordRegisterSchema,
  passwordLoginSchema,
  setPasswordSchema,
  changePasswordSchema,
} from '../validators/passwordValidators';
import { ownerRequestSchema } from '../validators/ownerRequestValidators';

export const authRouter = Router();

// ---------- Phone OTP ----------
authRouter.post('/register', authLimiter, validate(registerSchema), asyncHandler(register));
authRouter.post('/verify-otp', authLimiter, validate(verifyOtpSchema), asyncHandler(verifyOtp));
authRouter.post('/login', authLimiter, validate(requestOtpSchema), asyncHandler(login));
authRouter.post('/resend-otp', authLimiter, validate(requestOtpSchema), asyncHandler(resendOtp));

// ---------- Password ----------
authRouter.post(
  '/register-password',
  authLimiter,
  validate(passwordRegisterSchema),
  asyncHandler(registerWithPassword)
);
authRouter.post(
  '/login-password',
  authLimiter,
  validate(passwordLoginSchema),
  asyncHandler(loginWithPassword)
);
authRouter.post(
  '/set-password',
  requireAuth,
  validate(setPasswordSchema),
  asyncHandler(setPassword)
);
authRouter.put(
  '/change-password',
  requireAuth,
  validate(changePasswordSchema),
  asyncHandler(changePassword)
);

// ---------- Google OAuth ----------
if (serviceStatus.google) {
  authRouter.get('/google', passport.authenticate('google', { session: false }));

  authRouter.get(
    '/google/callback',
    passport.authenticate('google', {
      session: false,
      failureRedirect: '/api/auth/google/failure',
    }),
    asyncHandler(googleCallback)
  );

  authRouter.get('/google/failure', (_req, res) => {
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3000';
    res.redirect(`${frontendUrl}/login?error=google_auth_failed`);
  });
} else {
  authRouter.get('/google', (_req, _res, next) =>
    next(new AppError('Google sign-in is coming soon.', 503))
  );
}

authRouter.post('/google/exchange', authLimiter, asyncHandler(exchangeGoogleCode));
authRouter.post('/google/unlink', requireAuth, asyncHandler(unlinkGoogle));

// ---------- Owner requests ----------
authRouter.post(
  '/request-owner',
  requireAuth,
  validate(ownerRequestSchema),
  asyncHandler(requestOwner)
);
authRouter.get('/owner-request', requireAuth, asyncHandler(getOwnerRequest));

// ---------- Common ----------
authRouter.post('/refresh', validate(refreshTokenSchema), asyncHandler(refresh));
authRouter.get('/me', requireAuth, asyncHandler(me));
authRouter.put('/profile', requireAuth, validate(updateProfileSchema), asyncHandler(updateProfile));
authRouter.get('/linked-methods', requireAuth, asyncHandler(linkedMethods));
authRouter.post('/become-owner', requireAuth, asyncHandler(becomeOwner));