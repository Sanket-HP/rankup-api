import dotenv from 'dotenv';

dotenv.config();

export function getEnv(name: string): string {
  return (process.env[name] || '').trim();
}

export const env = {
  get port(): number {
    return Number(process.env.PORT || 8080);
  },
  get nodeEnv(): string {
    return getEnv('NODE_ENV') || 'development';
  },
  get corsOrigin(): string {
    return getEnv('CORS_ORIGIN') || '*';
  },
  get enforceAppCheck(): boolean {
    return getEnv('RANKUP_ENFORCE_APP_CHECK').toLowerCase() === 'true';
  },
  get geminiApiKey(): string {
    return getEnv('GEMINI_API_KEY');
  },
  get openAIApiKey(): string {
    return getEnv('OPENAI_API_KEY');
  },
  get razorpayKeyId(): string {
    return getEnv('RAZORPAY_KEY_ID');
  },
  get razorpayKeySecret(): string {
    return getEnv('RAZORPAY_KEY_SECRET');
  },
  get razorpayPlanId(): string {
    return getEnv('RAZORPAY_PLAN_ID');
  },
  get razorpayWebhookSecret(): string {
    return getEnv('RAZORPAY_WEBHOOK_SECRET');
  },
  get cronSecret(): string {
    return getEnv('CRON_SECRET');
  },
};
