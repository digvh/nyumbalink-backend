import { Router } from 'express';
import {
  register,
  verifyOtp,
  login,
  resendOtp,
  me,
  refresh,
  becomeOwner,
} from '../controllers/authController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import {
  registerSchema,
  requestOtpSchema,
  verifyOtpSchema,
  refreshTokenSchema,
} from '../validators/authValidators';

export const authRouter = Router();

authRouter.post('/register', validate(registerSchema), asyncHandler(register));
authRouter.post('/verify-otp', validate(verifyOtpSchema), asyncHandler(verifyOtp));
authRouter.post('/login', validate(requestOtpSchema), asyncHandler(login));
authRouter.post('/resend-otp', validate(requestOtpSchema), asyncHandler(resendOtp));
authRouter.post('/refresh', validate(refreshTokenSchema), asyncHandler(refresh));
authRouter.get('/me', requireAuth, asyncHandler(me));
authRouter.post('/become-owner', requireAuth, asyncHandler(becomeOwner));