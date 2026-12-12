import { PaymentProvider } from '@prisma/client';
import { prisma } from '../../config/database';
import { azampayAdapter } from './azampayAdapter';
import { pesapalAdapter } from './pesapalAdapter';
import { CollectionRequest, CollectionResponse } from './types';

export const getEnabledPaymentProviders = async () => {
  return prisma.paymentProviderConfig.findMany({
    where: { isEnabled: true },
    orderBy: { sortOrder: 'asc' },
  });
};

export const getAllPaymentProviders = async () => {
  return prisma.paymentProviderConfig.findMany({
    orderBy: { sortOrder: 'asc' },
  });
};

export const initiateProviderCollection = async (
  provider: PaymentProvider,
  req: Omit<CollectionRequest, 'mode'>
): Promise<CollectionResponse> => {
  const cfg = await prisma.paymentProviderConfig.findUnique({
    where: { provider },
  });

  if (!cfg || !cfg.isEnabled) {
    return {
      provider,
      status: 'FAILED',
      message: `Payment provider ${provider} is currently disabled by administrator.`,
    };
  }

  const mode = cfg.mode === 'live' ? 'live' : 'sandbox';

  if (provider === 'AZAMPAY') {
    return azampayAdapter.initiateCollection({ ...req, mode });
  }

  if (provider === 'PESAPAL') {
    return pesapalAdapter.initiateCollection({ ...req, mode });
  }

  if (provider === 'CASH') {
    return {
      provider: 'CASH',
      status: 'PENDING',
      providerRef: `CASH_${req.externalId}`,
      message: 'Pay cash directly to the driver upon arrival.',
    };
  }

  return {
    provider,
    status: 'COMING_SOON',
    providerRef: `${provider}_SIM_${req.externalId}`,
    message: `${cfg.displayName} is configured as Coming Soon in ${mode} mode.`,
  };
};
