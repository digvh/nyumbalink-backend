import { Router } from 'express';
import {
  searchListings,
  nearbyListings,
  regionStats,
  categoryStats,
} from '../controllers/searchController';
import { asyncHandler } from '../middleware/errorHandler';

export const searchRouter = Router();

// Order matters — specific paths first
searchRouter.get('/nearby', asyncHandler(nearbyListings));
searchRouter.get('/regions', asyncHandler(regionStats));
searchRouter.get('/categories', asyncHandler(categoryStats));
searchRouter.get('/', asyncHandler(searchListings));