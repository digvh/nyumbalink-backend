import { z } from 'zod';

export const createReviewSchema = z.object({
  body: z.object({
    bookingId: z.string().trim().min(1, 'bookingId is required'),
    rating: z.coerce.number().int().min(1).max(5),
    comment: z.string().trim().max(2000).optional(),
  }),
});

export const updateReviewSchema = z.object({
  body: z.object({
    rating: z.coerce.number().int().min(1).max(5).optional(),
    comment: z.string().trim().max(2000).optional(),
  }),
});

export const replyReviewSchema = z.object({
  body: z.object({
    reply: z.string().trim().min(1, 'Reply cannot be empty').max(1000),
  }),
});

export type CreateReviewInput = z.infer<typeof createReviewSchema>['body'];
export type UpdateReviewInput = z.infer<typeof updateReviewSchema>['body'];
export type ReplyReviewInput = z.infer<typeof replyReviewSchema>['body'];