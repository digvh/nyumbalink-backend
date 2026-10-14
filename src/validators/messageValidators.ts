import { z } from 'zod';

export const sendMessageSchema = z.object({
  body: z.object({
    receiverId: z.string().trim().min(1, 'receiverId is required'),
    content: z
      .string()
      .trim()
      .min(1, 'Message cannot be empty')
      .max(2000, 'Message is too long (max 2000 chars)'),
    listingId: z.string().trim().optional(),
  }),
});

export type SendMessageInput = z.infer<typeof sendMessageSchema>['body'];