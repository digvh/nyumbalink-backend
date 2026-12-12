import { Router } from 'express';
import {
  createListing,
  listListings,
  myListings,
  getListing,
  updateListing,
  deleteListing,
} from '../controllers/listingController';
import {
  uploadListingPhotos,
  deleteListingPhoto,
  reorderListingPhotos,
} from '../controllers/photoController';
import { listingAvailability } from '../controllers/bookingController';
import {
  listListingUnits,
  createListingUnit,
  generateBuildingLayout,
  updateListingUnit,
  deleteListingUnit,
} from '../controllers/unitController';
import { listListingReviews } from '../controllers/reviewController';
import { asyncHandler } from '../middleware/errorHandler';
import { validate } from '../middleware/validate';
import { requireAuth, requireRole } from '../middleware/auth';
import { uploadPhotos } from '../middleware/upload';
import {
  createListingSchema,
  updateListingSchema,
} from '../validators/listingValidators';

export const listingRouter = Router();

// IMPORTANT: /my must come BEFORE /:id
listingRouter.get('/my', requireAuth, asyncHandler(myListings));

listingRouter.get('/', asyncHandler(listListings));

listingRouter.post(
  '/',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  validate(createListingSchema),
  asyncHandler(createListing)
);

listingRouter.get('/:id', asyncHandler(getListing));

listingRouter.get('/:id/availability', asyncHandler(listingAvailability));

listingRouter.get('/:id/reviews', asyncHandler(listListingReviews));

listingRouter.put(
  '/:id',
  requireAuth,
  validate(updateListingSchema),
  asyncHandler(updateListing)
);

listingRouter.delete('/:id', requireAuth, asyncHandler(deleteListing));

// ----- Photo routes -----
listingRouter.post(
  '/:id/photos',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  uploadPhotos,
  asyncHandler(uploadListingPhotos)
);

listingRouter.delete(
  '/:id/photos/:photoId',
  requireAuth,
  asyncHandler(deleteListingPhoto)
);

listingRouter.put(
  '/:id/photos/reorder',
  requireAuth,
  asyncHandler(reorderListingPhotos)
);

// ----- 3D Building Units (Floors & Rooms) -----
listingRouter.get('/:id/units', asyncHandler(listListingUnits));
listingRouter.post(
  '/:id/units',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(createListingUnit)
);
listingRouter.post(
  '/:id/units/generate',
  requireAuth,
  requireRole('OWNER', 'ADMIN'),
  asyncHandler(generateBuildingLayout)
);
listingRouter.put('/units/:unitId', requireAuth, asyncHandler(updateListingUnit));
listingRouter.delete('/units/:unitId', requireAuth, asyncHandler(deleteListingUnit));