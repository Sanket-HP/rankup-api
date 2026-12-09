import { db } from '../config/firebase';
import { ApiError } from './errors';

export const FREE_DAILY_AI_PRACTICE_LIMIT = 3;

export async function isSubscriptionActive(uid: string): Promise<boolean> {
  const subSnap = await db.collection('subscriptions').doc(uid).get();
  if (!subSnap.exists) return false;
  const sub = subSnap.data()!;
  const now = Date.now();
  if (sub.status === 'ACTIVE' && (!sub.expiresAt || Number(sub.expiresAt) >= now)) {
    return true;
  }
  if (sub.status === 'ACTIVE' && sub.expiresAt && Number(sub.expiresAt) < now) {
    await subSnap.ref.update({ status: 'EXPIRED', updatedAt: now });
  }
  return false;
}

export async function requireActiveSubscription(uid: string): Promise<void> {
  const active = await isSubscriptionActive(uid);
  if (!active) {
    throw new ApiError(
      403,
      'permission-denied',
      'An active RankUP Premium (₹499/month) subscription is required for this feature.'
    );
  }
}

export async function checkEntitlementOrFreeQuota(
  uid: string,
  quotaType: 'AI_PRACTICE' | 'PREMIUM_ONLY'
): Promise<{ tier: 'PREMIUM' | 'FREE'; remainingFreeToday: number }> {
  const active = await isSubscriptionActive(uid);
  if (active) {
    return { tier: 'PREMIUM', remainingFreeToday: 999 };
  }
  if (quotaType === 'PREMIUM_ONLY') {
    throw new ApiError(
      403,
      'permission-denied',
      'RankUP Premium is required for proctored examinations and full test series.'
    );
  }

  const today = new Date().toISOString().slice(0, 10);
  const limitRef = db.collection('ai_rate_limits').doc(`${uid}_${today}`);
  const snap = await limitRef.get();
  const used = snap.exists ? Number(snap.data()?.freePracticeCount || 0) : 0;

  if (used >= FREE_DAILY_AI_PRACTICE_LIMIT) {
    throw new ApiError(
      403,
      'permission-denied',
      `Free daily limit (${FREE_DAILY_AI_PRACTICE_LIMIT} AI practice sets/day) reached. Upgrade to RankUP Premium for unlimited practice.`
    );
  }

  await limitRef.set(
    {
      uid,
      date: today,
      freePracticeCount: used + 1,
      updatedAt: Date.now(),
    },
    { merge: true }
  );

  return {
    tier: 'FREE',
    remainingFreeToday: Math.max(0, FREE_DAILY_AI_PRACTICE_LIMIT - (used + 1)),
  };
}
