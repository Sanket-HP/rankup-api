import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { db } from '../config/firebase';
import { env } from '../config/env';
import {
  AuthenticatedRequest,
  getAuthUid,
  requireAuthMiddleware,
} from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { ApiError } from '../utils/errors';
import { createAndSendNotification } from '../utils/notifications';
import {
  createRazorpayClient,
  RANKUP_PREMIUM_AMOUNT_PAISE,
  RANKUP_PREMIUM_DURATION_MS,
  verifyRazorpayOrderSignature,
  verifyRazorpaySubscriptionSignature,
  verifyRazorpayWebhookSignature,
} from '../services/razorpayService';

const router = Router();

const VerifyPaymentSchema = z.object({
  paymentDocId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpayOrderId: z.string().optional(),
  razorpaySubscriptionId: z.string().optional(),
  razorpaySignature: z.string().min(1),
});

async function activateSubscriptionTransaction(params: {
  uid: string;
  paymentDocId?: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string;
  razorpaySubscriptionId?: string;
  method?: string;
}): Promise<number> {
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const subRef = db.collection('subscriptions').doc(params.uid);
    const subSnap = await tx.get(subRef);
    const existing = subSnap.exists ? subSnap.data()! : null;
    const baseTime =
      existing?.status === 'ACTIVE' && existing?.expiresAt && existing.expiresAt > now
        ? Number(existing.expiresAt)
        : now;
    const expiresAt = baseTime + RANKUP_PREMIUM_DURATION_MS;

    tx.set(
      subRef,
      {
        uid: params.uid,
        planId: 'rankup_premium_monthly',
        planName: 'RankUP Premium',
        priceINR: 499,
        status: 'ACTIVE',
        razorpayOrderId: params.razorpayOrderId ?? existing?.razorpayOrderId ?? null,
        razorpaySubscriptionId:
          params.razorpaySubscriptionId ?? existing?.razorpaySubscriptionId ?? null,
        razorpayPaymentId: params.razorpayPaymentId,
        autoRenew: Boolean(
          params.razorpaySubscriptionId ?? existing?.razorpaySubscriptionId
        ),
        startedAt: existing?.startedAt ?? now,
        expiresAt,
        lastFailureReason: null,
        updatedAt: now,
      },
      { merge: true }
    );

    if (params.paymentDocId) {
      tx.set(
        db.collection('payments').doc(params.paymentDocId),
        {
          status: 'CAPTURED',
          razorpayPaymentId: params.razorpayPaymentId,
          method: params.method ?? 'razorpay',
          updatedAt: now,
        },
        { merge: true }
      );
    }

    return expiresAt;
  });
}

router.post(
  '/api/subscriptions/checkout',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const keyId = env.razorpayKeyId;
    const keySecret = env.razorpayKeySecret;
    const planId = env.razorpayPlanId;

    if (!keyId || !keySecret) {
      throw new ApiError(
        503,
        'failed-precondition',
        'Razorpay API credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured on the server.'
      );
    }

    const rzp = createRazorpayClient(keyId, keySecret);
    const now = Date.now();
    const paymentRef = db.collection('payments').doc();

    let razorpayOrderId: string | undefined;
    let razorpaySubscriptionId: string | undefined;

    if (planId && planId.startsWith('plan_')) {
      const subscription = await rzp.subscriptions.create({
        plan_id: planId,
        total_count: 120,
        customer_notify: 1,
        notes: {
          uid,
          planId: 'rankup_premium_monthly',
          paymentDocId: paymentRef.id,
        },
      });
      razorpaySubscriptionId = subscription.id;
    } else {
      const order = await rzp.orders.create({
        amount: RANKUP_PREMIUM_AMOUNT_PAISE,
        currency: 'INR',
        receipt: `rankup_${uid.slice(0, 8)}_${now}`,
        notes: {
          uid,
          planId: 'rankup_premium_monthly',
          paymentDocId: paymentRef.id,
        },
      });
      razorpayOrderId = order.id;
    }

    await paymentRef.set({
      id: paymentRef.id,
      uid,
      planId: 'rankup_premium_monthly',
      amountPaise: RANKUP_PREMIUM_AMOUNT_PAISE,
      currency: 'INR',
      razorpayOrderId: razorpayOrderId ?? null,
      razorpaySubscriptionId: razorpaySubscriptionId ?? null,
      status: 'PAYMENT_PENDING',
      createdAt: now,
      updatedAt: now,
    });

    const subRef = db.collection('subscriptions').doc(uid);
    const existingSub = await subRef.get();
    if (!existingSub.exists || existingSub.data()?.status !== 'ACTIVE') {
      await subRef.set(
        {
          uid,
          planId: 'rankup_premium_monthly',
          planName: 'RankUP Premium',
          priceINR: 499,
          status: 'PAYMENT_PENDING',
          razorpayOrderId: razorpayOrderId ?? null,
          razorpaySubscriptionId: razorpaySubscriptionId ?? null,
          autoRenew: Boolean(razorpaySubscriptionId),
          updatedAt: now,
        },
        { merge: true }
      );
    }

    res.json({
      paymentDocId: paymentRef.id,
      keyId,
      amountPaise: RANKUP_PREMIUM_AMOUNT_PAISE,
      currency: 'INR',
      planName: 'RankUP Premium',
      razorpayOrderId: razorpayOrderId ?? null,
      razorpaySubscriptionId: razorpaySubscriptionId ?? null,
    });
  })
);

router.post(
  '/api/subscriptions/verify',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = VerifyPaymentSchema.parse(req.body);
    const keyId = env.razorpayKeyId;
    const keySecret = env.razorpayKeySecret;

    if (!keyId || !keySecret) {
      throw new ApiError(
        503,
        'failed-precondition',
        'Razorpay credentials are not configured on the server.'
      );
    }

    const paymentRef = db.collection('payments').doc(input.paymentDocId);
    const paymentSnap = await paymentRef.get();
    if (!paymentSnap.exists || paymentSnap.data()?.uid !== uid) {
      throw new ApiError(404, 'not-found', 'Payment record not found for user.');
    }

    let signatureValid = false;
    if (input.razorpaySubscriptionId) {
      signatureValid = verifyRazorpaySubscriptionSignature({
        paymentId: input.razorpayPaymentId,
        subscriptionId: input.razorpaySubscriptionId,
        signature: input.razorpaySignature,
        keySecret,
      });
    } else if (input.razorpayOrderId) {
      signatureValid = verifyRazorpayOrderSignature({
        orderId: input.razorpayOrderId,
        paymentId: input.razorpayPaymentId,
        signature: input.razorpaySignature,
        keySecret,
      });
    }

    const now = Date.now();
    if (!signatureValid) {
      await paymentRef.update({
        status: 'FAILED',
        failureReason: 'Invalid Razorpay cryptographic signature.',
        updatedAt: now,
      });
      throw new ApiError(403, 'permission-denied', 'Payment signature verification failed.');
    }

    const rzp = createRazorpayClient(keyId, keySecret);
    const rzpPayment = await rzp.payments.fetch(input.razorpayPaymentId);
    if (
      (rzpPayment.status !== 'captured' && rzpPayment.status !== 'authorized') ||
      Number(rzpPayment.amount) !== RANKUP_PREMIUM_AMOUNT_PAISE
    ) {
      await paymentRef.update({
        status: 'FAILED',
        razorpayPaymentId: input.razorpayPaymentId,
        failureReason: `Unexpected payment state (${rzpPayment.status}) or amount.`,
        updatedAt: now,
      });
      throw new ApiError(
        412,
        'failed-precondition',
        'Payment was not captured by Razorpay. Premium access not granted.'
      );
    }

    const expiresAt = await activateSubscriptionTransaction({
      uid,
      paymentDocId: input.paymentDocId,
      razorpayPaymentId: input.razorpayPaymentId,
      razorpayOrderId: input.razorpayOrderId,
      razorpaySubscriptionId: input.razorpaySubscriptionId,
      method: rzpPayment.method,
    });

    await createAndSendNotification({
      uid,
      title: 'RankUP Premium Activated',
      body: 'Your ₹499/month RankUP Premium membership is active for 30 days. All exams & AI features unlocked.',
      category: 'SUBSCRIPTION',
      actionRoute: '/subscription',
    });

    res.json({
      status: 'ACTIVE',
      expiresAt,
    });
  })
);

router.post(
  '/api/subscriptions/cancel',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const subRef = db.collection('subscriptions').doc(uid);
    const snap = await subRef.get();
    if (!snap.exists) {
      throw new ApiError(404, 'not-found', 'No subscription record found.');
    }
    const sub = snap.data()!;
    const rzpSubId = sub.razorpaySubscriptionId as string | undefined;

    if (rzpSubId && env.razorpayKeyId && env.razorpayKeySecret) {
      try {
        const rzp = createRazorpayClient(env.razorpayKeyId, env.razorpayKeySecret);
        await rzp.subscriptions.cancel(rzpSubId, false);
      } catch (err) {
        console.warn('[rankup-api] Razorpay remote subscription cancel warning:', err);
      }
    }

    const now = Date.now();
    await subRef.update({
      status: 'CANCELLED',
      autoRenew: false,
      cancelledAt: now,
      updatedAt: now,
    });

    await createAndSendNotification({
      uid,
      title: 'Subscription Cancelled',
      body: 'Your RankUP Premium renewal has been cancelled. You can re-subscribe anytime for ₹499/month.',
      category: 'SUBSCRIPTION',
      actionRoute: '/subscription',
    });

    res.json({ status: 'CANCELLED' });
  })
);

router.post(
  '/api/webhooks/razorpay',
  asyncHandler(async (req: Request, res: Response) => {
    const signature = req.header('x-razorpay-signature');
    const webhookSecret = env.razorpayWebhookSecret;
    if (!signature || !webhookSecret) {
      res.status(400).send('Missing webhook signature or configuration');
      return;
    }

    const rawBody =
      (req as AuthenticatedRequest).rawBody ?? Buffer.from(JSON.stringify(req.body));
    const isValid = verifyRazorpayWebhookSignature({
      rawBody,
      signatureHeader: signature,
      webhookSecret,
    });

    if (!isValid) {
      res.status(401).send('Invalid webhook signature');
      return;
    }

    const event = req.body as {
      id?: string;
      event: string;
      payload?: {
        payment?: { entity?: Record<string, unknown> };
        subscription?: { entity?: Record<string, unknown> };
      };
    };

    const eventId =
      req.header('x-razorpay-event-id') || event.id || `${event.event}_${Date.now()}`;

    const eventRef = db.collection('webhook_events').doc(eventId);
    const alreadyProcessed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(eventRef);
      if (snap.exists) return true;
      tx.set(eventRef, {
        eventId,
        event: event.event,
        processedAt: Date.now(),
      });
      return false;
    });

    if (alreadyProcessed) {
      res.status(200).json({ status: 'already_processed' });
      return;
    }

    const paymentEntity = event.payload?.payment?.entity;
    const subEntity = event.payload?.subscription?.entity;
    const notes = ((paymentEntity?.notes ?? subEntity?.notes) ?? {}) as Record<
      string,
      string
    >;
    const uid = notes.uid;
    const paymentDocId = notes.paymentDocId;
    const now = Date.now();

    if (event.event === 'payment.captured' || event.event === 'subscription.charged') {
      if (uid && paymentEntity?.id) {
        await activateSubscriptionTransaction({
          uid,
          paymentDocId,
          razorpayPaymentId: String(paymentEntity.id),
          razorpayOrderId: paymentEntity.order_id
            ? String(paymentEntity.order_id)
            : undefined,
          razorpaySubscriptionId: subEntity?.id ? String(subEntity.id) : undefined,
          method: paymentEntity.method ? String(paymentEntity.method) : undefined,
        });
      }
    } else if (event.event === 'payment.failed') {
      const reason = String(
        paymentEntity?.error_description ?? 'Payment failed at gateway.'
      );
      if (paymentDocId) {
        await db.collection('payments').doc(paymentDocId).set(
          {
            status: 'FAILED',
            razorpayPaymentId: paymentEntity?.id ? String(paymentEntity.id) : null,
            failureReason: reason,
            updatedAt: now,
          },
          { merge: true }
        );
      }
      if (uid) {
        await db.collection('subscriptions').doc(uid).set(
          {
            lastFailureReason: reason,
            updatedAt: now,
          },
          { merge: true }
        );
        await createAndSendNotification({
          uid,
          title: 'Payment Failed',
          body: `Your ₹499 RankUP Premium payment failed: ${reason}`,
          category: 'SUBSCRIPTION',
          actionRoute: '/subscription',
        });
      }
    } else if (
      event.event === 'subscription.cancelled' ||
      event.event === 'subscription.halted'
    ) {
      if (uid) {
        await db.collection('subscriptions').doc(uid).set(
          {
            status: event.event === 'subscription.cancelled' ? 'CANCELLED' : 'EXPIRED',
            autoRenew: false,
            cancelledAt: now,
            updatedAt: now,
          },
          { merge: true }
        );
      }
    }

    res.status(200).json({ status: 'ok' });
  })
);

export async function runExpireSubscriptionsJob(): Promise<{ expiredCount: number }> {
  const now = Date.now();
  const expiredSnap = await db
    .collection('subscriptions')
    .where('status', '==', 'ACTIVE')
    .where('expiresAt', '<', now)
    .limit(500)
    .get();

  if (expiredSnap.empty) return { expiredCount: 0 };

  const batch = db.batch();
  for (const doc of expiredSnap.docs) {
    batch.update(doc.ref, { status: 'EXPIRED', updatedAt: now });
  }
  await batch.commit();
  return { expiredCount: expiredSnap.size };
}

export default router;
