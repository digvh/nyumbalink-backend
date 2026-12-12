import { Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { getIO, isUserOnline } from '../utils/ioRegistry';
import { maybeAutoReplyOwnerMessage } from '../services/ownerAgentService';
import type { SendMessageInput } from '../validators/messageValidators';

// ------------------------------------------------------------------
// POST /api/messages
// ------------------------------------------------------------------
export const sendMessage = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { receiverId, content, listingId } = req.body as SendMessageInput;

  if (receiverId === req.user.id) {
    throw new AppError('You cannot message yourself', 400);
  }

  const receiver = await prisma.user.findUnique({
    where: { id: receiverId },
    select: { id: true, name: true, isActive: true },
  });
  if (!receiver || !receiver.isActive) {
    throw new AppError('Recipient not found', 404);
  }

  if (listingId) {
    const listing = await prisma.listing.findUnique({
      where: { id: listingId },
      select: { id: true, title: true },
    });
    if (!listing) throw new AppError('Listing not found', 404);
  }

  const message = await prisma.message.create({
    data: {
      senderId: req.user.id,
      receiverId,
      listingId,
      content,
    },
    include: {
      sender: { select: { id: true, name: true, avatarUrl: true } },
      receiver: { select: { id: true, name: true, avatarUrl: true } },
    },
  });

  // Real-time delivery
  const io = getIO();
  if (io) {
    io.to(`user:${receiverId}`).emit('message:new', message);
    io.to(`user:${req.user.id}`).emit('message:new', message);
  }

  // In-app notification (fire-and-forget)
  void prisma.notification
    .create({
      data: {
        userId: receiverId,
        type: 'MESSAGE',
        title: 'New message',
        message: `${message.sender.name ?? 'Someone'}: ${content.slice(0, 80)}`,
        link: `/messages/${req.user.id}`,
      },
    })
    .catch(() => undefined);

  // Trigger Owner AI Co-Pilot auto-reply if owner enabled IN_APP channel
  void maybeAutoReplyOwnerMessage({
    senderId: req.user.id,
    receiverId,
    listingId,
    content,
  });

  res.status(201).json({
    success: true,
    message: 'Message sent',
    data: { message },
  });
};

// ------------------------------------------------------------------
// GET /api/messages/conversations
// ------------------------------------------------------------------
export const listConversations = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const userId = req.user.id;

  const rows = await prisma.$queryRaw<
    Array<{
      partner_id: string;
      id: string;
      content: string;
      sender_id: string;
      receiver_id: string;
      is_read: boolean;
      created_at: Date;
    }>
  >(Prisma.sql`
    SELECT DISTINCT ON (partner_id)
      partner_id,
      id,
      content,
      "senderId" AS sender_id,
      "receiverId" AS receiver_id,
      "isRead" AS is_read,
      "createdAt" AS created_at
    FROM (
      SELECT
        id,
        CASE WHEN "senderId" = ${userId} THEN "receiverId" ELSE "senderId" END AS partner_id,
        content,
        "senderId",
        "receiverId",
        "isRead",
        "createdAt"
      FROM "Message"
      WHERE "senderId" = ${userId} OR "receiverId" = ${userId}
    ) t
    ORDER BY partner_id, "createdAt" DESC
  `);

  const partnerIds = rows.map((r) => r.partner_id);

  const [partners, unreadAgg] = await Promise.all([
    partnerIds.length
      ? prisma.user.findMany({
          where: { id: { in: partnerIds } },
          select: { id: true, name: true, avatarUrl: true, role: true },
        })
      : Promise.resolve([]),
    partnerIds.length
      ? prisma.message.groupBy({
          by: ['senderId'],
          where: {
            senderId: { in: partnerIds },
            receiverId: userId,
            isRead: false,
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ]);

  const partnerMap = new Map(partners.map((p) => [p.id, p]));
  const unreadMap = new Map(unreadAgg.map((u) => [u.senderId, u._count._all]));

  const conversations = rows
    .map((r) => {
      const partner = partnerMap.get(r.partner_id);
      if (!partner) return null;
      return {
        partner: { ...partner, online: isUserOnline(r.partner_id) },
        lastMessage: {
          id: r.id,
          content: r.content,
          senderId: r.sender_id,
          receiverId: r.receiver_id,
          isRead: r.is_read,
          createdAt: r.created_at,
        },
        unreadCount: unreadMap.get(r.partner_id) ?? 0,
      };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null)
    .sort(
      (a, b) =>
        new Date(b.lastMessage.createdAt).getTime() -
        new Date(a.lastMessage.createdAt).getTime()
    );

  const totalUnread = Array.from(unreadMap.values()).reduce((s, n) => s + n, 0);

  res.json({
    success: true,
    data: { conversations, totalUnread },
  });
};

// ------------------------------------------------------------------
// GET /api/messages/unread/count
// ------------------------------------------------------------------
export const unreadCount = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const count = await prisma.message.count({
    where: { receiverId: req.user.id, isRead: false },
  });

  res.json({ success: true, data: { unreadCount: count } });
};

// ------------------------------------------------------------------
// GET /api/messages/whatsapp/:userId
// ------------------------------------------------------------------
export const whatsappLink = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const target = await prisma.user.findUnique({
    where: { id: req.params.userId },
    select: { id: true, name: true, phone: true },
  });
  if (!target) throw new AppError('User not found', 404);

  if (!target.phone) {
    throw new AppError(
      'This user has not set a phone number, so WhatsApp is unavailable.',
      400
    );
  }

  const digits = target.phone.replace(/\D/g, '');
  const whatsappUrl = `https://wa.me/${digits}`;

  res.json({
    success: true,
    data: {
      whatsappUrl,
      phone: target.phone,
      name: target.name,
      online: isUserOnline(target.id),
    },
  });
};
// ------------------------------------------------------------------
// GET /api/messages/:userId
// ------------------------------------------------------------------
export const getConversation = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const userId = req.user.id;
  const partnerId = req.params.userId;

  const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
  const limit = Math.min(
    100,
    Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50)
  );
  const skip = (page - 1) * limit;

  const partner = await prisma.user.findUnique({
    where: { id: partnerId },
    select: { id: true, name: true, avatarUrl: true, role: true, phone: true },
  });
  if (!partner) throw new AppError('User not found', 404);

  const where: Prisma.MessageWhereInput = {
    OR: [
      { senderId: userId, receiverId: partnerId },
      { senderId: partnerId, receiverId: userId },
    ],
  };

  const [total, messages] = await Promise.all([
    prisma.message.count({ where }),
    prisma.message.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: {
        sender: { select: { id: true, name: true, avatarUrl: true } },
        receiver: { select: { id: true, name: true, avatarUrl: true } },
      },
    }),
  ]);

  // Return oldest → newest for chat display
  const ordered = messages.slice().reverse();

  res.json({
    success: true,
    data: {
      partner: { ...partner, online: isUserOnline(partner.id) },
      messages: ordered,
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
// PUT /api/messages/:userId/read
// ------------------------------------------------------------------
export const markConversationRead = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const userId = req.user.id;
  const partnerId = req.params.userId;

  const result = await prisma.message.updateMany({
    where: {
      senderId: partnerId,
      receiverId: userId,
      isRead: false,
    },
    data: { isRead: true },
  });

  // Let the partner know their messages were read
  const io = getIO();
  if (io && result.count > 0) {
    io.to(`user:${partnerId}`).emit('message:read', {
      byUserId: userId,
      count: result.count,
      readAt: new Date().toISOString(),
    });
  }

  res.json({
    success: true,
    message: `${result.count} message(s) marked as read`,
    data: { updated: result.count },
  });
};