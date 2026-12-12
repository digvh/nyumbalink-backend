import { PaymentProvider } from '@prisma/client';

export interface CollectionRequest {
  amount: number;
  currency: 'TZS' | 'USD';
  phoneNumber: string;
  externalId: string;
  method?: string; // e.g. 'Mpesa' | 'TigoPesa' | 'AirtelMoney' | 'Halopesa' | 'Azampesa' | 'Visa'
  email?: string;
  callbackUrl?: string;
  description?: string;
  mode: 'sandbox' | 'live';
}

export interface CollectionResponse {
  provider: PaymentProvider;
  status: 'PENDING' | 'COMING_SOON' | 'FAILED';
  providerRef?: string;
  redirectUrl?: string;
  message: string;
  raw?: unknown;
}

export interface PaymentProviderAdapter {
  readonly provider: PaymentProvider;
  isConfigured(): boolean;
  initiateCollection(req: CollectionRequest): Promise<CollectionResponse>;
}
