import { Router } from 'express';
import { serviceStatus, storageMode } from '../config';

export const serviceStatusRouter = Router();

/**
 * GET /api/services
 * Reports which services are live.
 * Photo uploads are ALWAYS available: Cloudinary when configured, otherwise local disk.
 */
serviceStatusRouter.get('/', (_req, res) => {
  res.json({
    success: true,
    services: {
      photoUploads: {
        key: 'photoUploads',
        label: 'Photo Uploads',
        available: true,
        mode: storageMode,
        message:
          storageMode === 'cloudinary'
            ? 'Available via Cloudinary CDN'
            : 'Available via local storage (configure Cloudinary for production CDN)',
      },
      mpesa: {
        key: 'mpesa',
        label: 'M-Pesa Payments',
        available: serviceStatus.mpesa,
        message: serviceStatus.mpesa
          ? 'Available'
          : 'Coming soon — M-Pesa payments will be enabled shortly.',
      },
      sms: {
        key: 'sms',
        label: 'SMS Notifications',
        available: serviceStatus.sms,
        message: serviceStatus.sms
          ? 'Available'
          : 'Coming soon — SMS notifications will be enabled shortly.',
      },
    },
  });
});