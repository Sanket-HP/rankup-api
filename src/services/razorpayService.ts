import crypto from 'crypto';
import Razorpay from 'razorpay';

export const RANKUP_PREMIUM_AMOUNT_PAISE = 49900; // ₹499.00 INR
export const RANKUP_PREMIUM_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function createRazorpayClient(keyId: string, keySecret: string): Razorpay {
  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
}

export function verifyRazorpayOrderSignature(params: {
  orderId: string;
  paymentId: string;
  signature: string;
  keySecret: string;
}): boolean {
  const payload = `${params.orderId}|${params.paymentId}`;
  const expected = crypto
    .createHmac('sha256', params.keySecret)
    .update(payload)
    .digest('hex');

  return timingSafeEqualHex(expected, params.signature);
}

export function verifyRazorpaySubscriptionSignature(params: {
  paymentId: string;
  subscriptionId: string;
  signature: string;
  keySecret: string;
}): boolean {
  const payload = `${params.paymentId}|${params.subscriptionId}`;
  const expected = crypto
    .createHmac('sha256', params.keySecret)
    .update(payload)
    .digest('hex');

  return timingSafeEqualHex(expected, params.signature);
}

export function verifyRazorpayWebhookSignature(params: {
  rawBody: string | Buffer;
  signatureHeader: string;
  webhookSecret: string;
}): boolean {
  const expected = crypto
    .createHmac('sha256', params.webhookSecret)
    .update(params.rawBody)
    .digest('hex');

  return timingSafeEqualHex(expected, params.signatureHeader);
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return crypto.timingSafeEqual(bufA, bufB);
}
