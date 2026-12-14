import { config, serviceStatus } from '../../config';
import { logger } from '../../utils/logger';
import { CollectionRequest, CollectionResponse, PaymentProviderAdapter } from './types';

const PESAPAL_BASE_URLS = {
  sandbox: 'https://cybqa.pesapal.com/pesapalv3',
  live: 'https://pay.pesapal.com/v3',
};

export const pesapalAdapter: PaymentProviderAdapter = {
  provider: 'PESAPAL',

  isConfigured(): boolean {
    return serviceStatus.pesapal;
  },

  async initiateCollection(req: CollectionRequest): Promise<CollectionResponse> {
    if (!serviceStatus.pesapal) {
      logger.info(`[Pesapal] Keys not configured — returning Coming Soon/Sandbox info for ${req.externalId}`);
      return {
        provider: 'PESAPAL',
        status: 'COMING_SOON',
        providerRef: `PESAPAL_SIM_${req.externalId}`,
        message:
          'Pesapal International Card (Visa/Mastercard) keys are not configured yet. Add PESAPAL_CONSUMER_KEY and PESAPAL_CONSUMER_SECRET to enable live Visa/Mastercard checkout.',
      };
    }

    const mode = req.mode === 'live' ? 'live' : 'sandbox';
    const baseUrl = PESAPAL_BASE_URLS[mode];

    // 1. Obtain Pesapal OAuth Bearer token
    const tokenRes = await fetch(`${baseUrl}/api/Auth/RequestToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        consumer_key: config.pesapal.consumerKey,
        consumer_secret: config.pesapal.consumerSecret,
      }),
    });

    if (!tokenRes.ok) {
      const txt = await tokenRes.text();
      logger.error('Pesapal RequestToken failed:', txt);
      return {
        provider: 'PESAPAL',
        status: 'FAILED',
        message: 'Could not authenticate with Pesapal',
      };
    }

    const tokenJson = (await tokenRes.json()) as { token?: string };
    if (!tokenJson.token) {
      return {
        provider: 'PESAPAL',
        status: 'FAILED',
        message: 'Pesapal auth token missing in response',
      };
    }

    // 2. Ensure notification_id (IPN URL)
    let ipnId = config.pesapal.ipnId;
    if (!ipnId) {
      const ipnRes = await fetch(`${baseUrl}/api/URLSetup/RegisterIPN`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${tokenJson.token}`,
        },
        body: JSON.stringify({
          url: `${config.backendUrl}/api/payments/pesapal-ipn`,
          ipn_notification_type: 'GET',
        }),
      });
      if (ipnRes.ok) {
        const ipnJson = (await ipnRes.json()) as { ipn_id?: string };
        ipnId = ipnJson.ipn_id;
      }
    }

    // 3. SubmitOrderRequest for hosted Visa / Mastercard checkout
    const callbackUrl =
      req.callbackUrl ??
      config.pesapal.callbackUrl ??
      `${config.frontendUrl}/rides`;

    const orderRes = await fetch(`${baseUrl}/api/Transactions/SubmitOrderRequest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${tokenJson.token}`,
      },
      body: JSON.stringify({
        id: req.externalId,
        currency: req.currency,
        amount: Number(req.amount.toFixed(2)),
        description: req.description ?? 'NyumbaLink / NyumbaRide Payment',
        callback_url: callbackUrl,
        notification_id: ipnId,
        billing_address: {
          email_address: req.email || 'guest@nyumbalink.co.tz',
          phone_number: req.phoneNumber || undefined,
          country_code: 'TZ',
        },
      }),
    });

    const orderJson = (await orderRes.json().catch(() => ({}))) as {
      order_tracking_id?: string;
      redirect_url?: string;
      error?: { message?: string };
    };

    if (!orderRes.ok || !orderJson.redirect_url) {
      return {
        provider: 'PESAPAL',
        status: 'FAILED',
        message: orderJson.error?.message || 'Pesapal card checkout failed to initialize',
        raw: orderJson,
      };
    }

    return {
      provider: 'PESAPAL',
      status: 'PENDING',
      providerRef: orderJson.order_tracking_id,
      redirectUrl: orderJson.redirect_url,
      message: 'Pesapal Visa/Mastercard checkout is ready — complete payment in the opened window.',
      raw: orderJson,
    };
  },
};

export const verifyPesapalTransaction = async (
  orderTrackingId: string,
  mode: 'sandbox' | 'live' = 'sandbox'
): Promise<{
  verified: boolean;
  completed: boolean;
  amount?: number;
  currency?: string;
  merchantReference?: string;
  paymentMethod?: string;
  confirmationCode?: string;
  statusDescription?: string;
}> => {
  if (!serviceStatus.pesapal) {
    return { verified: false, completed: false, statusDescription: 'Pesapal keys not configured' };
  }
  const baseUrl = PESAPAL_BASE_URLS[mode];
  const tokenRes = await fetch(`${baseUrl}/api/Auth/RequestToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      consumer_key: config.pesapal.consumerKey,
      consumer_secret: config.pesapal.consumerSecret,
    }),
  });
  if (!tokenRes.ok) return { verified: false, completed: false };
  const tokenJson = (await tokenRes.json()) as { token?: string };
  if (!tokenJson.token) return { verified: false, completed: false };

  const statusRes = await fetch(
    `${baseUrl}/api/Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(orderTrackingId)}`,
    {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${tokenJson.token}`,
      },
    }
  );
  if (!statusRes.ok) return { verified: false, completed: false };

  const data = (await statusRes.json()) as {
    status_code?: number;
    payment_status_description?: string;
    amount?: number;
    currency?: string;
    merchant_reference?: string;
    payment_method?: string;
    confirmation_code?: string;
  };
  const desc = (data.payment_status_description ?? '').toLowerCase();
  const completed = data.status_code === 1 || desc === 'completed';

  return {
    verified: true,
    completed,
    amount: data.amount,
    currency: data.currency,
    merchantReference: data.merchant_reference,
    paymentMethod: data.payment_method,
    confirmationCode: data.confirmation_code,
    statusDescription: data.payment_status_description,
  };
};
