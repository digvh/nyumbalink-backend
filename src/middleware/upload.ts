import multer from 'multer';
import { Request } from 'express';
import { config } from '../config';
import { AppError } from './errorHandler';

const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

const fileFilter = (
  _req: Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
): void => {
  if (!ALLOWED_MIME.has(file.mimetype)) {
    cb(new AppError(`Unsupported file type: ${file.mimetype}`, 400));
    return;
  }
  cb(null, true);
};

/**
 * Multer with memory storage — buffers are then either written to disk
 * (local mode) or streamed to Cloudinary.
 */
export const uploadPhotos = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.upload.maxMb * 1024 * 1024,
    files: config.upload.maxFiles,
  },
  fileFilter,
}).array('photos', config.upload.maxFiles);