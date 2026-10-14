import { Request, Response } from 'express';
import { prisma } from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { uploadImage, deleteImage } from '../services/cloudinaryService';

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

const assertListingOwnership = async (listingId: string, userId: string, role: string) => {
  const listing = await prisma.listing.findUnique({ where: { id: listingId } });
  if (!listing) throw new AppError('Listing not found', 404);
  if (listing.ownerId !== userId && role !== 'ADMIN') {
    throw new AppError('You can only manage photos on your own listings', 403);
  }
  return listing;
};

// ------------------------------------------------------------------
// POST /api/listings/:id/photos
// ------------------------------------------------------------------
export const uploadListingPhotos = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const listingId = req.params.id;
  await assertListingOwnership(listingId, req.user.id, req.user.role);

  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) {
    throw new AppError('No files uploaded. Use field name "photos".', 400);
  }

  // Figure out the next order index
  const existingCount = await prisma.listingPhoto.count({ where: { listingId } });

  // Upload all files
  const uploads = await Promise.all(
    files.map((f) => uploadImage(f.buffer, f.originalname))
  );

  // Persist to DB
  const created = await prisma.$transaction(
    uploads.map((u, i) =>
      prisma.listingPhoto.create({
        data: {
          listingId,
          url: u.url,
          publicId: u.publicId,
          order: existingCount + i,
        },
      })
    )
  );

  res.status(201).json({
    success: true,
    message: `${created.length} photo(s) uploaded`,
    data: { photos: created },
  });
};

// ------------------------------------------------------------------
// DELETE /api/listings/:id/photos/:photoId
// ------------------------------------------------------------------
export const deleteListingPhoto = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const { id: listingId, photoId } = req.params;
  await assertListingOwnership(listingId, req.user.id, req.user.role);

  const photo = await prisma.listingPhoto.findUnique({ where: { id: photoId } });
  if (!photo || photo.listingId !== listingId) {
    throw new AppError('Photo not found', 404);
  }

  await prisma.listingPhoto.delete({ where: { id: photo.id } });

  // Best-effort delete from storage
  if (photo.publicId) {
    void deleteImage(photo.publicId).catch(() => undefined);
  }

  res.json({ success: true, message: 'Photo deleted' });
};

// ------------------------------------------------------------------
// PUT /api/listings/:id/photos/reorder
// Body: { photos: [{ id, order }] }
// ------------------------------------------------------------------
export const reorderListingPhotos = async (
  req: Request,
  res: Response
): Promise<void> => {
  if (!req.user) throw new AppError('Authentication required', 401);

  const listingId = req.params.id;
  await assertListingOwnership(listingId, req.user.id, req.user.role);

  const { photos } = req.body as { photos: Array<{ id: string; order: number }> };
  if (!Array.isArray(photos) || photos.length === 0) {
    throw new AppError('Body must contain a non-empty "photos" array', 400);
  }

  // Confirm all photos belong to this listing
  const ids = photos.map((p) => p.id);
  const existing = await prisma.listingPhoto.findMany({
    where: { id: { in: ids }, listingId },
    select: { id: true },
  });
  if (existing.length !== ids.length) {
    throw new AppError('One or more photos do not belong to this listing', 400);
  }

  await prisma.$transaction(
    photos.map((p) =>
      prisma.listingPhoto.update({
        where: { id: p.id },
        data: { order: p.order },
      })
    )
  );

  const updated = await prisma.listingPhoto.findMany({
    where: { listingId },
    orderBy: { order: 'asc' },
  });

  res.json({
    success: true,
    message: 'Photos reordered',
    data: { photos: updated },
  });
};