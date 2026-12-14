import http from 'http';
import { createApp } from './app';
import { config } from './config';
import { connectDatabase, disconnectDatabase } from './config/database';
import { ensurePlatformDefaults } from './config/seedPlatformDefaults';
import { attachSocketServer } from './config/socket';
import { logger } from './utils/logger';
import {
  startRentReminderScheduler,
  stopRentReminderScheduler,
} from './services/rentReminderScheduler';

const startServer = async (): Promise<void> => {
  try {
    await connectDatabase();
    await ensurePlatformDefaults();

    const app = createApp();
    const httpServer = http.createServer(app);

    // Attach Socket.io to the same HTTP server
    attachSocketServer(httpServer);
    startRentReminderScheduler();

    httpServer.listen(config.port, () => {
      logger.info(`🚀 NyumbaLink API running on http://localhost:${config.port}`);
      logger.info(`📚 Environment: ${config.env}`);
      logger.info(`❤️  Health check: http://localhost:${config.port}/api/health`);
      logger.info(`🔌 Socket.io on ws://localhost:${config.port}/socket.io`);
    });

    const shutdown = async (signal: string): Promise<void> => {
      logger.warn(`${signal} received — shutting down gracefully`);
      stopRentReminderScheduler();
      httpServer.close(async () => {
        await disconnectDatabase();
        logger.info('Server closed');
        process.exit(0);
      });
      setTimeout(() => process.exit(1), 10000).unref();
    };

    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
  } catch (error) {
    logger.error('Failed to start server:', error);
    process.exit(1);
  }
};

void startServer();