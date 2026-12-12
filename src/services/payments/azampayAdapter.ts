import { config, serviceStatus } from '../../config';
import { logger } from '../../utils/logger';
import { CollectionRequest, CollectionResponse, PaymentProviderAdapter } from './types';

const AUTH_URLS = {
  sandbox: 'https://authenticator-sandbox.azampay.co.tz/AppRegistration/GenerateToken',
  live: 'https://authenticator.azampay.co.tz/AppRegistration/GenerateToken',
};

const MNO_CHECKOUT_URLS = {
  sandbox: 'https://sandbox.azampay.co.tz/azampay/mno/checkout',
  live: 'https://checkout.azampay.co.tz/azampay/mno/checkout',
};

const normalizeAzamProvider = (method?: string): string => {
  const m = (method ?? 'Mpesa').toLowerCase();
  if (m.includes('tigo') || m.includes('mixx')) return 'Tigo';
  if (m.includes('airtel')) return 'Airtel';
  if (m.includes('halo')) return 'Halopesa';
  if (m.includes('azam')) return 'Azampesa';
  return 'Mpesa';
};

const formatMsisdn = (phone: string): string => {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('255')) return digits;
  if (digits.startsWith('0')) return `255${digits.slice(1)}`;
  if (digits.length === 9) return `255${digits}`;
  return digits;
};

export const azampayAdapter: PaymentProviderAdapter = {
  provider: 'AZAMPAY',

  isConfigured(): boolean {
    return serviceStatus.azampay;
  },

  async initiateCollection(req: CollectionRequest): Promise<CollectionResponse> {
    if (!serviceStatus.azampay) {
      logger.info(`[AzamPay] Not configured yet — returning sandbox/coming-soon prompt for ${req.externalId}`);
      return {
        provider: 'AZAMPAY',
        status: 'COMING_SOON',
        providerRef: `AZAM_SIM_${req.externalId}`,
        message:
          'AzamPay API credentials are not configured yet. Add AZAMPAY_APP_NAME, AZAMPAY_CLIENT_ID, and AZAMPAY_CLIENT_SECRET to go live.',
      };
    }

    const mode = req.mode === 'live' ? 'live' : 'sandbox';
    const tokenRes = await fetch(AUTH_URLS[mode], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appName: config.azampay.appName,
        clientId: config.azampay.clientId,
        clientSecret: config.azampay.clientSecret,
      }),
    });

    if (!tokenRes.ok) {
      const txt = await tokenRes.text();
      logger.error('AzamPay token error:', txt);
      return {
        provider: 'AZAMPAY',
        status: 'FAILED',
        message: 'Could not authenticate with AzamPay',
      };
    }

    const tokenJson = (await tokenRes.json()) as {
      data?: { accessToken?: string };
      accessToken?: string;
    };
    const accessToken = tokenJson.data?.accessToken ?? tokenJson.accessToken;
    if (!accessToken) {
      return {
        provider: 'AZAMPAY',
        status: 'FAILED',
        message: 'AzamPay token missing in response',
      };
    }

    const checkoutRes = await fetch(MNO_CHECKOUT_URLS[mode], {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        accountNumber: formatMsisdn(req.phoneNumber),
        amount: String(Math.round(req.amount)),
        currency: req.currency,
        externalId: req.externalId,
        provider: normalizeAzamProvider(req.method),
      }),
    });

    const checkoutJson = (await checkoutRes.json().catch(() => ({}))) as {
      transactionId?: string;
      message?: string;
      success?: boolean;
    };

    if (!checkoutRes.ok) {
      return {
        provider: 'AZAMPAY',
        status: 'FAILED',
        message: checkoutJson.message ?? 'AzamPay checkout request failed',
        raw: checkoutJson,
      };
    }

    return {
      provider: 'AZAMPAY',
      status: 'PENDING',
      providerRef: checkoutJson.transactionId ?? req.externalId,
      message:
        checkoutJson.message ??
        'Payment prompt sent to your phone. Enter your mobile money PIN to confirm.',
      raw: checkoutJson,
    };
  },
};
