import type { ReminderTone } from '@prisma/client';
import { config } from '../config';
import { formatHumanRentDate } from './rentDateUtils';

export interface RentReminderMessageContext {
  tenantName: string;
  propertyName: string;
  unitLabel?: string | null;
  expirationDate: Date;
  timezone: string;
  rentAmount: number;
  outstandingBalance?: number;
  currency: string;
  offsetDays: number;
  language: string; // 'en' | 'sw' | other ISO code / language name
  tone: ReminderTone;
  ownerName?: string | null;
  ownerPhone?: string | null;
  customTemplateEn?: string | null;
  customTemplateSw?: string | null;
}

const callGeminiReminder = async (
  systemPrompt: string,
  userPrompt: string
): Promise<string | null> => {
  if (!config.gemini.apiKey) return null;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${config.gemini.model}:generateContent?key=${encodeURIComponent(
        config.gemini.apiKey
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { temperature: 0.4 },
        }),
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join(' ')
      .trim();
    return text && text.length > 0 ? text : null;
  } catch {
    return null;
  }
};

const applyCustomTemplate = (
  template: string,
  ctx: RentReminderMessageContext,
  formattedDate: string,
  amountDue: number
): string => {
  const unitPart = ctx.unitLabel ? ` (${ctx.unitLabel})` : '';
  return template
    .replace(/\{tenantName\}/gi, ctx.tenantName)
    .replace(/\{propertyName\}/gi, ctx.propertyName)
    .replace(/\{unitLabel\}/gi, ctx.unitLabel ?? '')
    .replace(/\{unitPart\}/gi, unitPart)
    .replace(/\{expirationDate\}/gi, formattedDate)
    .replace(/\{amount\}/gi, amountDue.toLocaleString())
    .replace(/\{currency\}/gi, ctx.currency)
    .replace(/\{ownerName\}/gi, ctx.ownerName ?? 'Property Management');
};

export const buildFallbackRentReminder = (
  ctx: RentReminderMessageContext
): { subject: string; messageBody: string } => {
  const isSw = ctx.language.toLowerCase().startsWith('sw');
  const formattedDate = formatHumanRentDate(ctx.expirationDate, ctx.language, ctx.timezone);
  const amountDue =
    ctx.outstandingBalance && ctx.outstandingBalance > 0
      ? ctx.outstandingBalance
      : ctx.rentAmount;
  const amountText = `${amountDue.toLocaleString()} ${ctx.currency}`;
  const unitEn = ctx.unitLabel ? ` for ${ctx.unitLabel}` : '';
  const unitSw = ctx.unitLabel ? ` ya ${ctx.unitLabel}` : '';
  const contactEn = ctx.ownerPhone ? ` For assistance, contact ${ctx.ownerPhone}.` : '';
  const contactSw = ctx.ownerPhone ? ` Kwa msaada wasiliana nasi kupitia ${ctx.ownerPhone}.` : '';

  const customTpl = isSw ? ctx.customTemplateSw : ctx.customTemplateEn;
  if (customTpl && customTpl.trim().length > 0) {
    const messageBody = applyCustomTemplate(customTpl.trim(), ctx, formattedDate, amountDue);
    const subject = isSw
      ? `Ukumbusho wa Kodi — ${ctx.propertyName}`
      : `Rent Reminder — ${ctx.propertyName}`;
    return { subject, messageBody };
  }

  if (isSw) {
    if (ctx.offsetDays < 0) {
      return {
        subject: `Taarifa ya Kodi Iliyopitisha Muda — ${ctx.propertyName}`,
        messageBody:
          ctx.tone === 'FIRM'
            ? `Habari ${ctx.tenantName}, muda wako wa kodi${unitSw} katika ${ctx.propertyName} ulimalizika tarehe ${formattedDate}. Kiasi kinachodaiwa ni ${amountText}. Tafadhali kamilisha malipo mara moja ili kuepuka usumbufu.${contactSw}`
            : `Habari ${ctx.tenantName}, huu ni ukumbusho wa upole kuwa kodi yako${unitSw} katika ${ctx.propertyName} ilimalizika tarehe ${formattedDate}. Kiasi cha malipo ni ${amountText}. Tafadhali fanya malipo ya kuongeza muda mapema.${contactSw}`,
      };
    }

    if (ctx.offsetDays === 0) {
      return {
        subject: `Kodi Yako Inaisha Leo — ${ctx.propertyName}`,
        messageBody: `Habari ${ctx.tenantName}, tunakukumbusha kuwa kipindi chako cha kodi${unitSw} katika ${ctx.propertyName} kinamalizika leo (${formattedDate}). Kiasi cha kufanya malipo ni ${amountText}. Asante kwa kuishi nasi!${contactSw}`,
      };
    }

    return {
      subject: `Ukumbusho wa Kodi (${ctx.offsetDays} siku) — ${ctx.propertyName}`,
      messageBody:
        ctx.tone === 'PROFESSIONAL'
          ? `Habari ${ctx.tenantName}, tunapenda kukutaarifu kuwa kipindi chako cha pango${unitSw} katika ${ctx.propertyName} kinatarajiwa kumalizika tarehe ${formattedDate} (siku ${ctx.offsetDays} zimebaki). Kiasi cha malipo mapya ni ${amountText}. Tafadhali panga malipo kabla ya tarehe hiyo.${contactSw}`
          : `Habari ${ctx.tenantName}, huu ni ukumbusho wa kirafiki kuwa kodi yako${unitSw} katika ${ctx.propertyName} inamalizika tarehe ${formattedDate} (bado siku ${ctx.offsetDays}). Kiasi cha malipo ni ${amountText}. Tafadhali panga kulipa kabla ya tarehe hiyo. Asante!${contactSw}`,
    };
  }

  // English (default)
  if (ctx.offsetDays < 0) {
    return {
      subject: `Overdue Rent Notice — ${ctx.propertyName}`,
      messageBody:
        ctx.tone === 'FIRM'
          ? `Hello ${ctx.tenantName}, your rent${unitEn} at ${ctx.propertyName} expired on ${formattedDate}. The outstanding balance is ${amountText}. Please arrange payment immediately to keep your tenancy in good standing.${contactEn}`
          : `Hello ${ctx.tenantName}, this is a polite reminder that your rent${unitEn} at ${ctx.propertyName} expired on ${formattedDate}. Amount due: ${amountText}. Kindly make arrangements for payment at your earliest convenience. Thank you.${contactEn}`,
    };
  }

  if (ctx.offsetDays === 0) {
    return {
      subject: `Rent Expires Today — ${ctx.propertyName}`,
      messageBody: `Hello ${ctx.tenantName}, your rent period${unitEn} at ${ctx.propertyName} ends today (${formattedDate}). Amount due for renewal: ${amountText}. Kindly complete your payment today. Thank you for choosing our property!${contactEn}`,
    };
  }

  if (ctx.tone === 'PROFESSIONAL') {
    return {
      subject: `Rent Renewal Notice (${ctx.offsetDays} day${ctx.offsetDays === 1 ? '' : 's'}) — ${ctx.propertyName}`,
      messageBody: `Dear ${ctx.tenantName}, please be advised that your rental period${unitEn} at ${ctx.propertyName} is scheduled to expire on ${formattedDate}. Renewal amount: ${amountText}. Kindly arrange payment prior to the expiration date. Thank you for staying with us.${contactEn}`,
    };
  }

  return {
    subject: `Friendly Rent Reminder (${ctx.offsetDays} day${ctx.offsetDays === 1 ? '' : 's'}) — ${ctx.propertyName}`,
    messageBody: `Hello ${ctx.tenantName}, this is a friendly reminder that your rent${unitEn} at ${ctx.propertyName} is scheduled to expire on ${formattedDate}. Renewal amount is ${amountText}. Kindly make arrangements for renewal before the expiration date. Thank you for choosing our property.${contactEn}`,
  };
};

export const generatePersonalizedRentMessage = async (
  ctx: RentReminderMessageContext,
  options?: { allowAi?: boolean }
): Promise<{ subject: string; messageBody: string; aiGenerated: boolean }> => {
  const fallback = buildFallbackRentReminder(ctx);
  if (options?.allowAi === false || !config.gemini.apiKey) {
    return { ...fallback, aiGenerated: false };
  }

  const formattedDate = formatHumanRentDate(ctx.expirationDate, ctx.language, ctx.timezone);
  const amountDue =
    ctx.outstandingBalance && ctx.outstandingBalance > 0
      ? ctx.outstandingBalance
      : ctx.rentAmount;

  const systemPrompt =
    `You are NyumbaLink's tenant communication assistant for Tanzania property owners. ` +
    `Write a single clear, polite, well-formatted rent reminder message matching tone=${ctx.tone} in language=${ctx.language}. ` +
    `Use ONLY the provided facts (never invent fees, dates, or policies). Keep under 360 characters so it fits SMS/WhatsApp/Email cleanly. ` +
    `Output plain text only (no markdown headings or placeholders).`;

  const userPrompt = JSON.stringify({
    tenantName: ctx.tenantName,
    propertyName: ctx.propertyName,
    unitOrRoom: ctx.unitLabel ?? null,
    expirationDate: formattedDate,
    daysUntilExpiration: ctx.offsetDays,
    amountDue: `${amountDue.toLocaleString()} ${ctx.currency}`,
    ownerName: ctx.ownerName ?? 'Property Management',
    ownerPhone: ctx.ownerPhone ?? null,
    stage:
      ctx.offsetDays < 0
        ? 'OVERDUE'
        : ctx.offsetDays === 0
        ? 'EXPIRES_TODAY'
        : `${ctx.offsetDays}_DAYS_BEFORE_EXPIRATION`,
  });

  const aiText = await callGeminiReminder(systemPrompt, userPrompt);
  if (!aiText) {
    return { ...fallback, aiGenerated: false };
  }

  return {
    subject: fallback.subject,
    messageBody: aiText,
    aiGenerated: true,
  };
};
