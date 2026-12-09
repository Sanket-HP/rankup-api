import { Router, Response } from 'express';
import { db } from '../config/firebase';
import {
  AuthenticatedRequest,
  getAuthUid,
  requireAuthMiddleware,
} from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import {
  buildPersonalizedStudyRecommendations,
  HistoricalResultSummary,
} from '../shared/recommendations';

const router = Router();

router.get(
  '/api/recommendations',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);

    const [profileSnap, resultsSnap] = await Promise.all([
      db.collection('student_profiles').doc(uid).get(),
      db
        .collection('exam_results')
        .where('uid', '==', uid)
        .orderBy('createdAt', 'desc')
        .limit(15)
        .get(),
    ]);

    const profile = profileSnap.exists ? profileSnap.data()! : {};
    const results: HistoricalResultSummary[] = resultsSnap.docs.map((doc) => {
      const d = doc.data();
      return {
        id: doc.id,
        examTitle: d.examTitle as string | undefined,
        accuracy: Number(d.accuracyPercentage ?? d.accuracy ?? 0),
        accuracyPercentage: Number(d.accuracyPercentage ?? d.accuracy ?? 0),
        obtainedMarks: Number(d.obtainedMarks ?? d.totalMarksObtained ?? 0),
        totalMarks: Number(d.totalMarks ?? d.maxMarks ?? 0),
        timeSpentSeconds: Number(d.timeSpentSeconds || 0),
        subjectBreakdown: d.subjectBreakdown as HistoricalResultSummary['subjectBreakdown'],
        topicBreakdown: d.topicBreakdown as HistoricalResultSummary['topicBreakdown'],
        difficultyBreakdown:
          d.difficultyBreakdown as HistoricalResultSummary['difficultyBreakdown'],
        createdAt: Number(d.createdAt || d.submittedAt || 0),
      };
    });

    const plan = buildPersonalizedStudyRecommendations({
      results,
      selectedSubjectIds: (profile.selectedSubjectIds as string[]) || [],
      selectedTopicIds: (profile.selectedTopicIds as string[]) || [],
      currentDailyTarget: Number(profile.dailyStudyTarget || 30),
      defaultExamName: String(
        profile.selectedExamName || profile.selectedExamId || 'Competitive Exam'
      ),
    });

    res.json({
      ...plan,
      generatedAt: Date.now(),
      recentHistoryCount: results.length,
    });
  })
);

export default router;
