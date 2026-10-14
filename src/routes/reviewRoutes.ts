import { Router } from 'express';
import {
  createReview,
  updateReview,
  deleteReview,
  replyToReview,
  myReviews,
} from '../controllers/reviewController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import {
  createReviewSchema,
  updateReviewSchema,
  replyReviewSchema,
} from '../validators/reviewValidators';

export const reviewRouter = Router();

// Specific paths first
reviewRouter.get('/my', requireAuth, asyncHandler(myReviews));

reviewRouter.post(
  '/',
  requireAuth,
  validate(createReviewSchema),
  asyncHandler(createReview)
);

reviewRouter.put(
  '/:id',
  requireAuth,
  validate(updateReviewSchema),
  asyncHandler(updateReview)
);

reviewRouter.delete('/:id', requireAuth, asyncHandler(deleteReview));

reviewRouter.post(
  '/:id/reply',
  requireAuth,
  validate(replyReviewSchema),
  asyncHandler(replyToReview)
);