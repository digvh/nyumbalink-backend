import type { ReminderChannel } from '@prisma/client';
import { prisma } from '../config/database';
import { config, serviceStatus } from '../config';
import { getIO } from '../utils/ioRegistry';
import { normalizeTanzaniaPhone } from '../utils/helpers';
import { logger } from '../utils/logger';

export interface DeliveryRequest {
  reminderId: string;
  ownerId: string;
  tenantId: string;
  guestUserId?: string | null;
  tenantName: string;
  tenantPhone: string;
  tenantEmail?: string | null;
  channel: ReminderChannel;
  subject?: string | null;
  messageBody: string;
}

export interface DeliveryResult {
  status: 'SENT' | 'DELIVERED' | 'FAILED';
  provider: string;
  providerRef?: string;
  errorMessage?: string;
  rawResponse?: unknown;
}

export type DeliveryAdapter = (req: DeliveryRequest) => Promise<DeliveryResult>;

const deliverInApp = async (req: DeliveryRequest): Promise<DeliveryResult> => {
  let targetUserId = req.guestUserId ?? null;

  if (!targetUserId && req.tenantPhone) {
    const normalized = normalizeTanzaniaPhone(req.tenantPhone);
    const matched = await prisma.user.findFirst({
      where: {
        OR: [
          { phone: normalized },
          ...(req.tenantEmail ? [{ email: req.tenantEmail.toLowerCase() }] : []),
        ],
      },
      select: { id: true },
    });
    targetUserId = matched?.id ?? null;
  }

  if (!targetUserId) {
    return {
      status: 'FAILED',
      provider: 'nyumbalink-inapp',
      errorMessage: 'Tenant does not have a linked NyumbaLink app account for in-app delivery.',
    };
  }

  const notification = await prisma.notification.create({
    data: {
      userId: targetUserId,
      type: 'PAYMENT',
      title: req.subject || 'Rent Reminder',
      message: req.messageBody,
      link: '/dashboard/guest/bookings',
    },
  });

  await prisma.message.create({
    data: {
      senderId: req.ownerId,
      receiverId: targetUserId,
      content: req.messageBody,
    },
  });

  const io = getIO();
  if (io) {
    io.to(`user:${targetUserId}`).emit('notification:new', { notification });
    io.to(`user:${targetUserId}`).emit('message:new', {
      senderId: req.ownerId,
      receiverId: targetUserId,
      content: req.messageBody,
      createdAt: new Date().toISOString(),
    });
  }

  return {
    status: 'DELIVERED',
    provider: 'nyumbalink-inapp',
    providerRef: notification.id,
    rawResponse: { notificationId: notification.id, targetUserId },
  };
};

const deliverSms = async (req: DeliveryRequest): Promise<DeliveryResult> => {
  if (!serviceStatus.sms || !config.africastalking.username || !config.africastalking.apiKey) {
    return {
      status: 'FAILED',
      provider: 'africastalking-sms',
      errorMessage: "SMS provider (Africa's Talking AT_USERNAME/AT_API_KEY) is not configured.",
    };
  }

  const phone = normalizeTanzaniaPhone(req.tenantPhone);
  const endpoint =
    config.africastalking.username === 'sandbox'
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';

  const body = new URLSearchParams({
    username: config.africastalking.username,
    to: phone,
    message: req.messageBody,
    ...(config.africastalking.senderId ? { from: config.africastalking.senderId } : {}),
  });

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        apiKey: config.africastalking.apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(12000),
    });

    const json = (await res.json()) as {
      SMSMessageData?: {
        Recipients?: Array<{ status?: string; statusCode?: number; messageId?: string }>;
      };
    };

    const recipient = json.SMSMessageData?.Recipients?.[0];
    const ok = res.ok && recipient && (recipient.statusCode === 101 || recipient.status === 'Success');
    if (!ok) {
      return {
        status: 'FAILED',
        provider: 'africastalking-sms',
        errorMessage: recipient?.status || `Africa's Talking rejected SMS (HTTP ${res.status})`,
        rawResponse: json,
      };
    }

    // Provider accepted message for dispatch — wait for DLR webhook to confirm DELIVERED
    return {
      status: 'SENT',
      provider: 'africastalking-sms',
      providerRef: recipient.messageId,
      rawResponse: json,
    };
  } catch (err) {
    return {
      status: 'FAILED',
      provider: 'africastalking-sms',
      errorMessage: err instanceof Error ? err.message : 'SMS request failed',
    };
  }
};

const deliverWhatsApp = async (req: DeliveryRequest): Promise<DeliveryResult> => {
  if (!serviceStatus.whatsapp || !config.whatsapp.accessToken || !config.whatsapp.phoneNumberId) {
    return {
      status: 'FAILED',
      provider: 'whatsapp-cloud',
      errorMessage: 'WhatsApp Business Cloud API (WHATSAPP_ACCESS_TOKEN/WHATSAPP_PHONE_NUMBER_ID) is not configured.',
    };
  }

  const digits = normalizeTanzaniaPhone(req.tenantPhone).replace(/\D/g, '');
  const url = `https://graph.facebook.com/v20.0/${config.whatsapp.phoneNumberId}/messages`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.whatsapp.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: digits,
        type: 'text',
        text: { preview_url: false, body: req.messageBody },
      }),
      signal: AbortSignal.timeout(12000),
    });

    const json = (await res.json()) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string };
    };

    if (!res.ok || !json.messages?.[0]?.id) {
      return {
        status: 'FAILED',
        provider: 'whatsapp-cloud',
        errorMessage: json.error?.message || `WhatsApp API error (HTTP ${res.status})`,
        rawResponse: json,
      };
    }

    return {
      status: 'SENT',
      provider: 'whatsapp-cloud',
      providerRef: json.messages[0].id,
      rawResponse: json,
    };
  } catch (err) {
    return {
      status: 'FAILED',
      provider: 'whatsapp-cloud',
      errorMessage: err instanceof Error ? err.message : 'WhatsApp delivery request failed',
    };
  }
};

const deliverEmail = async (req: DeliveryRequest): Promise<DeliveryResult> => {
  if (!req.tenantEmail) {
    return {
      status: 'FAILED',
      provider: 'resend-email',
      errorMessage: 'Tenant email address is missing.',
    };
  }

  if (!serviceStatus.email || !config.email.resendApiKey) {
    return {
      status: 'FAILED',
      provider: 'resend-email',
      errorMessage: 'Email provider (RESEND_API_KEY) is not configured.',
    };
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.email.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.email.from,
        to: [req.tenantEmail],
        subject: req.subject || 'Rent Reminder — NyumbaLink',
        text: req.messageBody,
      }),
      signal: AbortSignal.timeout(12000),
    });

    const json = (await res.json()) as { id?: string; message?: string };
    if (!res.ok || !json.id) {
      return {
        status: 'FAILED',
        provider: 'resend-email',
        errorMessage: json.message || `Email API error (HTTP ${res.status})`,
        rawResponse: json,
      };
    }

    return {
      status: 'SENT',
      provider: 'resend-email',
      providerRef: json.id,
      rawResponse: json,
    };
  } catch (err) {
    return {
      status: 'FAILED',
      provider: 'resend-email',
      errorMessage: err instanceof Error ? err.message : 'Email delivery request failed',
    };
  }
};

export const defaultDeliveryAdapter: DeliveryAdapter = async (req) => {
  switch (req.channel) {
    case 'IN_APP':
      return deliverInApp(req);
    case 'SMS':
      return deliverSms(req);
    case 'WHATSAPP':
      return deliverWhatsApp(req);
    case 'EMAIL':
      return deliverEmail(req);
    default:
      logger.warn(`Unsupported reminder channel: ${String(req.channel)}`);
      return {
        status: 'FAILED',
        provider: 'unknown',
        errorMessage: `Unsupported channel: ${String(req.channel)}`,
      };
  }
};
