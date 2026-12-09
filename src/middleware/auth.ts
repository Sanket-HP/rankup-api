import { NextFunction, Request, Response } from 'express';
import { getAppCheck } from 'firebase-admin/app-check';
import { DecodedIdToken } from 'firebase-admin/auth';
import {
  adminAuth,
  assertFirebaseAdminConfigured,
  db,
} from '../config/firebase';
import { env } from '../config/env';
import { ApiError } from '../utils/errors';

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  token: DecodedIdToken;
}

export type AuthenticatedRequest = Request & {
  auth?: AuthenticatedUser;
  rawBody?: Buffer;
};

export async function requireAuthMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    assertFirebaseAdminConfigured();

    if (env.enforceAppCheck) {
      const appCheckToken = req.header('x-firebase-appcheck');
      if (!appCheckToken) {
        throw new ApiError(
          401,
          'unauthenticated',
          'Missing X-Firebase-AppCheck header.'
        );
      }
      await getAppCheck().verifyToken(appCheckToken);
    }

    const authHeader = req.header('authorization') || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
      throw new ApiError(
        401,
        'unauthenticated',
        'Authorization Bearer ID token is required.'
      );
    }

    const decoded = await adminAuth.verifyIdToken(match[1], true);
    req.auth = {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: Boolean(decoded.email_verified),
      token: decoded,
    };
    next();
  } catch (err) {
    if (err instanceof ApiError) {
      next(err);
      return;
    }
    next(
      new ApiError(
        401,
        'unauthenticated',
        `Invalid or expired Firebase ID token: ${(err as Error).message}`
      )
    );
  }
}

export function getAuthUid(req: AuthenticatedRequest): string {
  if (!req.auth?.uid) {
    throw new ApiError(401, 'unauthenticated', 'Authentication is required.');
  }
  return req.auth.uid;
}

export async function assertAdminUser(req: AuthenticatedRequest): Promise<string> {
  const uid = getAuthUid(req);
  const token = req.auth?.token;
  if (token?.role === 'admin' || token?.admin === true) {
    return uid;
  }
  const userSnap = await db.collection('users').doc(uid).get();
  if (userSnap.exists && userSnap.data()?.role === 'admin') {
    return uid;
  }
  throw new ApiError(403, 'permission-denied', 'Administrator privileges required.');
}

export async function requireAdminMiddleware(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    await assertAdminUser(req);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireCronSecretMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  const secret = env.cronSecret;
  if (!secret) {
    next(
      new ApiError(
        503,
        'failed-precondition',
        'CRON_SECRET is not configured on the server.'
      )
    );
    return;
  }
  const headerSecret = req.header('x-cron-secret') || '';
  const bearer = (req.header('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (headerSecret !== secret && bearer !== secret) {
    next(new ApiError(403, 'permission-denied', 'Invalid scheduler secret.'));
    return;
  }
  next();
}
