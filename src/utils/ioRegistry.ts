import type { Server as IOServer } from 'socket.io';

let io: IOServer | null = null;

/**
 * userId → set of socket ids (a user can have multiple tabs / devices)
 */
const onlineUsers = new Map<string, Set<string>>();

export const setIO = (server: IOServer): void => {
  io = server;
};

export const getIO = (): IOServer | null => io;

export const registerSocket = (userId: string, socketId: string): void => {
  if (!onlineUsers.has(userId)) onlineUsers.set(userId, new Set());
  onlineUsers.get(userId)!.add(socketId);
};

/**
 * Returns true if this was the user's LAST connection (i.e. user is now offline).
 */
export const unregisterSocket = (userId: string, socketId: string): boolean => {
  const set = onlineUsers.get(userId);
  if (!set) return false;
  set.delete(socketId);
  if (set.size === 0) {
    onlineUsers.delete(userId);
    return true;
  }
  return false;
};

export const isUserOnline = (userId: string): boolean => onlineUsers.has(userId);

export const getOnlineUserIds = (): string[] => Array.from(onlineUsers.keys());