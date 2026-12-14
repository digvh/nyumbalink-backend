import { Router } from 'express';
import {
  searchListings,
  nearbyListings,
  regionStats,
  categoryStats,
  geocodeLocation,
  reverseGeocodeLocation,
  placeSuggestions,
  publicPlatformStats,
} from '../controllers/searchController';
import { asyncHandler } from '../middleware/errorHandler';

export const searchRouter = Router();

// Order matters — specific paths first
searchRouter.get('/stats', asyncHandler(publicPlatformStats));
searchRouter.get('/places', asyncHandler(placeSuggestions));
searchRouter.get('/geocode', asyncHandler(geocodeLocation));
searchRouter.get('/reverse-geocode', asyncHandler(reverseGeocodeLocation));
searchRouter.get('/nearby', asyncHandler(nearbyListings));
searchRouter.get('/regions', asyncHandler(regionStats));
searchRouter.get('/categories', asyncHandler(categoryStats));
searchRouter.get('/', asyncHandler(searchListings));