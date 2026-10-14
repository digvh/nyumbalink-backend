import { Router } from 'express';
import {
  sendMessage,
  listConversations,
  unreadCount,
  whatsappLink,
  getConversation,
  markConversationRead,
} from '../controllers/messageController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/auth';
import { sendMessageSchema } from '../validators/messageValidators';

export const messageRouter = Router();

// Order matters — specific paths first
messageRouter.get('/conversations', requireAuth, asyncHandler(listConversations));
messageRouter.get('/unread/count', requireAuth, asyncHandler(unreadCount));
messageRouter.get('/whatsapp/:userId', requireAuth, asyncHandler(whatsappLink));

messageRouter.post(
  '/',
  requireAuth,
  validate(sendMessageSchema),
  asyncHandler(sendMessage)
);

messageRouter.get('/:userId', requireAuth, asyncHandler(getConversation));
messageRouter.put('/:userId/read', requireAuth, asyncHandler(markConversationRead));