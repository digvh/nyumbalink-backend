import type { Server as HTTPServer } from 'http';
import { Server as IOServer, Socket } from 'socket.io';
import { config } from './index';
import { prisma } from './database';
import { verifyAccessToken } from '../utils/jwt';
import { logger } from '../utils/logger';
import {
  setIO,
  registerSocket,
  unregisterSocket,
} from '../utils/ioRegistry';
import { checkDriverArrivalProximity } from '../services/rideNotificationService';

interface SocketUser {
  id: string;
  role: string;
  phone: string | null;
}

interface AuthedSocket extends Socket {
  user: SocketUser;
}

const extractToken = (socket: Socket): string | undefined => {
  const fromAuth = socket.handshake.auth?.token;
  if (typeof fromAuth === 'string' && fromAuth.length > 0) return fromAuth;

  const header = socket.handshake.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    return header.slice('Bearer '.length).trim();
  }
  return undefined;
};

export const attachSocketServer = (httpServer: HTTPServer): IOServer => {
  const io = new IOServer(httpServer, {
    cors: {
      origin: [
        config.frontendUrl,
        'http://localhost:3000',
        'http://localhost:3001',
        /^https:\/\/nyumba-link.*\.vercel\.app$/,
      ],
      credentials: true,
    },
    path: '/socket.io',
  });

  // ---- Auth handshake ----
  io.use(async (socket, next) => {
    try {
      const token = extractToken(socket);
      if (!token) return next(new Error('Authentication required'));

      const payload = verifyAccessToken(token);
      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
        select: { id: true, phone: true, role: true, isActive: true },
      });

      if (!user || !user.isActive) {
        return next(new Error('User not found or inactive'));
      }

      (socket as AuthedSocket).user = {
        id: user.id,
        role: user.role,
        phone: user.phone,
      };
      next();
    } catch {
      next(new Error('Invalid or expired token'));
    }
  });

  // ---- Connection ----
  io.on('connection', (rawSocket) => {
    const socket = rawSocket as AuthedSocket;
    const userId = socket.user.id;

    logger.info(`🔌 Socket connected: user=${userId} socket=${socket.id}`);

    // Personal room — used by controllers to emit directly to this user
    socket.join(`user:${userId}`);
    registerSocket(userId, socket.id);

    // Announce presence
    io.emit('presence:update', { userId, online: true });

    // --- Events from client ---
    socket.on('typing:start', (payload: { toUserId?: string }) => {
      if (!payload?.toUserId) return;
      io.to(`user:${payload.toUserId}`).emit('typing:start', {
        fromUserId: userId,
      });
    });

    socket.on('typing:stop', (payload: { toUserId?: string }) => {
      if (!payload?.toUserId) return;
      io.to(`user:${payload.toUserId}`).emit('typing:stop', {
        fromUserId: userId,
      });
    });

    // --- NyumbaRide live tracking rooms & driver GPS pings ---
    socket.on('ride:join', (payload: { rideId?: string }) => {
      if (!payload?.rideId) return;
      socket.join(`ride:${payload.rideId}`);
    });

    socket.on('ride:leave', (payload: { rideId?: string }) => {
      if (!payload?.rideId) return;
      socket.leave(`ride:${payload.rideId}`);
    });

    socket.on(
      'driver:location',
      async (payload: { lat?: number; lng?: number; rideId?: string }) => {
        if (typeof payload?.lat !== 'number' || typeof payload?.lng !== 'number') return;
        try {
          await prisma.driver.updateMany({
            where: { userId, status: 'VERIFIED' },
            data: {
              currentLat: payload.lat,
              currentLng: payload.lng,
              lastLocationAt: new Date(),
            },
          });
          if (payload.rideId) {
            io.to(`ride:${payload.rideId}`).emit('ride:driver_location', {
              rideId: payload.rideId,
              lat: payload.lat,
              lng: payload.lng,
              updatedAt: new Date().toISOString(),
            });
          }
          await checkDriverArrivalProximity(userId, payload.lat, payload.lng);
        } catch {
          // ignore transient GPS update errors
        }
      }
    );

    socket.on('disconnect', (reason) => {
      logger.info(
        `🔌 Socket disconnected: user=${userId} socket=${socket.id} reason=${reason}`
      );
      const wasLast = unregisterSocket(userId, socket.id);
      if (wasLast) {
        io.emit('presence:update', { userId, online: false });
      }
    });
  });

  setIO(io);
  logger.info('🔌 Socket.io attached');

  return io;
};