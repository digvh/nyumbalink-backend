import { Router } from 'express';
import {
  addSocialSchedule,
  getOwnerAgentConfig,
  getPhotoQualityAudit,
  getSocialSchedules,
  previewSocialCopy,
  removeSocialSchedule,
  replyInquiryWithAgent,
  saveOwnerAgentConfig,
  triggerSocialScheduleNow,
} from '../controllers/ownerAgentController';
import { requireAuth, requireRole } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';

export const ownerAgentRouter = Router();

ownerAgentRouter.use(requireAuth, requireRole('OWNER', 'ADMIN'));

ownerAgentRouter.get('/config', asyncHandler(getOwnerAgentConfig));
ownerAgentRouter.put('/config', asyncHandler(saveOwnerAgentConfig));
ownerAgentRouter.post('/reply-inquiry', asyncHandler(replyInquiryWithAgent));
ownerAgentRouter.get('/photo-audit', asyncHandler(getPhotoQualityAudit));
ownerAgentRouter.post('/social-copy', asyncHandler(previewSocialCopy));
ownerAgentRouter.get('/social-posts', asyncHandler(getSocialSchedules));
ownerAgentRouter.post('/social-posts', asyncHandler(addSocialSchedule));
ownerAgentRouter.post('/social-posts/:id/run', asyncHandler(triggerSocialScheduleNow));
ownerAgentRouter.delete('/social-posts/:id', asyncHandler(removeSocialSchedule));
