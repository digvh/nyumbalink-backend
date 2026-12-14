// src/routes/index.ts
import { Router } from 'express';
import { healthRouter } from './healthRoutes';
import { serviceStatusRouter } from './serviceStatusRoutes';
import { authRouter } from './authRoutes';
import { listingRouter } from './listingRoutes';
import { searchRouter } from './searchRoutes';
import { bookingRouter } from './bookingRoutes';
import { paymentRouter } from './paymentRoutes';
import { reviewRouter } from './reviewRoutes';
import { notificationRouter } from './notificationRoutes';
import { messageRouter } from './messageRoutes';
import { adminRouter } from './adminRoutes';
import { superAdminRouter } from './superAdminRoutes';
import { driverRouter } from './driverRoutes';
import { rideRouter } from './rideRoutes';
import { agentRouter } from './agentRoutes';
import { ownerAgentRouter } from './ownerAgentRoutes';
import { rentReminderRouter } from './rentReminderRoutes';

export const apiRouter = Router();

apiRouter.use('/health', healthRouter);
apiRouter.use('/services', serviceStatusRouter);
apiRouter.use('/auth', authRouter);
apiRouter.use('/listings', listingRouter);
apiRouter.use('/search', searchRouter);
apiRouter.use('/bookings', bookingRouter);
apiRouter.use('/payments', paymentRouter);
apiRouter.use('/reviews', reviewRouter);
apiRouter.use('/notifications', notificationRouter);
apiRouter.use('/messages', messageRouter);
apiRouter.use('/admin', adminRouter);
apiRouter.use('/super-admin', superAdminRouter);
apiRouter.use('/drivers', driverRouter);
apiRouter.use('/rides', rideRouter);
apiRouter.use('/agent', agentRouter);
apiRouter.use('/owner-agent', ownerAgentRouter);
apiRouter.use('/rent-reminders', rentReminderRouter);