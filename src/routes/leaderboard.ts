import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../config/firebase';
import { AuthenticatedRequest, requireAuthMiddleware } from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';

const router = Router();

const LeaderboardQuerySchema = z.object({
  scope: z
    .enum(['DAILY', 'WEEKLY', 'MONTHLY', 'EXAM', 'SUBJECT', 'STATE', 'ALL_INDIA'])
    .default('ALL_INDIA'),
  filterId: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function getScopeKey(scope: string, filterId?: string): string {
  const now = new Date();
  if (scope === 'DAILY') {
    return `DAILY_${now.toISOString().slice(0, 10)}`;
  }
  if (scope === 'WEEKLY') {
    const startOfYear = new Date(now.getUTCFullYear(), 0, 1);
    const week = Math.ceil(
      ((now.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getUTCDay() + 1) / 7
    );
    return `WEEKLY_${now.getUTCFullYear()}_W${week}`;
  }
  if (scope === 'MONTHLY') {
    return `MONTHLY_${now.toISOString().slice(0, 7)}`;
  }
  if (scope === 'EXAM' || scope === 'SUBJECT' || scope === 'STATE') {
    return `${scope}_${filterId || 'all'}`;
  }
  return 'ALL_INDIA';
}

export async function recomputeScopeLeaderboard(
  scopeKey: string,
  sinceMs?: number,
  examId?: string,
  stateId?: string,
  subjectId?: string
) {
  let query: FirebaseFirestore.Query = db.collection('exam_results');
  if (sinceMs) {
    query = query.where('submittedAt', '>=', sinceMs);
  }
  if (examId) {
    query = query.where('examId', '==', examId);
  }

  const resultsSnap = await query.orderBy('submittedAt', 'desc').limit(1000).get();
  if (resultsSnap.empty) {
    await db.collection('leaderboards').doc(scopeKey).set({
      scopeKey,
      entries: [],
      updatedAt: Date.now(),
    });
    return [];
  }

  const userAgg = new Map<
    string,
    {
      uid: string;
      totalScore: number;
      correct: number;
      attempted: number;
      examId: string;
    }
  >();

  for (const doc of resultsSnap.docs) {
    const r = doc.data();
    const uid = String(r.uid);
    let score = Number(r.totalMarksObtained || 0);
    let correct = Number(r.correctCount || 0);
    let attempted = Number(r.correctCount || 0) + Number(r.incorrectCount || 0);

    if (subjectId && Array.isArray(r.subjectBreakdown)) {
      const subj = (r.subjectBreakdown as Array<Record<string, unknown>>).find(
        (s) => s.subjectId === subjectId
      );
      if (!subj) continue;
      score = Number(subj.marksObtained || 0);
      correct = Number(subj.correct || 0);
      attempted = Number(subj.correct || 0) + Number(subj.incorrect || 0);
    }

    const prev = userAgg.get(uid) ?? {
      uid,
      totalScore: 0,
      correct: 0,
      attempted: 0,
      examId: String(r.examId || ''),
    };
    prev.totalScore += score;
    prev.correct += correct;
    prev.attempted += attempted;
    userAgg.set(uid, prev);
  }

  const uids = Array.from(userAgg.keys());
  const profileSnaps = await Promise.all(
    uids.map((u) => db.collection('student_profiles').doc(u).get())
  );
  const profilesByUid = new Map<string, FirebaseFirestore.DocumentData>();
  profileSnaps.forEach((s) => {
    if (s.exists) profilesByUid.set(s.id, s.data()!);
  });

  const rawEntries = Array.from(userAgg.values())
    .filter((agg) => {
      if (!stateId) return true;
      return profilesByUid.get(agg.uid)?.stateId === stateId;
    })
    .map((agg) => {
      const p = profilesByUid.get(agg.uid);
      const accuracy =
        agg.attempted > 0 ? Math.round((agg.correct / agg.attempted) * 10000) / 100 : 0;
      return {
        uid: agg.uid,
        displayName: String(p?.fullName || 'RankUP Aspirant'),
        avatarUrl: p?.photoURL ? String(p.photoURL) : null,
        stateName: p?.stateName ? String(p.stateName) : null,
        examId: agg.examId,
        totalScore: Math.round(agg.totalScore * 100) / 100,
        accuracy,
        questionsAttempted: agg.attempted,
      };
    })
    .sort((a, b) => b.totalScore - a.totalScore || b.accuracy - a.accuracy)
    .slice(0, 100)
    .map((entry, idx) => ({
      rank: idx + 1,
      ...entry,
    }));

  await db.collection('leaderboards').doc(scopeKey).set({
    scopeKey,
    entries: rawEntries,
    updatedAt: Date.now(),
  });

  return rawEntries;
}

router.get(
  '/api/leaderboard',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const input = LeaderboardQuerySchema.parse(req.query);
    const scopeKey = getScopeKey(input.scope, input.filterId);

    const docRef = db.collection('leaderboards').doc(scopeKey);
    const snap = await docRef.get();
    const maxAgeMs = 5 * 60 * 1000;

    if (snap.exists && Date.now() - Number(snap.data()?.updatedAt || 0) < maxAgeMs) {
      const entries = (snap.data()?.entries as unknown[]) || [];
      res.json({
        scopeKey,
        entries: entries.slice(0, input.limit),
        updatedAt: snap.data()?.updatedAt,
      });
      return;
    }

    const now = Date.now();
    let sinceMs: number | undefined;
    if (input.scope === 'DAILY') sinceMs = now - 24 * 60 * 60 * 1000;
    if (input.scope === 'WEEKLY') sinceMs = now - 7 * 24 * 60 * 60 * 1000;
    if (input.scope === 'MONTHLY') sinceMs = now - 30 * 24 * 60 * 60 * 1000;

    const entries = await recomputeScopeLeaderboard(
      scopeKey,
      sinceMs,
      input.scope === 'EXAM' ? input.filterId : undefined,
      input.scope === 'STATE' ? input.filterId : undefined,
      input.scope === 'SUBJECT' ? input.filterId : undefined
    );

    res.json({
      scopeKey,
      entries: entries.slice(0, input.limit),
      updatedAt: Date.now(),
    });
  })
);

export async function runRebuildLeaderboardsJob(): Promise<{ scopesUpdated: number }> {
  const now = Date.now();
  await Promise.all([
    recomputeScopeLeaderboard(getScopeKey('ALL_INDIA')),
    recomputeScopeLeaderboard(getScopeKey('DAILY'), now - 24 * 60 * 60 * 1000),
    recomputeScopeLeaderboard(getScopeKey('WEEKLY'), now - 7 * 24 * 60 * 60 * 1000),
    recomputeScopeLeaderboard(getScopeKey('MONTHLY'), now - 30 * 24 * 60 * 60 * 1000),
  ]);
  return { scopesUpdated: 4 };
}

export default router;
