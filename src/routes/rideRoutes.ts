import { Router } from 'express';
import {
  listPublicVehicleTypes,
  getDriverAvailability,
  estimateRide,
  createRide,
  myRides,
  availableRidesForDriver,
  driverRides,
  getRideDetail,
  acceptRide,
  updateRideStatus,
  payForRide,
  cancelRide,
  rateRide,
} from '../controllers/rideController';
import { asyncHandler } from '../middleware/errorHandler';
import { requireAuth } from '../middleware/auth';

export const rideRouter = Router();

// Public fare estimator & vehicle types so guests and tourists can preview prices
rideRouter.get('/vehicle-types', asyncHandler(listPublicVehicleTypes));
rideRouter.get('/availability', asyncHandler(getDriverAvailability));
rideRouter.post('/estimate', asyncHandler(estimateRide));

// Protected rider & driver routes
rideRouter.use(requireAuth);

rideRouter.post('/', asyncHandler(createRide));
rideRouter.get('/my', asyncHandler(myRides));
rideRouter.get('/available', asyncHandler(availableRidesForDriver));
rideRouter.get('/driver', asyncHandler(driverRides));
rideRouter.get('/:id', asyncHandler(getRideDetail));
rideRouter.put('/:id/accept', asyncHandler(acceptRide));
rideRouter.put('/:id/status', asyncHandler(updateRideStatus));
rideRouter.post('/:id/pay', asyncHandler(payForRide));
rideRouter.put('/:id/cancel', asyncHandler(cancelRide));
rideRouter.post('/:id/rate', asyncHandler(rateRide));
