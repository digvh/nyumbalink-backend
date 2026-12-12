// src/controllers/ownerRequestController.ts
import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { normalizeTanzaniaPhone } from '../utils/helpers';
import type { OwnerRequestInput } from '../validators/ownerRequestValidators';

/**
 * POST /api/auth/request-owner
 * A GUEST submits a request to become an OWNER.
 * Admin reviews it later (approve → role flips to OWNER).
 */
export const requestOwner = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  if (req.user.role === 'OWNER' || req.user.role === 'ADMIN') {
    throw new AppError('You are already an owner', 400);
  }

  const data = req.body as OwnerRequestInput;

  const existing = await prisma.ownerRequest.findUnique({
    where: { userId: req.user.id },
  });

  if (existing && existing.status === 'PENDING') {
    throw new AppError(
      'You already have a pending owner request. Please wait for admin review.',
      409
    );
  }

  const normalizedPhone = normalizeTanzaniaPhone(data.phone);

  const request = await prisma.ownerRequest.upsert({
    where: { userId: req.user.id },
    create: {
      userId: req.user.id,
      fullName: data.fullName,
      phone: normalizedPhone,
      idType: data.idType,
      idNumber: data.idNumber,
      businessName: data.businessName,
      reason: data.reason,
      status: 'PENDING',
    },
    update: {
      fullName: data.fullName,
      phone: normalizedPhone,
      idType: data.idType,
      idNumber: data.idNumber,
      businessName: data.businessName,
      reason: data.reason,
      status: 'PENDING',
      adminNote: null,
      reviewedAt: null,
      reviewedBy: null,
    },
  });

  // Notify all admins
  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN' },
    select: { id: true },
  });

  if (admins.length > 0) {
    await prisma.notification.createMany({
      data: admins.map((a) => ({
        userId: a.id,
        type: 'SYSTEM',
        title: 'New owner request',
        message: `${data.fullName} has requested to become an owner`,
        link: '/dashboard/admin/verifications',
      })),
    });
  }

  res.status(201).json({
    success: true,
    message:
      'Request submitted. Our team will review your application within 24-48 hours.',
    data: { request },
  });
};

/**
 * GET /api/auth/owner-request
 * The current user's owner request, if any.
 */
export const getOwnerRequest = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const request = await prisma.ownerRequest.findUnique({
    where: { userId: req.user.id },
  });

  res.json({ success: true, data: { request } });
};