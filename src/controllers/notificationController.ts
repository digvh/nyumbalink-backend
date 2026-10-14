import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';

const parsePagination = (q: Record<string, unknown>) => {
  const page = Math.max(1, parseInt(String(q.page ?? '1'), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(q.limit ?? '20'), 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
};

// ------------------------------------------------------------------
// GET /api/notifications?unreadOnly=true&page=&limit=
// ------------------------------------------------------------------
export const listNotifications = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { page, limit, skip } = parsePagination(
    req.query as Record<string, unknown>
  );
  const unreadOnly = req.query.unreadOnly === 'true';

  const where = {
    userId: req.user.id,
    ...(unreadOnly ? { isRead: false } : {}),
  };

  const [total, unreadCount, notifications] = await Promise.all([
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { userId: req.user.id, isRead: false } }),
    prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
  ]);

  res.json({
    success: true,
    data: {
      notifications,
      unreadCount,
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
// PUT /api/notifications/:id/read
// ------------------------------------------------------------------
export const markNotificationRead = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const notification = await prisma.notification.findUnique({
    where: { id: req.params.id },
  });
  if (!notification) throw new AppError('Notification not found', 404);
  if (notification.userId !== req.user.id) {
    throw new AppError('You can only read your own notifications', 403);
  }

  const updated = await prisma.notification.update({
    where: { id: notification.id },
    data: { isRead: true },
  });

  res.json({
    success: true,
    message: 'Notification marked as read',
    data: { notification: updated },
  });
};

// ------------------------------------------------------------------
// PUT /api/notifications/read-all
// ------------------------------------------------------------------
export const markAllNotificationsRead = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const result = await prisma.notification.updateMany({
    where: { userId: req.user.id, isRead: false },
    data: { isRead: true },
  });

  res.json({
    success: true,
    message: `${result.count} notification(s) marked as read`,
    data: { updated: result.count },
  });
};

// ------------------------------------------------------------------
// DELETE /api/notifications/:id
// ------------------------------------------------------------------
export const deleteNotification = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const notification = await prisma.notification.findUnique({
    where: { id: req.params.id },
  });
  if (!notification) throw new AppError('Notification not found', 404);
  if (notification.userId !== req.user.id) {
    throw new AppError('You can only delete your own notifications', 403);
  }

  await prisma.notification.delete({ where: { id: notification.id } });

  res.json({ success: true, message: 'Notification deleted' });
};

// ------------------------------------------------------------------
// DELETE /api/notifications  — clear all my notifications
// ------------------------------------------------------------------
export const clearAllNotifications = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const result = await prisma.notification.deleteMany({
    where: { userId: req.user.id },
  });

  res.json({
    success: true,
    message: `${result.count} notification(s) deleted`,
    data: { deleted: result.count },
  });
};