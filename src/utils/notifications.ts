import {
  db,
  isFirebaseAdminConfigured,
  messaging,
} from '../config/firebase';

export type NotificationCategory =
  | 'EXAM'
  | 'SUBSCRIPTION'
  | 'AI'
  | 'PROCTORING'
  | 'SYSTEM';

export async function createAndSendNotification(params: {
  uid: string;
  title: string;
  body: string;
  category: NotificationCategory;
  actionRoute?: string;
}): Promise<void> {
  const now = Date.now();
  const docRef = db.collection('notifications').doc();

  await docRef.set({
    id: docRef.id,
    uid: params.uid,
    title: params.title,
    body: params.body,
    category: params.category,
    read: false,
    actionRoute: params.actionRoute ?? null,
    createdAt: now,
  });

  if (!isFirebaseAdminConfigured()) {
    return;
  }

  try {
    const [userSnap, tokenSnaps] = await Promise.all([
      db.collection('users').doc(params.uid).get(),
      db
        .collection('fcm_tokens')
        .where('uid', '==', params.uid)
        .where('isActive', '==', true)
        .get(),
    ]);
    const userTokens = (userSnap.data()?.fcmTokens as string[] | undefined) ?? [];
    const collectionTokens = tokenSnaps.docs
      .map((d) => String(d.data()?.token || ''))
      .filter(Boolean);
    const tokens = Array.from(new Set([...userTokens, ...collectionTokens]));

    if (tokens.length > 0) {
      await messaging.sendEachForMulticast({
        tokens,
        notification: {
          title: params.title,
          body: params.body,
        },
        data: {
          category: params.category,
          actionRoute: params.actionRoute ?? '',
        },
      });
    }
  } catch (err) {
    // Non-fatal: in-app notification is already persisted in Firestore.
    console.warn('[rankup-api] FCM push skipped or failed:', err);
  }
}
