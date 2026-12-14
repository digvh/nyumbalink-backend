import { Router, Request, Response, NextFunction } from 'express';
import {
  chatWithAgent,
  confirmAgentAction,
  listAgentConversations,
  listPublicAiProviders,
} from '../controllers/agentController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth } from '../middleware/auth';
import { aiLimiter } from '../middleware/rateLimiters';
import { verifyAccessToken } from '../utils/jwt';
import { prisma } from '../config/database';

// Optional auth so guests can chat & search, while logged-in users get personalized history
const optionalAuth = async (req: Request, _res: Response, next: NextFunction) => {
  try {
    const header = req.headers.authorization;
    if (header && header.startsWith('Bearer ')) {
      const token = header.slice('Bearer '.length).trim();
      const payload = verifyAccessToken(token);
      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
        select: { id: true, phone: true, role: true, isActive: true },
      });
      if (user && user.isActive) {
        req.user = { id: user.id, role: user.role, phone: user.phone };
      }
    }
  } catch {
    // treat as guest if token missing/expired
  }
  next();
};

export const agentRouter = Router();

agentRouter.get('/providers', asyncHandler(listPublicAiProviders));
agentRouter.post('/chat', aiLimiter, optionalAuth, asyncHandler(chatWithAgent));
agentRouter.post('/confirm', requireAuth, asyncHandler(confirmAgentAction));
agentRouter.get('/conversations', requireAuth, asyncHandler(listAgentConversations));
