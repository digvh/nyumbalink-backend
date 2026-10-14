import { config, serviceStatus } from '../config';
import { AppError } from '../middleware/errorHandler';
import { logger } from '../utils/logger';

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

export interface StkPushParams {
  phone: string;       // +255XXXXXXXXX
  amount: number;      // TZS
  accountRef: string;  // e.g. booking id
  description: string;
}

export interface StkPushResult {
  merchantRequestId: string;
  checkoutRequestId: string;
  customerMessage: string;
}

export interface StkQueryResult {
  resultCode: string;
  resultDesc: string;
  // Present only on success
  mpesaReceiptNumber?: string;
}

// ------------------------------------------------------------------
// Daraja base URL
// ------------------------------------------------------------------

const darajaBaseUrl = (): string =>
  config.mpesa.env === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';

const assertConfigured = (): void => {
  if (!serviceStatus.mpesa) {
    throw new AppError(
      'M-Pesa payments are coming soon. Please check back later.',
      503
    );
  }
};

// ------------------------------------------------------------------
// OAuth token (cached in memory for its lifetime)
// ------------------------------------------------------------------

let cachedToken: { value: string; expiresAt: number } | null = null;

const getAccessToken = async (): Promise<string> => {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.value;
  }

  const auth = Buffer.from(
    `${config.mpesa.consumerKey}:${config.mpesa.consumerSecret}`
  ).toString('base64');

  const res = await fetch(
    `${darajaBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${auth}` } }
  );

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    logger.error(`Daraja OAuth failed: ${res.status} ${body}`);
    throw new AppError('Could not authenticate with M-Pesa', 502);
  }

  const json = (await res.json()) as { access_token: string; expires_in: string };
  cachedToken = {
    value: json.access_token,
    expiresAt: Date.now() + Number(json.expires_in) * 1000,
  };
  return cachedToken.value;
};

// ------------------------------------------------------------------
// Timestamp helper — YYYYMMDDHHmmss in local Nairobi time
// ------------------------------------------------------------------

const darajaTimestamp = (): string => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    d.getFullYear().toString() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
};

const darajaPassword = (timestamp: string): string =>
  Buffer.from(
    `${config.mpesa.shortcode}${config.mpesa.passkey}${timestamp}`
  ).toString('base64');

// Phone normalization for Daraja: needs 2547XXXXXXXX (no +)
const toDarajaPhone = (phone: string): string =>
  phone.replace(/^\+/, '').replace(/^0/, '254').replace(/^255/, '255');

// ------------------------------------------------------------------
// STK Push
// ------------------------------------------------------------------

export const initiateStkPush = async (
  params: StkPushParams
): Promise<StkPushResult> => {
  assertConfigured();

  const token = await getAccessToken();
  const timestamp = darajaTimestamp();
  const password = darajaPassword(timestamp);

  const body = {
    BusinessShortCode: config.mpesa.shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: 'CustomerPayBillOnline',
    Amount: Math.round(params.amount),
    PartyA: toDarajaPhone(params.phone),
    PartyB: config.mpesa.shortcode,
    PhoneNumber: toDarajaPhone(params.phone),
    CallBackURL: config.mpesa.callbackUrl,
    AccountReference: params.accountRef.slice(0, 12),
    TransactionDesc: params.description.slice(0, 100),
  };

  const res = await fetch(`${darajaBaseUrl()}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const json = (await res.json()) as {
    MerchantRequestID?: string;
    CheckoutRequestID?: string;
    ResponseCode?: string;
    ResponseDescription?: string;
    CustomerMessage?: string;
    errorMessage?: string;
  };

  if (!res.ok || !json.CheckoutRequestID) {
    logger.error(`Daraja STK Push failed: ${res.status} ${JSON.stringify(json)}`);
    throw new AppError(
      json.errorMessage ?? json.ResponseDescription ?? 'M-Pesa request failed',
      502
    );
  }

  return {
    merchantRequestId: json.MerchantRequestID ?? '',
    checkoutRequestId: json.CheckoutRequestID,
    customerMessage: json.CustomerMessage ?? 'STK Push sent',
  };
};

// ------------------------------------------------------------------
// Query an STK Push status (used to reconcile missed callbacks)
// ------------------------------------------------------------------

export const queryStkStatus = async (
  checkoutRequestId: string
): Promise<StkQueryResult> => {
  assertConfigured();

  const token = await getAccessToken();
  const timestamp = darajaTimestamp();
  const password = darajaPassword(timestamp);

  const res = await fetch(`${darajaBaseUrl()}/mpesa/stkpushquery/v1/query`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      BusinessShortCode: config.mpesa.shortcode,
      Password: password,
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    }),
  });

  const json = (await res.json()) as {
    ResultCode?: string;
    ResultDesc?: string;
    errorMessage?: string;
  };

  if (!res.ok || json.ResultCode === undefined) {
    logger.error(`Daraja STK Query failed: ${res.status} ${JSON.stringify(json)}`);
    throw new AppError(
      json.errorMessage ?? json.ResultDesc ?? 'M-Pesa query failed',
      502
    );
  }

  return {
    resultCode: String(json.ResultCode),
    resultDesc: json.ResultDesc ?? '',
  };
};

// ------------------------------------------------------------------
// Parse Daraja callback body
// ------------------------------------------------------------------

export interface ParsedCallback {
  merchantRequestId: string;
  checkoutRequestId: string;
  resultCode: string;
  resultDesc: string;
  mpesaReceiptNumber?: string;
  amount?: number;
  phoneNumber?: string;
  transactionDate?: string;
}

export const parseCallback = (body: unknown): ParsedCallback | null => {
  const root = body as {
    Body?: {
      stkCallback?: {
        MerchantRequestID?: string;
        CheckoutRequestID?: string;
        ResultCode?: number;
        ResultDesc?: string;
        CallbackMetadata?: {
          Item?: Array<{ Name: string; Value?: string | number }>;
        };
      };
    };
  };

  const cb = root?.Body?.stkCallback;
  if (!cb || !cb.CheckoutRequestID) return null;

  const items = cb.CallbackMetadata?.Item ?? [];
  const findItem = (name: string) =>
    items.find((i) => i.Name === name)?.Value;

  return {
    merchantRequestId: cb.MerchantRequestID ?? '',
    checkoutRequestId: cb.CheckoutRequestID,
    resultCode: String(cb.ResultCode ?? ''),
    resultDesc: cb.ResultDesc ?? '',
    mpesaReceiptNumber:
      typeof findItem('MpesaReceiptNumber') === 'string'
        ? (findItem('MpesaReceiptNumber') as string)
        : undefined,
    amount:
      typeof findItem('Amount') === 'number'
        ? (findItem('Amount') as number)
        : undefined,
    phoneNumber:
      typeof findItem('PhoneNumber') === 'number'
        ? String(findItem('PhoneNumber'))
        : undefined,
    transactionDate:
      findItem('TransactionDate') !== undefined
        ? String(findItem('TransactionDate'))
        : undefined,
  };
};