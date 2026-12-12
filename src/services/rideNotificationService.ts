import { RideStatus } from '@prisma/client';
import { prisma } from '../config/database';
import { getIO } from '../utils/ioRegistry';
import { haversineMeters } from './routingService';

export const ARRIVAL_RADIUS_METERS = 80;

export async function notifyRiderRideUpdate(params: {
  rideId: string;
  riderId: string;
  status: RideStatus;
  title: string;
  message: string;
  extraPayload?: Record<string, unknown>;
}) {
  const link = `/rides?rideId=${params.rideId}`;

  const notification = await prisma.notification
    .create({
      data: {
        userId: params.riderId,
        type: 'SYSTEM',
        title: params.title,
        message: params.message,
        link,
      },
    })
    .catch(() => null);

  const io = getIO();
  if (io) {
    if (notification) {
      io.to(`user:${params.riderId}`).emit('notification:new', notification);
    }
    if (params.status === 'ARRIVED') {
      io.to(`user:${params.riderId}`)
        .to(`ride:${params.rideId}`)
        .emit('ride:arrived', {
          rideId: params.rideId,
          title: params.title,
          message: params.message,
          ...(params.extraPayload ?? {}),
        });
    }
  }
}

export async function checkDriverArrivalProximity(
  driverUserId: string,
  lat: number,
  lng: number
): Promise<void> {
  const activeRide = await prisma.ride.findFirst({
    where: {
      driverId: driverUserId,
      status: { in: ['ACCEPTED', 'DRIVER_ARRIVING'] },
    },
    include: {
      vehicle: true,
      vehicleType: true,
      driverUser: { select: { name: true, phone: true } },
    },
  });

  if (!activeRide) return;

  const io = getIO();
  io?.to(`ride:${activeRide.id}`).emit('ride:driver_location', {
    rideId: activeRide.id,
    lat,
    lng,
    updatedAt: new Date().toISOString(),
  });

  const dist = haversineMeters(lat, lng, activeRide.pickupLat, activeRide.pickupLng);
  if (dist <= ARRIVAL_RADIUS_METERS) {
    const updated = await prisma.ride.update({
      where: { id: activeRide.id },
      data: {
        status: 'ARRIVED',
        events: {
          create: {
            status: 'ARRIVED',
            note: `Driver arrived within ${dist}m of pickup`,
          },
        },
      },
      include: {
        vehicleType: true,
        vehicle: true,
        driverUser: {
          select: {
            id: true,
            name: true,
            phone: true,
            avatarUrl: true,
            driverProfile: {
              select: {
                id: true,
                fullName: true,
                ratingAvg: true,
                totalRides: true,
                currentLat: true,
                currentLng: true,
              },
            },
          },
        },
      },
    });

    io?.to(`user:${activeRide.riderId}`)
      .to(`ride:${activeRide.id}`)
      .emit('ride:status', {
        ride: {
          ...updated,
          estimatedFare: Number(updated.estimatedFare),
          finalFare: updated.finalFare != null ? Number(updated.finalFare) : null,
        },
      });

    const driverName = activeRide.driverUser?.name ?? 'Your driver';
    const plate = activeRide.vehicle?.plateNumber
      ? ` (${activeRide.vehicle.makeModel} • ${activeRide.vehicle.plateNumber})`
      : '';

    await notifyRiderRideUpdate({
      rideId: activeRide.id,
      riderId: activeRide.riderId,
      status: 'ARRIVED',
      title: 'Your driver has arrived!',
      message: `${driverName}${plate} is waiting at ${activeRide.pickupAddress}. Share Start PIN: ${activeRide.startPin}`,
      extraPayload: { startPin: activeRide.startPin },
    });
  }
}
