import { Router, Response } from 'express';
import {
  db,
  getFirebaseInitIssue,
  isFirebaseAdminConfigured,
} from '../config/firebase';
import { env } from '../config/env';
import {
  AuthenticatedRequest,
  getAuthUid,
  requireAuthMiddleware,
} from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { isSubscriptionActive } from '../utils/entitlements';

const router = Router();

router.get('/health', (_req, res: Response) => {
  res.status(200).json({
    ok: true,
    service: 'rankup-api',
    status: 'healthy',
    environment: env.nodeEnv,
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    firebaseAdminConfigured: isFirebaseAdminConfigured(),
    firebaseInitIssue: getFirebaseInitIssue(),
    aiConfigured: {
      gemini: env.geminiApiKey.length >= 10,
      openai: env.openAIApiKey.length >= 10,
    },
    razorpayConfigured: Boolean(env.razorpayKeyId && env.razorpayKeySecret),
    appCheckEnforced: env.enforceAppCheck,
  });
});

router.get(
  '/api/me',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const [userSnap, profileSnap, subSnap, premiumActive] = await Promise.all([
      db.collection('users').doc(uid).get(),
      db.collection('student_profiles').doc(uid).get(),
      db.collection('subscriptions').doc(uid).get(),
      isSubscriptionActive(uid),
    ]);

    const userDoc = userSnap.exists ? userSnap.data()! : null;
    const role =
      req.auth?.token.role ||
      (req.auth?.token.admin ? 'admin' : null) ||
      (userDoc?.role as string | undefined) ||
      'student';

    res.json({
      uid,
      email: req.auth?.email || null,
      emailVerified: Boolean(req.auth?.emailVerified),
      role,
      profile: profileSnap.exists ? profileSnap.data() : null,
      subscriptionStatus: subSnap.exists ? String(subSnap.data()?.status || 'FREE') : 'FREE',
      isPremiumActive: premiumActive,
      serverTime: Date.now(),
    });
  })
);

export default router;
