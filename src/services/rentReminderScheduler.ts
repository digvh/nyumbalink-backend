import { config } from '../config';
import { logger } from '../utils/logger';
import { dispatchDueReminders } from './rentReminderService';

let timer: NodeJS.Timeout | null = null;
let isRunning = false;

export const runRentReminderCycle = async () => {
  if (isRunning) return null;
  isRunning = true;
  try {
    const summary = await dispatchDueReminders();
    if (
      summary.delivered > 0 ||
      summary.sent > 0 ||
      summary.pendingApproval > 0 ||
      summary.failed > 0
    ) {
      logger.info(
        `📅 Rent reminder tick: checked=${summary.checked}, delivered=${summary.delivered}, sent=${summary.sent}, pendingApproval=${summary.pendingApproval}, failed=${summary.failed}`
      );
    }
    return summary;
  } catch (err) {
    logger.error('Rent reminder scheduler tick error:', err);
    return null;
  } finally {
    isRunning = false;
  }
};

export const startRentReminderScheduler = (): void => {
  if (timer) return;
  const pollMs = Math.max(15000, config.rentScheduler.pollMs || 60000);

  // Run an initial sweep shortly after server startup so missed reminders
  // during downtime/restarts are caught immediately from Postgres.
  const bootTimeout = setTimeout(() => {
    void runRentReminderCycle();
  }, 5000);
  bootTimeout.unref();

  timer = setInterval(() => {
    void runRentReminderCycle();
  }, pollMs);
  timer.unref();

  logger.info(`⏰ Rent reminder background scheduler active (poll every ${Math.round(pollMs / 1000)}s)`);
};

export const stopRentReminderScheduler = (): void => {
  if (timer) {
    clearInterval(timer);
    timer = null;
    logger.info('⏰ Rent reminder background scheduler stopped');
  }
};
