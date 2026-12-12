// src/controllers/adminController.ts
import { Request, Response } from 'express';
import { Prisma, Role, VerificationStatus } from '@prisma/client';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { resolveCommissionRate } from '../services/ridePricingService';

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
    pendingDrivers,
    openReports,
    totalRides,
    revenueAgg,
    rideRevenueAgg,
    bookingCommRate,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { role: 'OWNER' } }),
    prisma.listing.count({ where: { isActive: true } }),
    prisma.booking.count(),
    prisma.ownerRequest.count({ where: { status: 'PENDING' } }),
    prisma.driver.count({ where: { status: 'PENDING' } }),
    prisma.report.count({ where: { status: 'OPEN' } }),
    prisma.ride.count(),
    prisma.payment.aggregate({
      where: { status: 'SUCCESS' },
      _sum: { amount: true },
    }),
    prisma.ride.aggregate({
      where: { status: { in: ['COMPLETED', 'PAID'] } },
      _sum: { finalFare: true, commissionAmount: true },
    }),
    resolveCommissionRate({ target: 'BOOKING' }),
  ]);

  const totalRevenue = Number(revenueAgg._sum.amount ?? 0);
  const commissionRate = bookingCommRate / 100;
  const bookingPlatformRevenue = Math.round(totalRevenue * commissionRate);
  const rideCommissionRevenue = Number(rideRevenueAgg._sum.commissionAmount ?? 0);

  res.json({
    success: true,
    data: {
      totalUsers,
      totalOwners,
      activeListings,
      totalBookings,
      pendingVerifications,
      pendingDrivers,
      openReports,
      totalRides,
      totalRevenue,
      rideRevenue: Number(rideRevenueAgg._sum.finalFare ?? 0),
      platformRevenue: bookingPlatformRevenue + rideCommissionRevenue,
      commissionRate,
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

// ------------------------------------------------------------------
// Users Management
// ------------------------------------------------------------------
export const listUsersAdmin = async (req: Request, res: Response): Promise<void> => {
  const q = String(req.query.q ?? '').trim();
  const role = req.query.role ? String(req.query.role) : undefined;

  const where: Prisma.UserWhereInput = {
    ...(role && role !== 'ALL' ? { role: role as Role } : {}),
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
            { phone: { contains: q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const users = await prisma.user.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      isActive: true,
      phoneVerified: true,
      emailVerified: true,
      idVerificationStatus: true,
      createdAt: true,
      _count: { select: { listings: true, bookings: true, ridesAsRider: true } },
    },
  });

  res.json({ success: true, data: { users } });
};

export const updateUserAdmin = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);
  const targetId = req.params.id;
  const { isActive, role, idVerificationStatus } = req.body as {
    isActive?: boolean;
    role?: Role;
    idVerificationStatus?: VerificationStatus;
  };

  const target = await prisma.user.findUnique({ where: { id: targetId } });
  if (!target) throw new AppError('User not found', 404);

  if (target.id === req.user.id && (isActive === false || (role && role !== target.role))) {
    throw new AppError('You cannot deactivate or demote your own account', 400);
  }
  if (target.role === 'SUPER_ADMIN' && req.user.role !== 'SUPER_ADMIN') {
    throw new AppError('Only a Super Admin can modify a Super Admin account', 403);
  }
  if (role === 'SUPER_ADMIN' && req.user.role !== 'SUPER_ADMIN') {
    throw new AppError('Only a Super Admin can assign the SUPER_ADMIN role', 403);
  }

  const updated = await prisma.user.update({
    where: { id: targetId },
    data: {
      ...(isActive !== undefined && { isActive }),
      ...(role !== undefined && { role }),
      ...(idVerificationStatus !== undefined && { idVerificationStatus }),
    },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      isActive: true,
      idVerificationStatus: true,
    },
  });

  res.json({ success: true, message: 'User updated', data: { user: updated } });
};

// ------------------------------------------------------------------
// Listings Moderation
// ------------------------------------------------------------------
export const listListingsAdmin = async (req: Request, res: Response): Promise<void> => {
  const q = String(req.query.q ?? '').trim();
  const status = String(req.query.status ?? 'ALL');

  const where: Prisma.ListingWhereInput = {
    ...(status === 'ACTIVE' ? { isActive: true } : {}),
    ...(status === 'INACTIVE' ? { isActive: false } : {}),
    ...(status === 'UNVERIFIED' ? { isVerified: false } : {}),
    ...(q
      ? {
          OR: [
            { title: { contains: q, mode: 'insensitive' } },
            { city: { contains: q, mode: 'insensitive' } },
            { region: { contains: q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const listings = await prisma.listing.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: {
      owner: { select: { id: true, name: true, phone: true, email: true } },
      photos: { orderBy: { order: 'asc' }, take: 1 },
      _count: { select: { units: true, bookings: true, reports: true } },
    },
  });

  res.json({
    success: true,
    data: {
      listings: listings.map((l) => ({ ...l, price: Number(l.price) })),
    },
  });
};

export const moderateListingAdmin = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { isActive, isVerified } = req.body as {
    isActive?: boolean;
    isVerified?: boolean;
  };

  const existing = await prisma.listing.findUnique({ where: { id } });
  if (!existing) throw new AppError('Listing not found', 404);

  const updated = await prisma.listing.update({
    where: { id },
    data: {
      ...(isActive !== undefined && { isActive }),
      ...(isVerified !== undefined && { isVerified }),
    },
  });

  res.json({
    success: true,
    message: 'Listing moderation updated',
    data: { listing: { ...updated, price: Number(updated.price) } },
  });
};

export const deleteListingAdmin = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const existing = await prisma.listing.findUnique({ where: { id } });
  if (!existing) throw new AppError('Listing not found', 404);

  await prisma.listing.delete({ where: { id } });
  res.json({ success: true, message: 'Listing deleted by admin' });
};

// ------------------------------------------------------------------
// Reports Moderation
// ------------------------------------------------------------------
export const listReportsAdmin = async (req: Request, res: Response): Promise<void> => {
  const status = String(req.query.status ?? 'ALL');
  const where = status === 'ALL' ? {} : { status };

  const reports = await prisma.report.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: {
      reporter: { select: { id: true, name: true, phone: true, email: true } },
      listing: { select: { id: true, title: true, city: true, isActive: true } },
    },
  });

  res.json({ success: true, data: { reports } });
};

export const updateReportAdmin = async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { status, deactivateListing } = req.body as {
    status: 'OPEN' | 'REVIEWING' | 'RESOLVED' | 'DISMISSED';
    deactivateListing?: boolean;
  };

  const report = await prisma.report.findUnique({ where: { id } });
  if (!report) throw new AppError('Report not found', 404);

  const updated = await prisma.$transaction(async (tx) => {
    const r = await tx.report.update({
      where: { id },
      data: { status },
    });
    if (deactivateListing && report.listingId) {
      await tx.listing.update({
        where: { id: report.listingId },
        data: { isActive: false },
      });
    }
    return r;
  });

  res.json({ success: true, message: `Report marked ${status}`, data: { report: updated } });
};

// ------------------------------------------------------------------
// Bookings & Revenue Overview
// ------------------------------------------------------------------
export const getRevenueAdmin = async (_req: Request, res: Response): Promise<void> => {
  const [recentBookings, recentRides, paymentAgg, rideAgg, bookingCommRate] =
    await Promise.all([
      prisma.booking.findMany({
        orderBy: { createdAt: 'desc' },
        take: 30,
        include: {
          listing: { select: { id: true, title: true, city: true } },
          guest: { select: { id: true, name: true, phone: true } },
          payment: true,
        },
      }),
      prisma.ride.findMany({
        orderBy: { requestedAt: 'desc' },
        take: 30,
        include: {
          vehicleType: { select: { name: true } },
          rider: { select: { id: true, name: true } },
          driverUser: { select: { id: true, name: true } },
        },
      }),
      prisma.payment.aggregate({
        where: { status: 'SUCCESS' },
        _sum: { amount: true },
      }),
      prisma.ride.aggregate({
        where: { status: { in: ['COMPLETED', 'PAID'] } },
        _sum: { finalFare: true, commissionAmount: true, driverEarning: true },
      }),
      resolveCommissionRate({ target: 'BOOKING' }),
    ]);

  const bookingGross = Number(paymentAgg._sum.amount ?? 0);
  const bookingCommission = Math.round((bookingGross * bookingCommRate) / 100);
  const rideGross = Number(rideAgg._sum.finalFare ?? 0);
  const rideCommission = Number(rideAgg._sum.commissionAmount ?? 0);

  res.json({
    success: true,
    data: {
      summary: {
        bookingGrossTzs: bookingGross,
        bookingCommissionRate: bookingCommRate,
        bookingCommissionTzs: bookingCommission,
        rideGrossTzs: rideGross,
        rideCommissionTzs: rideCommission,
        driverPayoutsTzs: Number(rideAgg._sum.driverEarning ?? 0),
        totalPlatformRevenueTzs: bookingCommission + rideCommission,
      },
      recentBookings: recentBookings.map((b) => ({
        ...b,
        totalPrice: Number(b.totalPrice),
        payment: b.payment ? { ...b.payment, amount: Number(b.payment.amount) } : null,
      })),
      recentRides: recentRides.map((r) => ({
        ...r,
        estimatedFare: Number(r.estimatedFare),
        finalFare: r.finalFare ? Number(r.finalFare) : null,
        commissionAmount: r.commissionAmount ? Number(r.commissionAmount) : null,
      })),
    },
  });
};