import { Role } from '@prisma/client';

declare global {
  namespace Express {
    // Passport declares an empty `User` interface globally.
    // We augment it here so `req.user` has our fields everywhere.
    interface User {
      id: string;
      role: Role;
      phone: string | null;
    }
  }
}

export {};