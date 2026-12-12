// src/controllers/adminController.ts
import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';

// ------------------------------------------------------------------
// GET /api/admin/stats
// ------------------------------------------------------------------
export const getStats = async (_req: Request, res: Response): Promise<void> => {
  const [
    totalUsers,
    totalOwners,
    activeListings,
    totalBookings,
    pendingVerifications,
    openReports,
    revenueAgg,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { role: 'OWNER' } }),
    prisma.listing.count({ where: { isActive: true } }),
    prisma.booking.count(),
    prisma.ownerRequest.count({ where: { status: 'PENDING' } }),
    prisma.report.count({ where: { status: 'OPEN' } }),
    prisma.payment.aggregate({
      where: { status: 'SUCCESS' },
      _sum: { amount: true },
    }),
  ]);

  const totalRevenue = Number(revenueAgg._sum.amount ?? 0);
  const platformRevenue = Math.round(totalRevenue * 0.1);

  res.json({
    success: true,
    data: {
      totalUsers,
      totalOwners,
      activeListings,
      totalBookings,
      pendingVerifications,
      openReports,
      totalRevenue,
      platformRevenue,
      commissionRate: 0.1,
    },
  });
};

// ------------------------------------------------------------------
// GET /api/admin/owner-requests
// ------------------------------------------------------------------
export const listOwnerRequests = async (
  req: Request,
  res: Response
): Promise<void> => {
  const status = String(req.query.status ?? 'PENDING');
  const where = status === 'ALL' ? {} : { status };

  const requests = await prisma.ownerRequest.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          avatarUrl: true,
          role: true,
          createdAt: true,
        },
      },
    },
  });

  res.json({
    success: true,
    data: { requests },
  });
};

// ------------------------------------------------------------------
// POST /api/admin/owner-requests/:id/approve
//
// IMPORTANT: This only promotes the applicant to OWNER if they are
// currently a GUEST. If they are already ADMIN or OWNER, their role
// is preserved — we never downgrade an admin.
//
// Also blocks approving your own request (defense in depth).
// ------------------------------------------------------------------
export const approveOwnerRequest = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const requestId = req.params.id;

  const request = await prisma.ownerRequest.findUnique({
    where: { id: requestId },
    include: {
      user: { select: { id: true, name: true, role: true } },
    },
  });

  if (!request) throw new AppError('Owner request not found', 404);
  if (request.status !== 'PENDING') {
    throw new AppError(`Request is already ${request.status}`, 400);
  }

  // Defense in depth — an admin must not approve their own request
  if (request.userId === req.user.id) {
    throw new AppError(
      'You cannot approve your own owner request. Ask another admin.',
      400
    );
  }

  await prisma.$transaction(async (tx) => {
    await tx.ownerRequest.update({
      where: { id: requestId },
      data: {
        status: 'APPROVED',
        reviewedAt: new Date(),
        reviewedBy: req.user!.id,
      },
    });

    // Only promote GUEST → OWNER. Never touch ADMIN or existing OWNER.
    await tx.user.updateMany({
      where: { id: request.userId, role: 'GUEST' },
      data: { role: 'OWNER' },
    });

    await tx.notification.create({
      data: {
        userId: request.userId,
        type: 'SYSTEM',
        title: 'Congratulations — you are now an owner!',
        message:
          'Your owner application was approved. You can now list properties on NyumbaLink.',
        link: '/dashboard/owner',
      },
    });
  });

  res.json({
    success: true,
    message: `${request.user.name ?? 'User'} is now an owner`,
  });
};

// ------------------------------------------------------------------
// POST /api/admin/owner-requests/:id/reject
// ------------------------------------------------------------------
export const rejectOwnerRequest = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const requestId = req.params.id;
  const { note } = req.body as { note?: string };

  if (!note || note.trim().length < 5) {
    throw new AppError('Please provide a reason (min 5 characters)', 400);
  }

  const request = await prisma.ownerRequest.findUnique({
    where: { id: requestId },
  });
  if (!request) throw new AppError('Owner request not found', 404);
  if (request.status !== 'PENDING') {
    throw new AppError(`Request is already ${request.status}`, 400);
  }

  await prisma.$transaction(async (tx) => {
    await tx.ownerRequest.update({
      where: { id: requestId },
      data: {
        status: 'REJECTED',
        adminNote: note.trim(),
        reviewedAt: new Date(),
        reviewedBy: req.user!.id,
      },
    });

    await tx.notification.create({
      data: {
        userId: request.userId,
        type: 'SYSTEM',
        title: 'Owner application update',
        message: `Your owner application was not approved. Reason: ${note.trim()}`,
        link: '/become-owner',
      },
    });
  });

  res.json({ success: true, message: 'Request rejected' });
};