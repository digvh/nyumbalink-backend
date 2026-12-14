import { Request, Response } from 'express';
import type { AiProvider } from '@prisma/client';
import { AppError } from '../middleware/errorHandler';
import {
  auditOwnerPhotos,
  createSocialPostSchedule,
  deleteSocialPostSchedule,
  draftOwnerInquiryReply,
  generateListingSocialCopy,
  getOrCreateOwnerAgentConfig,
  InquiryChannel,
  listSocialPosts,
  PostFrequency,
  runSocialPostNow,
  updateOwnerAgentConfig,
} from '../services/ownerAgentService';

export const getOwnerAgentConfig = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const config = await getOrCreateOwnerAgentConfig(req.user.id);
  res.json({ success: true, data: { config } });
};

export const saveOwnerAgentConfig = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const {
    autoReplyEnabled,
    channels,
    languageMode,
    customInstructions,
    autoRemindMissingPhotos,
    preferredAiProvider,
    byokProvider,
    byokApiKey,
    byokModel,
    clearByokKey,
  } = req.body as {
    autoReplyEnabled?: boolean;
    channels?: InquiryChannel[];
    languageMode?: string;
    customInstructions?: string | null;
    autoRemindMissingPhotos?: boolean;
    preferredAiProvider?: AiProvider;
    byokProvider?: AiProvider | null;
    byokApiKey?: string | null;
    byokModel?: string | null;
    clearByokKey?: boolean;
  };

  const allowedAi: AiProvider[] = ['AUTO', 'GEMINI', 'OPENAI', 'DEEPSEEK', 'CLAUDE', 'BUILTIN'];

  const config = await updateOwnerAgentConfig(req.user.id, {
    autoReplyEnabled,
    channels,
    languageMode,
    customInstructions,
    autoRemindMissingPhotos,
    preferredAiProvider:
      preferredAiProvider && allowedAi.includes(preferredAiProvider) ? preferredAiProvider : undefined,
    byokProvider:
      byokProvider && allowedAi.includes(byokProvider) ? byokProvider : byokProvider === null ? null : undefined,
    byokApiKey,
    byokModel,
    clearByokKey,
  });

  res.json({ success: true, message: 'Owner AI agent settings saved', data: { config } });
};

export const replyInquiryWithAgent = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { channel, customerMessage, customerName, listingId } = req.body as {
    channel?: InquiryChannel;
    customerMessage?: string;
    customerName?: string;
    listingId?: string;
  };

  if (!customerMessage || customerMessage.trim().length < 2) {
    throw new AppError('Customer inquiry message is required', 400);
  }

  const allowedChannels: InquiryChannel[] = ['IN_APP', 'EMAIL', 'SMS', 'WHATSAPP'];
  const selectedChannel: InquiryChannel =
    channel && allowedChannels.includes(channel) ? channel : 'WHATSAPP';

  const result = await draftOwnerInquiryReply({
    ownerId: req.user.id,
    channel: selectedChannel,
    customerMessage: customerMessage.trim(),
    customerName: customerName?.trim(),
    listingId: listingId?.trim() || undefined,
  });

  res.json({ success: true, data: result });
};

export const getPhotoQualityAudit = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const notify = req.query.notify === 'true';
  const audit = await auditOwnerPhotos(req.user.id, notify);
  res.json({ success: true, data: audit });
};

export const previewSocialCopy = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const listingId = typeof req.body.listingId === 'string' ? req.body.listingId.trim() : '';
  if (!listingId) throw new AppError('listingId is required', 400);
  const copy = await generateListingSocialCopy(req.user.id, listingId);
  res.json({ success: true, data: copy });
};

export const getSocialSchedules = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const schedules = await listSocialPosts(req.user.id);
  res.json({ success: true, data: { schedules } });
};

export const addSocialSchedule = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const { listingId, frequency, platforms, captionEn, captionSw, posterImageUrl } = req.body as {
    listingId?: string;
    frequency?: PostFrequency;
    platforms?: string[];
    captionEn?: string;
    captionSw?: string;
    posterImageUrl?: string;
  };

  if (!listingId) throw new AppError('listingId is required', 400);

  const schedule = await createSocialPostSchedule(req.user.id, {
    listingId,
    frequency: frequency ?? 'ONCE_WEEKLY',
    platforms: Array.isArray(platforms) ? platforms : ['WHATSAPP', 'INSTAGRAM', 'FACEBOOK'],
    captionEn,
    captionSw,
    posterImageUrl,
  });

  res.status(201).json({
    success: true,
    message: 'Weekly social poster schedule created',
    data: { schedule },
  });
};

export const triggerSocialScheduleNow = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const result = await runSocialPostNow(req.user.id, req.params.id);
  res.json({
    success: true,
    message: 'Social post triggered and ready to share',
    data: result,
  });
};

export const removeSocialSchedule = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  await deleteSocialPostSchedule(req.user.id, req.params.id);
  res.json({ success: true, message: 'Social schedule deleted' });
};
