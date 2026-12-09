import { Router, Response } from 'express';
import { z } from 'zod';
import { db } from '../config/firebase';
import {
  AuthenticatedRequest,
  getAuthUid,
  requireAuthMiddleware,
} from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { ApiError } from '../utils/errors';
import {
  checkEntitlementOrFreeQuota,
  requireActiveSubscription,
} from '../utils/entitlements';
import { createAndSendNotification } from '../utils/notifications';
import {
  AnswerKeyRecord,
  AnswerRecord,
  computeExamScore,
  QuestionRecord,
} from '../shared/scoring';

const router = Router();

const GetPracticeQuestionsSchema = z.object({
  examId: z.string().min(1),
  subjectId: z.string().min(1),
  topicId: z.string().optional(),
  languageId: z.string().optional(),
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD', 'MIXED']).optional(),
  limit: z.number().int().min(1).max(50).default(15),
});

const StartExamAttemptSchema = z.object({
  scheduleId: z.string().optional(),
  questionSetId: z.string().optional(),
  questionIds: z.array(z.string().min(1)).max(100).optional(),
  customConfig: z
    .object({
      title: z.string().min(3).max(120),
      examId: z.string().min(1),
      subjectId: z.string().min(1),
      topicId: z.string().optional(),
      topicIds: z.array(z.string().min(1)).max(15).optional(),
      languageId: z.string().optional(),
      difficulty: z.enum(['EASY', 'MEDIUM', 'HARD', 'MIXED']).optional(),
      questionCount: z.number().int().min(1).max(100),
      durationMinutes: z.number().int().min(5).max(240),
      negativeMarks: z.number().min(0).max(2).default(0.33),
      mode: z.enum(['EXAM', 'PRACTICE']).default('PRACTICE'),
    })
    .optional(),
  proctoringConsentAccepted: z.boolean().optional(),
});

const SaveAnswerItemSchema = z.object({
  questionId: z.string().min(1),
  selectedOptionIds: z.array(z.string()),
  numericalAnswer: z.number().nullable().optional(),
  markedForReview: z.boolean().default(false),
  visited: z.boolean().default(true),
  timeSpentSeconds: z.number().min(0).default(0),
  clientUpdatedAt: z.number(),
});

const SaveExamAnswerBodySchema = z.object({
  attemptId: z.string().min(1).optional(),
  answer: SaveAnswerItemSchema,
});

const SyncExamAnswersBodySchema = z.object({
  attemptId: z.string().min(1).optional(),
  answers: z.array(SaveAnswerItemSchema).min(1).max(200),
});

const RestoreAttemptSchema = z.object({
  attemptId: z.string().optional(),
});

function sanitizeQuestion(
  docId: string,
  data: FirebaseFirestore.DocumentData
): QuestionRecord {
  const fallbackExamId =
    Array.isArray(data.examIds) && data.examIds.length > 0
      ? data.examIds[0]
      : 'upsc_cse';
  return {
    id: docId,
    examId: String(data.examId || fallbackExamId),
    subjectId: String(data.subjectId || 'general'),
    topicId: String(data.topicId || 'general'),
    languageId: String(data.languageId || 'en'),
    type: data.type || data.questionType || 'MCQ',
    difficulty: data.difficulty || 'MEDIUM',
    questionText: String(data.questionText),
    passageText: data.passageText ?? undefined,
    assertionText: data.assertionText ?? undefined,
    reasonText: data.reasonText ?? undefined,
    matchLeft: data.matchLeft ?? undefined,
    matchRight: data.matchRight ?? undefined,
    options: Array.isArray(data.options) ? data.options : [],
    marks: Number(data.marks ?? 2),
    negativeMarks: Number(data.negativeMarks ?? 0.66),
  };
}

async function queryApprovedQuestions(params: {
  examId: string;
  subjectId?: string;
  topicId?: string;
  languageId?: string;
  difficulty?: string;
  limit: number;
}): Promise<QuestionRecord[]> {
  let query: FirebaseFirestore.Query = db
    .collection('questions')
    .where('approvalStatus', '==', 'APPROVED')
    .where('examId', '==', params.examId);

  if (params.subjectId) {
    query = query.where('subjectId', '==', params.subjectId);
  }
  if (params.topicId) {
    query = query.where('topicId', '==', params.topicId);
  }

  const snap = await query.limit(params.limit * 3).get();
  let items = snap.docs.map((d) => sanitizeQuestion(d.id, d.data()));

  if (params.languageId) {
    const langFiltered = items.filter((q) => q.languageId === params.languageId);
    if (langFiltered.length > 0) items = langFiltered;
  }
  if (params.difficulty && params.difficulty !== 'MIXED') {
    const diffFiltered = items.filter((q) => q.difficulty === params.difficulty);
    if (diffFiltered.length > 0) items = diffFiltered;
  }

  if (items.length === 0 && params.subjectId) {
    const fallbackSnap = await db
      .collection('questions')
      .where('approvalStatus', '==', 'APPROVED')
      .where('subjectId', '==', params.subjectId)
      .limit(params.limit)
      .get();
    items = fallbackSnap.docs.map((d) => sanitizeQuestion(d.id, d.data()));
  }

  return items.slice(0, params.limit);
}

async function loadExplicitQuestionIdsForUser(
  uid: string,
  questionSetId?: string,
  explicitIds?: string[]
): Promise<{ questions: QuestionRecord[]; resolvedSetId: string | null }> {
  let targetIds = explicitIds ? [...explicitIds] : [];
  const resolvedSetId: string | null = questionSetId ?? null;

  if (questionSetId) {
    const setSnap = await db.collection('question_sets').doc(questionSetId).get();
    if (!setSnap.exists || setSnap.data()?.uid !== uid) {
      throw new ApiError(404, 'not-found', 'Generated question set was not found.');
    }
    const setIds = (setSnap.data()?.questionIds as string[]) || [];
    if (setIds.length > 0) {
      targetIds = setIds;
    }
  }

  if (targetIds.length === 0) {
    return { questions: [], resolvedSetId };
  }

  const snaps = await Promise.all(
    targetIds.map((id) => db.collection('questions').doc(id).get())
  );
  const questions = snaps
    .filter((snap) => {
      if (!snap.exists) return false;
      const d = snap.data()!;
      return d.approvalStatus === 'APPROVED' || d.createdByUid === uid;
    })
    .map((snap) => sanitizeQuestion(snap.id, snap.data()!));

  return { questions, resolvedSetId };
}

async function persistAnswerRecord(
  uid: string,
  attemptId: string,
  ans: z.infer<typeof SaveAnswerItemSchema>
) {
  const attemptRef = db.collection('exam_attempts').doc(attemptId);
  const attemptSnap = await attemptRef.get();
  if (!attemptSnap.exists || attemptSnap.data()?.uid !== uid) {
    throw new ApiError(404, 'not-found', 'Exam attempt not found.');
  }

  const attempt = attemptSnap.data()!;
  if (attempt.status !== 'IN_PROGRESS') {
    throw new ApiError(
      412,
      'failed-precondition',
      'Exam attempt has already been submitted.'
    );
  }

  const now = Date.now();
  const graceMs = 20_000;
  if (now > Number(attempt.serverDeadlineAt) + graceMs) {
    throw new ApiError(
      400,
      'failed-precondition',
      'Server exam timer has expired. Answers can no longer be modified.'
    );
  }

  const docId = `${attemptId}_${ans.questionId}`;
  await db
    .collection('student_answers')
    .doc(docId)
    .set(
      {
        id: docId,
        attemptId,
        uid,
        questionId: ans.questionId,
        selectedOptionIds: ans.selectedOptionIds,
        numericalAnswer: ans.numericalAnswer ?? null,
        markedForReview: ans.markedForReview,
        visited: ans.visited,
        timeSpentSeconds: ans.timeSpentSeconds,
        clientUpdatedAt: ans.clientUpdatedAt,
        serverUpdatedAt: now,
      },
      { merge: true }
    );
}

async function updateStudyProgress(
  uid: string,
  result: {
    correctCount: number;
    incorrectCount: number;
    timeSpentSeconds: number;
    subjectBreakdown: Array<{
      subjectId: string;
      correct: number;
      incorrect: number;
    }>;
    topicBreakdown: Array<{
      topicId: string;
      subjectId: string;
      totalQuestions: number;
      correct: number;
    }>;
  }
) {
  const today = new Date().toISOString().slice(0, 10);
  const solvedDelta = result.correctCount + result.incorrectCount;
  const progressRef = db.collection('study_progress').doc(uid);
  const profileRef = db.collection('student_profiles').doc(uid);

  await db.runTransaction(async (tx) => {
    const [progSnap, profSnap] = await Promise.all([
      tx.get(progressRef),
      tx.get(profileRef),
    ]);
    const prev = progSnap.exists ? progSnap.data()! : {};
    const isSameDay = prev.dailyDate === today;

    const subjectStats =
      (prev.subjectStats as Record<
        string,
        { solved: number; correct: number; timeSpentSeconds: number }
      >) ?? {};
    for (const sb of result.subjectBreakdown) {
      const cur = subjectStats[sb.subjectId] ?? {
        solved: 0,
        correct: 0,
        timeSpentSeconds: 0,
      };
      const solved = sb.correct + sb.incorrect;
      subjectStats[sb.subjectId] = {
        solved: cur.solved + solved,
        correct: cur.correct + sb.correct,
        timeSpentSeconds:
          cur.timeSpentSeconds +
          Math.round(
            result.timeSpentSeconds / Math.max(1, result.subjectBreakdown.length)
          ),
      };
    }

    const topicStats =
      (prev.topicStats as Record<
        string,
        { subjectId: string; solved: number; correct: number; timeSpentSeconds: number }
      >) ?? {};
    for (const tb of result.topicBreakdown) {
      const cur = topicStats[tb.topicId] ?? {
        subjectId: tb.subjectId,
        solved: 0,
        correct: 0,
        timeSpentSeconds: 0,
      };
      topicStats[tb.topicId] = {
        subjectId: tb.subjectId,
        solved: cur.solved + tb.totalQuestions,
        correct: cur.correct + tb.correct,
        timeSpentSeconds: cur.timeSpentSeconds,
      };
    }

    tx.set(
      progressRef,
      {
        uid,
        totalQuestionsSolved: Number(prev.totalQuestionsSolved || 0) + solvedDelta,
        totalCorrect: Number(prev.totalCorrect || 0) + result.correctCount,
        totalTimeSpentSeconds:
          Number(prev.totalTimeSpentSeconds || 0) + result.timeSpentSeconds,
        dailyDate: today,
        dailyQuestionsSolved:
          (isSameDay ? Number(prev.dailyQuestionsSolved || 0) : 0) + solvedDelta,
        dailyCorrect:
          (isSameDay ? Number(prev.dailyCorrect || 0) : 0) + result.correctCount,
        dailyTimeSpentSeconds:
          (isSameDay ? Number(prev.dailyTimeSpentSeconds || 0) : 0) +
          result.timeSpentSeconds,
        subjectStats,
        topicStats,
        updatedAt: Date.now(),
      },
      { merge: true }
    );

    if (profSnap.exists) {
      const prof = profSnap.data()!;
      const lastDate = prof.lastActiveDate as string | undefined;
      let streak = Number(prof.studyStreakDays || 0);
      if (lastDate !== today) {
        const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        streak = lastDate === yesterday ? streak + 1 : 1;
        tx.update(profileRef, {
          studyStreakDays: streak,
          lastActiveDate: today,
          updatedAt: Date.now(),
        });
      }
    }
  });
}

export async function finalizeAndGradeAttempt(attemptId: string, uid: string) {
  const existingResultSnap = await db.collection('exam_results').doc(attemptId).get();
  if (existingResultSnap.exists) {
    return existingResultSnap.data()!;
  }

  const attemptRef = db.collection('exam_attempts').doc(attemptId);
  const attemptSnap = await attemptRef.get();
  if (!attemptSnap.exists || attemptSnap.data()?.uid !== uid) {
    throw new ApiError(404, 'not-found', 'Exam attempt not found.');
  }

  const attempt = attemptSnap.data()!;
  const questionIds = (attempt.questionIds as string[]) || [];
  if (questionIds.length === 0) {
    throw new ApiError(412, 'failed-precondition', 'Attempt contains no questions.');
  }

  const [qSnaps, keySnaps, ansSnaps, subjSnaps, topicSnaps] = await Promise.all([
    Promise.all(questionIds.map((id) => db.collection('questions').doc(id).get())),
    Promise.all(questionIds.map((id) => db.collection('question_keys').doc(id).get())),
    db.collection('student_answers').where('attemptId', '==', attemptId).get(),
    db.collection('subjects').get(),
    db.collection('topics').get(),
  ]);

  const questions: QuestionRecord[] = qSnaps
    .filter((s) => s.exists)
    .map((s) => sanitizeQuestion(s.id, s.data()!));

  const keysById: Record<string, AnswerKeyRecord> = {};
  keySnaps.forEach((s) => {
    if (s.exists) {
      const d = s.data()!;
      keysById[s.id] = {
        questionId: s.id,
        correctOptionIds: Array.isArray(d.correctOptionIds) ? d.correctOptionIds : [],
        correctNumericalValue:
          typeof d.correctNumericalValue === 'number'
            ? d.correctNumericalValue
            : undefined,
        numericalTolerance:
          typeof d.numericalTolerance === 'number' ? d.numericalTolerance : 0.01,
        explanation: String(d.explanation || ''),
        concepts: Array.isArray(d.concepts) ? d.concepts : [],
        referenceSource: String(d.referenceSource || 'RankUP Curated Bank'),
      };
    }
  });

  const answersById: Record<string, AnswerRecord> = {};
  ansSnaps.forEach((s) => {
    const d = s.data();
    answersById[String(d.questionId)] = {
      questionId: String(d.questionId),
      selectedOptionIds: Array.isArray(d.selectedOptionIds)
        ? d.selectedOptionIds
        : [],
      numericalAnswer: typeof d.numericalAnswer === 'number' ? d.numericalAnswer : null,
      markedForReview: Boolean(d.markedForReview),
      visited: Boolean(d.visited),
      timeSpentSeconds: Number(d.timeSpentSeconds || 0),
    };
  });

  const subjectNames: Record<string, string> = {};
  subjSnaps.forEach((s) => {
    subjectNames[s.id] = String(s.data()?.name || s.id);
  });

  const topicNames: Record<string, string> = {};
  topicSnaps.forEach((s) => {
    topicNames[s.id] = String(s.data()?.name || s.id);
  });

  const graded = computeExamScore({
    questions,
    keysById,
    answersById,
    subjectNames,
    topicNames,
  });

  const now = Date.now();
  const wallElapsedSeconds = Math.max(
    1,
    Math.round(
      (Math.min(now, Number(attempt.serverDeadlineAt)) - Number(attempt.startedAt)) /
        1000
    )
  );
  const timeSpentSeconds =
    graded.timeSpentSeconds > 0 ? graded.timeSpentSeconds : wallElapsedSeconds;
  const passingMarks = Number(attempt.passingMarks || 0);

  const resultDoc = {
    attemptId,
    uid,
    scheduleId: String(attempt.scheduleId),
    examId: String(attempt.examId),
    examTitle: String(attempt.examTitle),
    mode: attempt.mode,
    totalQuestions: graded.totalQuestions,
    correctCount: graded.correctCount,
    incorrectCount: graded.incorrectCount,
    unansweredCount: graded.unansweredCount,
    positiveMarks: graded.positiveMarks,
    negativeMarks: graded.negativeMarks,
    totalMarksObtained: graded.totalMarksObtained,
    obtainedMarks: graded.totalMarksObtained,
    maxMarks: graded.maxMarks,
    totalMarks: graded.maxMarks,
    percentage: graded.percentage,
    passingMarks,
    passed: graded.totalMarksObtained >= passingMarks,
    accuracyPercentage: graded.accuracyPercentage,
    accuracy: graded.accuracyPercentage,
    timeSpentSeconds,
    subjectBreakdown: graded.subjectBreakdown,
    topicBreakdown: graded.topicBreakdown,
    difficultyBreakdown: graded.difficultyBreakdown,
    questionBreakdown: graded.questionBreakdown,
    submittedAt: now,
    createdAt: now,
  };

  await db.runTransaction(async (tx) => {
    const freshResult = await tx.get(db.collection('exam_results').doc(attemptId));
    if (freshResult.exists) return;

    tx.update(attemptRef, {
      status: now > Number(attempt.serverDeadlineAt) + 20_000 ? 'EXPIRED' : 'SUBMITTED',
      submittedAt: now,
    });
    tx.set(db.collection('exam_results').doc(attemptId), resultDoc);
  });

  await updateStudyProgress(uid, resultDoc);

  await createAndSendNotification({
    uid,
    title: 'Exam Result Published',
    body: `You scored ${resultDoc.totalMarksObtained}/${resultDoc.maxMarks} (${resultDoc.accuracyPercentage}% accuracy) in ${resultDoc.examTitle}.`,
    category: 'EXAM',
    actionRoute: `/results/${attemptId}`,
  });

  return resultDoc;
}

router.post(
  '/api/exams/practice-questions',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    await checkEntitlementOrFreeQuota(uid, 'AI_PRACTICE');

    const input = GetPracticeQuestionsSchema.parse(req.body);
    const questions = await queryApprovedQuestions({
      examId: input.examId,
      subjectId: input.subjectId,
      topicId: input.topicId,
      languageId: input.languageId,
      difficulty: input.difficulty,
      limit: input.limit,
    });

    res.json({ questions });
  })
);

router.post(
  '/api/exams/attempts/start',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = StartExamAttemptSchema.parse(req.body);

    let questions: QuestionRecord[] = [];
    let examId = '';
    let examTitle = '';
    let scheduleId = 'custom';
    let questionSetId: string | null = null;
    let durationMinutes = 30;
    let passingMarks = 0;
    let isProctored = false;
    let mode: 'EXAM' | 'PRACTICE' = 'EXAM';

    if (input.scheduleId) {
      const schedSnap = await db.collection('exam_schedules').doc(input.scheduleId).get();
      if (!schedSnap.exists) {
        throw new ApiError(404, 'not-found', 'Exam schedule not found.');
      }
      const sched = schedSnap.data()!;
      if (!sched.isFreePreview) {
        await requireActiveSubscription(uid);
      }

      scheduleId = schedSnap.id;
      examId = String(sched.examId);
      examTitle = String(sched.title);
      durationMinutes = Number(sched.durationMinutes || 60);
      passingMarks = Number(sched.passingMarks || 0);
      isProctored = Boolean(sched.isProctored);

      if (isProctored && !input.proctoringConsentAccepted) {
        throw new ApiError(
          412,
          'failed-precondition',
          'Explicit proctoring privacy consent is required before starting a proctored examination.'
        );
      }

      const qIds = Array.isArray(sched.questionIds)
        ? (sched.questionIds as string[])
        : [];
      if (qIds.length > 0) {
        const qSnaps = await Promise.all(
          qIds.map((id) => db.collection('questions').doc(id).get())
        );
        questions = qSnaps
          .filter((s) => s.exists)
          .map((s) => sanitizeQuestion(s.id, s.data()!));
      } else {
        questions = await queryApprovedQuestions({
          examId,
          subjectId: Array.isArray(sched.subjectIds) ? sched.subjectIds[0] : undefined,
          languageId: sched.languageId,
          difficulty: sched.difficulty,
          limit: Number(sched.questionCount || 20),
        });
      }
    } else if (input.customConfig) {
      const cfg = input.customConfig;
      examId = cfg.examId;
      examTitle = cfg.title;
      durationMinutes = cfg.durationMinutes;
      mode = cfg.mode;

      if (input.questionSetId || (input.questionIds && input.questionIds.length > 0)) {
        const explicit = await loadExplicitQuestionIdsForUser(
          uid,
          input.questionSetId,
          input.questionIds
        );
        questions = explicit.questions;
        questionSetId = explicit.resolvedSetId;
      }

      if (questions.length === 0) {
        await checkEntitlementOrFreeQuota(
          uid,
          mode === 'EXAM' ? 'PREMIUM_ONLY' : 'AI_PRACTICE'
        );

        const requestedTopics = Array.from(
          new Set([...(cfg.topicIds || []), ...(cfg.topicId ? [cfg.topicId] : [])])
        );

        if (requestedTopics.length > 1) {
          const perTopicLimit = Math.max(
            2,
            Math.ceil(cfg.questionCount / requestedTopics.length)
          );
          const batches = await Promise.all(
            requestedTopics.slice(0, 5).map((tId) =>
              queryApprovedQuestions({
                examId: cfg.examId,
                subjectId: cfg.subjectId,
                topicId: tId,
                languageId: cfg.languageId,
                difficulty: cfg.difficulty,
                limit: perTopicLimit,
              })
            )
          );
          const deduped = new Map<string, QuestionRecord>();
          for (const list of batches) {
            for (const q of list) {
              if (!deduped.has(q.id)) deduped.set(q.id, q);
            }
          }
          questions = Array.from(deduped.values()).slice(0, cfg.questionCount);
        }

        if (questions.length === 0) {
          questions = await queryApprovedQuestions({
            examId: cfg.examId,
            subjectId: cfg.subjectId,
            topicId: requestedTopics[0],
            languageId: cfg.languageId,
            difficulty: cfg.difficulty,
            limit: cfg.questionCount,
          });
        }
      }

      const maxMarks = questions.reduce((acc, q) => acc + q.marks, 0);
      passingMarks = Math.round(maxMarks * 0.4 * 100) / 100;
    } else {
      throw new ApiError(
        400,
        'invalid-argument',
        'Either scheduleId or customConfig is required.'
      );
    }

    if (questions.length === 0) {
      throw new ApiError(
        404,
        'not-found',
        'No approved questions available for this configuration yet. Ask an admin to seed or generate questions.'
      );
    }

    const now = Date.now();
    const serverDeadlineAt = now + durationMinutes * 60 * 1000;
    const attemptRef = db.collection('exam_attempts').doc();

    await attemptRef.set({
      id: attemptRef.id,
      uid,
      scheduleId,
      questionSetId,
      examId,
      examTitle,
      mode,
      isProctored,
      proctoringConsentAt: isProctored ? now : null,
      questionIds: questions.map((q) => q.id),
      durationMinutes,
      passingMarks,
      startedAt: now,
      serverDeadlineAt,
      status: 'IN_PROGRESS',
    });

    if (isProctored) {
      const profileSnap = await db.collection('student_profiles').doc(uid).get();
      await db.collection('proctoring_reports').doc(attemptRef.id).set({
        attemptId: attemptRef.id,
        uid,
        studentName: String(profileSnap.data()?.fullName || 'RankUP Aspirant'),
        examTitle,
        consentGivenAt: now,
        totalIncidents: 0,
        incidentCounts: {},
        riskLevel: 'LOW',
        reviewDecision: 'PENDING_REVIEW',
        updatedAt: now,
      });
    }

    res.json({
      attemptId: attemptRef.id,
      questionSetId,
      examId,
      examTitle,
      mode,
      isProctored,
      startedAt: now,
      serverDeadlineAt,
      durationMinutes,
      passingMarks,
      questions,
    });
  })
);

router.post(
  '/api/exams/attempts/restore',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = RestoreAttemptSchema.parse(req.body || {});

    let attemptSnap: FirebaseFirestore.DocumentSnapshot | null = null;
    if (input.attemptId) {
      const snap = await db.collection('exam_attempts').doc(input.attemptId).get();
      if (snap.exists && snap.data()?.uid === uid && snap.data()?.status === 'IN_PROGRESS') {
        attemptSnap = snap;
      }
    } else {
      const latestSnap = await db
        .collection('exam_attempts')
        .where('uid', '==', uid)
        .where('status', '==', 'IN_PROGRESS')
        .orderBy('startedAt', 'desc')
        .limit(1)
        .get();
      if (!latestSnap.empty) {
        attemptSnap = latestSnap.docs[0];
      }
    }

    if (!attemptSnap || !attemptSnap.exists) {
      res.json({ attempt: null });
      return;
    }

    const attempt = attemptSnap.data()!;
    const now = Date.now();
    if (now > Number(attempt.serverDeadlineAt || 0) + 15_000) {
      res.json({ attempt: null, expiredAttemptId: attemptSnap.id });
      return;
    }

    const questionIds = (attempt.questionIds as string[]) || [];
    const [qSnaps, ansSnaps] = await Promise.all([
      Promise.all(questionIds.map((id) => db.collection('questions').doc(id).get())),
      db.collection('student_answers').where('attemptId', '==', attemptSnap.id).get(),
    ]);

    const questions = qSnaps
      .filter((s) => s.exists)
      .map((s) => sanitizeQuestion(s.id, s.data()!));

    const savedAnswers: Record<string, unknown> = {};
    ansSnaps.forEach((doc) => {
      const d = doc.data();
      savedAnswers[String(d.questionId)] = {
        selectedOptionIds: d.selectedOptionIds || [],
        numericalAnswer: d.numericalAnswer ?? null,
        markedForReview: Boolean(d.markedForReview),
        visited: d.visited !== false,
        timeSpentSeconds: Number(d.timeSpentSeconds || 0),
      };
    });

    res.json({
      attempt: {
        attemptId: attemptSnap.id,
        examId: String(attempt.examId),
        examTitle: String(attempt.examTitle),
        mode: attempt.mode || 'PRACTICE',
        isProctored: Boolean(attempt.isProctored),
        startedAt: Number(attempt.startedAt),
        serverDeadlineAt: Number(attempt.serverDeadlineAt),
        durationMinutes: Number(attempt.durationMinutes || 30),
        passingMarks: Number(attempt.passingMarks || 0),
        questions,
        savedAnswers,
      },
    });
  })
);

router.post(
  '/api/exams/attempts/:attemptId/answer',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = SaveExamAnswerBodySchema.parse(req.body);
    const attemptId = String(req.params.attemptId || input.attemptId || '');
    if (!attemptId) {
      throw new ApiError(400, 'invalid-argument', 'attemptId is required.');
    }
    await persistAnswerRecord(uid, attemptId, input.answer);
    res.json({ saved: true, serverTime: Date.now() });
  })
);

router.post(
  '/api/exams/attempts/:attemptId/sync',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = SyncExamAnswersBodySchema.parse(req.body);
    const attemptId = String(req.params.attemptId || input.attemptId || '');
    if (!attemptId) {
      throw new ApiError(400, 'invalid-argument', 'attemptId is required.');
    }
    for (const ans of input.answers) {
      await persistAnswerRecord(uid, attemptId, ans);
    }
    res.json({ syncedCount: input.answers.length, serverTime: Date.now() });
  })
);

router.post(
  '/api/exams/attempts/:attemptId/submit',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const attemptId = String(req.params.attemptId || req.body?.attemptId || '');
    if (!attemptId) {
      throw new ApiError(400, 'invalid-argument', 'attemptId is required.');
    }
    const result = await finalizeAndGradeAttempt(attemptId, uid);
    res.json({ result });
  })
);

export async function runAutoSubmitExpiredAttemptsJob(): Promise<{
  processedCount: number;
}> {
  const cutoff = Date.now() - 25_000;
  const expiredSnap = await db
    .collection('exam_attempts')
    .where('status', '==', 'IN_PROGRESS')
    .where('serverDeadlineAt', '<', cutoff)
    .limit(100)
    .get();

  let processedCount = 0;
  for (const doc of expiredSnap.docs) {
    try {
      await finalizeAndGradeAttempt(doc.id, String(doc.data().uid));
      processedCount += 1;
    } catch (err) {
      console.error(`[rankup-api] Auto-submit failed for attempt ${doc.id}:`, err);
    }
  }
  return { processedCount };
}

export default router;
