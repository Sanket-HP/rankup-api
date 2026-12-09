import { cert, getApps, initializeApp, ServiceAccount } from 'firebase-admin/app';
import { Auth, getAuth } from 'firebase-admin/auth';
import { Firestore, getFirestore } from 'firebase-admin/firestore';
import { getMessaging, Messaging } from 'firebase-admin/messaging';
import { getEnv } from './env';
import { ApiError } from '../utils/errors';

let adminConfigured = false;
let initErrorReason: string | null = null;

function resolveServiceAccount(): ServiceAccount | null {
  const rawJson = getEnv('FIREBASE_SERVICE_ACCOUNT_JSON');
  if (rawJson) {
    const parsed = JSON.parse(rawJson) as ServiceAccount & {
      project_id?: string;
      client_email?: string;
      private_key?: string;
    };
    return {
      projectId: parsed.projectId || parsed.project_id,
      clientEmail: parsed.clientEmail || parsed.client_email,
      privateKey: (parsed.privateKey || parsed.private_key || '').replace(/\\n/g, '\n'),
    };
  }

  const rawBase64 = getEnv('FIREBASE_SERVICE_ACCOUNT_BASE64');
  if (rawBase64) {
    const decoded = Buffer.from(rawBase64, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as ServiceAccount & {
      project_id?: string;
      client_email?: string;
      private_key?: string;
    };
    return {
      projectId: parsed.projectId || parsed.project_id,
      clientEmail: parsed.clientEmail || parsed.client_email,
      privateKey: (parsed.privateKey || parsed.private_key || '').replace(/\\n/g, '\n'),
    };
  }

  const projectId = getEnv('FIREBASE_PROJECT_ID');
  const clientEmail = getEnv('FIREBASE_CLIENT_EMAIL');
  const privateKey = getEnv('FIREBASE_PRIVATE_KEY').replace(/\\n/g, '\n');

  if (projectId && clientEmail && privateKey) {
    return {
      projectId,
      clientEmail,
      privateKey,
    };
  }

  return null;
}

if (getApps().length === 0) {
  try {
    const serviceAccount = resolveServiceAccount();
    if (serviceAccount) {
      initializeApp({
        credential: cert(serviceAccount),
        projectId: serviceAccount.projectId,
      });
      adminConfigured = true;
    } else {
      const projectId = getEnv('FIREBASE_PROJECT_ID') || undefined;
      initializeApp(projectId ? { projectId } : undefined);
      adminConfigured = Boolean(getEnv('GOOGLE_APPLICATION_CREDENTIALS'));
      if (!adminConfigured) {
        initErrorReason =
          'Firebase Admin service account credentials are not configured (set FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT_BASE64, or FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY).';
      }
    }
  } catch (err) {
    initErrorReason = `Firebase Admin initialization failed: ${(err as Error).message}`;
    if (getApps().length === 0) {
      initializeApp();
    }
  }
} else {
  adminConfigured = true;
}

export const isFirebaseAdminConfigured = (): boolean => adminConfigured;
export const getFirebaseInitIssue = (): string | null => initErrorReason;

export function assertFirebaseAdminConfigured(): void {
  if (!adminConfigured) {
    throw new ApiError(
      503,
      'failed-precondition',
      initErrorReason ||
        'Firebase Admin SDK credentials are missing on the server.'
    );
  }
}

export const adminAuth: Auth = getAuth();
export const db: Firestore = getFirestore();
export const messaging: Messaging = getMessaging();
