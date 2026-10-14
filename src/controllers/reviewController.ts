import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import type {
  CreateReviewInput,
  UpdateReviewInput,
  ReplyReviewInput,
} from '../validators/reviewValidators';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/**
 * Recompute Listing.averageRating and Listing.reviewCount from source.
 * Call inside the same transaction as the review write.
 */
const recomputeListingRating = async (
  tx: Prisma.TransactionClient,
  listingId: string
): Promise<void> => {
  const agg = await tx.review.aggregate({
    where: { listingId },
    _avg: { rating: true },
    _count: { _all: true },
  });

  await tx.listing.update({
    where: { id: listingId },
    data: {
      averageRating: Number((agg._avg.rating ?? 0).toFixed(2)),
      reviewCount: agg._count._all,
    },
  });
};

const parsePagination = (q: Record<string, unknown>) => {
  const page = Math.max(1, parseInt(String(q.page ?? '1'), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(q.limit ?? '10'), 10) || 10));
  return { page, limit, skip: (page - 1) * limit };
};

// ------------------------------------------------------------------
// POST /api/reviews  (guest — for own COMPLETED booking)
// ------------------------------------------------------------------
export const createReview = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { bookingId, rating, comment } = req.body as CreateReviewInput;

    const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      listing: { select: { id: true, title: true, ownerId: true } },
      review: true,
    },
  });

  if (!booking) throw new AppError('Booking not found', 404);
  if (booking.guestId !== req.user.id) {
    throw new AppError('You can only review your own bookings', 403);
  }
  if (booking.status !== 'COMPLETED') {
    throw new AppError(
      'You can only review a booking after it has been completed',
      400
    );
  }
  if (booking.review) {
    throw new AppError('This booking already has a review', 409);
  }

  const review = await prisma.$transaction(async (tx) => {
    const created = await tx.review.create({
      data: {
        listingId: booking.listingId,
        userId: req.user!.id,
        bookingId: booking.id,
        rating,
        comment,
        isVerifiedStay: true,
      },
      include: {
        user: { select: { id: true, name: true, avatarUrl: true } },
      },
    });

    await recomputeListingRating(tx, booking.listingId);

    await tx.notification.create({
      data: {
        userId: booking.listing.ownerId ?? '',
        type: 'REVIEW',
        title: 'New review',
        message: `A guest left a ${rating}-star review on "${booking.listing.title}"`,
        link: `/listings/${booking.listingId}`,
      },
    }).catch(() => undefined);

    return created;
  });

  res.status(201).json({
    success: true,
    message: 'Review posted',
    data: { review },
  });
};

// ------------------------------------------------------------------
// GET /api/listings/:id/reviews  (public)
// ------------------------------------------------------------------
export const listListingReviews = async (
  req: Request,
  res: Response
): Promise<void> => {
  const listingId = req.params.id;
  const { page, limit, skip } = parsePagination(
    req.query as Record<string, unknown>
  );

  const listing = await prisma.listing.findUnique({
    where: { id: listingId },
    select: {
      id: true,
      title: true,
      averageRating: true,
      reviewCount: true,
    },
  });
  if (!listing) throw new AppError('Listing not found', 404);

  const [total, reviews] = await Promise.all([
    prisma.review.count({ where: { listingId } }),
    prisma.review.findMany({
      where: { listingId },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: {
        user: { select: { id: true, name: true, avatarUrl: true } },
      },
    }),
  ]);

  res.json({
    success: true,
    data: {
      listing: {
        id: listing.id,
        title: listing.title,
        averageRating: Number(listing.averageRating),
        reviewCount: listing.reviewCount,
      },
      reviews,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    },
  });
};

// ------------------------------------------------------------------
// PUT /api/reviews/:id  (author edits own review)
// ------------------------------------------------------------------
export const updateReview = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const existing = await prisma.review.findUnique({
    where: { id: req.params.id },
  });
  if (!existing) throw new AppError('Review not found', 404);
  if (existing.userId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('You can only edit your own review', 403);
  }

  const { rating, comment } = req.body as UpdateReviewInput;

  const updated = await prisma.$transaction(async (tx) => {
    const r = await tx.review.update({
      where: { id: existing.id },
      data: {
        ...(rating !== undefined && { rating }),
        ...(comment !== undefined && { comment }),
      },
      include: {
        user: { select: { id: true, name: true, avatarUrl: true } },
      },
    });
    await recomputeListingRating(tx, existing.listingId);
    return r;
  });

  res.json({
    success: true,
    message: 'Review updated',
    data: { review: updated },
  });
};

// ------------------------------------------------------------------
// DELETE /api/reviews/:id  (author or admin)
// ------------------------------------------------------------------
export const deleteReview = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const existing = await prisma.review.findUnique({
    where: { id: req.params.id },
  });
  if (!existing) throw new AppError('Review not found', 404);
  if (existing.userId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('You can only delete your own review', 403);
  }

  await prisma.$transaction(async (tx) => {
    await tx.review.delete({ where: { id: existing.id } });
    await recomputeListingRating(tx, existing.listingId);
  });

  res.json({ success: true, message: 'Review deleted' });
};

// ------------------------------------------------------------------
// POST /api/reviews/:id/reply  (listing owner replies)
// ------------------------------------------------------------------
export const replyToReview = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const review = await prisma.review.findUnique({
    where: { id: req.params.id },
    include: {
      listing: { select: { ownerId: true, title: true } },
    },
  });
  if (!review) throw new AppError('Review not found', 404);

  if (review.listing.ownerId !== req.user.id && req.user.role !== 'ADMIN') {
    throw new AppError('Only the listing owner can reply to this review', 403);
  }

  if (review.ownerReply) {
    throw new AppError('You have already replied to this review', 409);
  }

  const { reply } = req.body as ReplyReviewInput;

  const updated = await prisma.review.update({
    where: { id: review.id },
    data: {
      ownerReply: reply,
      ownerRepliedAt: new Date(),
    },
    include: {
      user: { select: { id: true, name: true, avatarUrl: true } },
    },
  });

  // Notify the review author
  void prisma.notification
    .create({
      data: {
        userId: review.userId,
        type: 'REVIEW',
        title: 'Owner replied to your review',
        message: `The owner of "${review.listing.title}" replied to your review`,
        link: `/listings/${review.listingId}`,
      },
    })
    .catch(() => undefined);

  res.json({
    success: true,
    message: 'Reply posted',
    data: { review: updated },
  });
};

// ------------------------------------------------------------------
// GET /api/reviews/my  (author — all reviews I wrote)
// ------------------------------------------------------------------
export const myReviews = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const reviews = await prisma.review.findMany({
    where: { userId: req.user.id },
    orderBy: { createdAt: 'desc' },
    include: {
      listing: {
        select: {
          id: true,
          title: true,
          city: true,
          region: true,
          photos: { orderBy: { order: 'asc' }, take: 1 },
        },
      },
    },
  });

  res.json({ success: true, data: { reviews } });
};