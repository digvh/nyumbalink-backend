import { Router } from 'express';
import {
  listNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  deleteNotification,
  clearAllNotifications,
} from '../controllers/notificationController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth } from '../middleware/auth';

export const notificationRouter = Router();

notificationRouter.get('/', requireAuth, asyncHandler(listNotifications));

// Order matters — /read-all BEFORE /:id
notificationRouter.put('/read-all', requireAuth, asyncHandler(markAllNotificationsRead));

notificationRouter.put('/:id/read', requireAuth, asyncHandler(markNotificationRead));

notificationRouter.delete('/', requireAuth, asyncHandler(clearAllNotifications));

notificationRouter.delete('/:id', requireAuth, asyncHandler(deleteNotification));