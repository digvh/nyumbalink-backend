/**
 * Normalize any Tanzanian phone number to +255XXXXXXXXX format.
 * Accepts: "0712345678", "255712345678", "+255712345678", "712345678"
 */
export const normalizeTanzaniaPhone = (phone: string): string => {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('255')) return `+${digits}`;
  if (digits.startsWith('0')) return `+255${digits.slice(1)}`;
  if (digits.length === 9) return `+255${digits}`;
  return `+${digits}`;
};

export const isValidTanzaniaPhone = (phone: string): boolean => {
  const normalized = normalizeTanzaniaPhone(phone);
  return /^\+255[67]\d{8}$/.test(normalized);
};

export const generateOtp = (): string => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export const formatTzs = (amount: number): string =>
  `TZS ${amount.toLocaleString('en-TZ')}`;