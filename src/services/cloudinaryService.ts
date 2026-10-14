import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { v2 as cloudinary } from 'cloudinary';
import { config, serviceStatus, isProduction, storageMode } from '../config';
import { AppError } from '../middleware/errorHandler';
import { logger } from '../utils/logger';

export interface UploadResult {
  url: string;
  publicId: string; // "local:filename" when stored locally, otherwise Cloudinary public_id
}

if (serviceStatus.cloudinary) {
  cloudinary.config({
    cloud_name: config.cloudinary.cloudName,
    api_key: config.cloudinary.apiKey,
    api_secret: config.cloudinary.apiSecret,
    secure: true,
  });
  logger.info('📸 Photo storage: Cloudinary');
} else {
  logger.info('📸 Photo storage: local disk (uploads/) — Cloudinary not configured');
}

// ------------------------------------------------------------------
// Local storage helpers
// ------------------------------------------------------------------

const ensureLocalDir = async (): Promise<void> => {
  await fs.mkdir(config.upload.localDir, { recursive: true });
};

const safeExt = (originalName: string): string => {
  const ext = path.extname(originalName).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif'].includes(ext)) return ext;
  return '.jpg';
};

const uploadToLocal = async (
  buffer: Buffer,
  originalName: string
): Promise<UploadResult> => {
  await ensureLocalDir();
  const filename = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${safeExt(originalName)}`;
  const fullPath = path.join(config.upload.localDir, filename);
  await fs.writeFile(fullPath, buffer);

  const url = `${config.backendUrl}${config.upload.publicPath}/${filename}`;
  return { url, publicId: `local:${filename}` };
};

// ------------------------------------------------------------------
// Cloudinary helpers
// ------------------------------------------------------------------

const uploadToCloudinary = (buffer: Buffer): Promise<UploadResult> =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'nyumbalink/listings',
        resource_type: 'image',
        transformation: [{ quality: 'auto', fetch_format: 'auto' }],
      },
      (err, result) => {
        if (err || !result) {
          reject(err ?? new Error('Cloudinary upload failed'));
          return;
        }
        resolve({ url: result.secure_url, publicId: result.public_id });
      }
    );
    stream.end(buffer);
  });

// ------------------------------------------------------------------
// Public API
// ------------------------------------------------------------------

export const uploadImage = async (
  buffer: Buffer,
  originalName: string
): Promise<UploadResult> => {
  if (storageMode === 'cloudinary') {
    return uploadToCloudinary(buffer);
  }

  // Local mode — only allowed in development to avoid losing files in production
  if (isProduction) {
    throw new AppError(
      'Photo uploads are temporarily unavailable. Please try again later.',
      503
    );
  }

  return uploadToLocal(buffer, originalName);
};

export const deleteImage = async (publicId: string): Promise<void> => {
  if (publicId.startsWith('local:')) {
    const filename = publicId.slice('local:'.length);
    const fullPath = path.join(config.upload.localDir, filename);
    try {
      await fs.unlink(fullPath);
    } catch {
      // File already gone — ignore
    }
    return;
  }

  if (!serviceStatus.cloudinary) return;

  try {
    await cloudinary.uploader.destroy(publicId);
  } catch (err) {
    logger.warn(`Cloudinary delete failed for ${publicId}: ${(err as Error).message}`);
  }
};