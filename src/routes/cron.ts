import { Router, Request, Response } from 'express';
import { assertFirebaseAdminConfigured } from '../config/firebase';
import { requireCronSecretMiddleware } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { runAutoSubmitExpiredAttemptsJob } from './exams';
import { runRebuildLeaderboardsJob } from './leaderboard';
import { runSendStudyRemindersJob } from './profileCatalog';
import { runExpireSubscriptionsJob } from './subscriptions';

const router = Router();

router.post(
  '/api/cron/expire-subscriptions',
  requireCronSecretMiddleware,
  asyncHandler(async (_req: Request, res: Response) => {
    assertFirebaseAdminConfigured();
    const result = await runExpireSubscriptionsJob();
    res.json({ ok: true, ...result });
  })
);

router.post(
  '/api/cron/auto-submit-exams',
  requireCronSecretMiddleware,
  asyncHandler(async (_req: Request, res: Response) => {
    assertFirebaseAdminConfigured();
    const result = await runAutoSubmitExpiredAttemptsJob();
    res.json({ ok: true, ...result });
  })
);

router.post(
  '/api/cron/rebuild-leaderboards',
  requireCronSecretMiddleware,
  asyncHandler(async (_req: Request, res: Response) => {
    assertFirebaseAdminConfigured();
    const result = await runRebuildLeaderboardsJob();
    res.json({ ok: true, ...result });
  })
);

router.post(
  '/api/cron/send-study-reminders',
  requireCronSecretMiddleware,
  asyncHandler(async (_req: Request, res: Response) => {
    assertFirebaseAdminConfigured();
    const result = await runSendStudyRemindersJob();
    res.json({ ok: true, ...result });
  })
);

export default router;
