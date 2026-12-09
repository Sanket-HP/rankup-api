import { Router, Response } from 'express';
import { z } from 'zod';
import { adminAuth, db } from '../config/firebase';
import {
  assertAdminUser,
  AuthenticatedRequest,
  getAuthUid,
  requireAdminMiddleware,
  requireAuthMiddleware,
} from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { ApiError } from '../utils/errors';
import { createAndSendNotification } from '../utils/notifications';
import {
  CORE_EXAMINATIONS,
  CORE_SUBJECTS,
  CURATED_SEED_QUESTIONS,
  INDIAN_STATES,
  SUPPORTED_LANGUAGES,
} from '../shared/seedCatalog';

const router = Router();

const SetUserRoleSchema = z.object({
  targetUid: z.string().min(1),
  role: z.enum(['student', 'admin']),
});

const UpsertQuestionSchema = z.object({
  id: z.string().optional(),
  examId: z.string().min(1),
  subjectId: z.string().min(1),
  topicId: z.string().min(1),
  languageId: z.string().default('en'),
  type: z.enum([
    'MCQ',
    'MSQ',
    'TRUE_FALSE',
    'ASSERTION_REASON',
    'MATCH_FOLLOWING',
    'PASSAGE',
    'NUMERICAL',
  ]),
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']),
  questionText: z.string().min(6),
  passageText: z.string().optional(),
  assertionText: z.string().optional(),
  reasonText: z.string().optional(),
  options: z.array(z.object({ id: z.string().min(1), text: z.string().min(1) })),
  correctOptionIds: z.array(z.string()),
  correctNumericalValue: z.number().nullable().optional(),
  numericalTolerance: z.number().min(0).optional(),
  marks: z.number().positive().default(2),
  negativeMarks: z.number().min(0).default(0.66),
  explanation: z.string().min(8),
  concepts: z.array(z.string()).default([]),
  referenceSource: z.string().default('RankUP Editorial Team'),
  source: z.enum(['CURATED', 'IMPORTED', 'AI_GENERATED']).default('CURATED'),
  approvalStatus: z.enum(['APPROVED', 'PENDING_REVIEW', 'REJECTED']).default('APPROVED'),
});

const ImportQuestionsBatchSchema = z.object({
  questions: z.array(UpsertQuestionSchema).min(1).max(200),
});

const ReviewAIQuestionSchema = z.object({
  questionId: z.string().min(1),
  approvalStatus: z.enum(['APPROVED', 'REJECTED']),
});

const AdminReviewProctoringSchema = z.object({
  attemptId: z.string().min(1),
  decision: z.enum([
    'CLEARED',
    'FLAGGED_WARNING',
    'INVALIDATED_BY_HUMAN_REVIEW',
    'APPEAL_ACCEPTED',
    'APPEAL_REJECTED',
  ]),
  reviewNotes: z.string().trim().min(3).max(1000),
});

router.post(
  '/api/admin/users/role',
  requireAuthMiddleware,
  requireAdminMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const input = SetUserRoleSchema.parse(req.body);

    await adminAuth.setCustomUserClaims(input.targetUid, {
      role: input.role,
      admin: input.role === 'admin',
    });
    await db.collection('users').doc(input.targetUid).set(
      {
        role: input.role,
        updatedAt: Date.now(),
      },
      { merge: true }
    );

    res.json({ targetUid: input.targetUid, role: input.role });
  })
);

router.post(
  '/api/admin/seed-catalog',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const existingExams = await db.collection('examinations').limit(1).get();
    if (!existingExams.empty) {
      await assertAdminUser(req);
    }

    const now = Date.now();
    const batch = db.batch();

    for (const st of INDIAN_STATES) {
      batch.set(
        db.collection('states').doc(st.id),
        { ...st, isActive: true },
        { merge: true }
      );
    }
    for (const lang of SUPPORTED_LANGUAGES) {
      batch.set(
        db.collection('languages').doc(lang.id),
        { ...lang, isActive: true },
        { merge: true }
      );
    }
    for (const subj of CORE_SUBJECTS) {
      batch.set(
        db.collection('subjects').doc(subj.id),
        {
          id: subj.id,
          name: subj.name,
          code: subj.code,
          description: subj.description,
          isActive: true,
        },
        { merge: true }
      );
      for (const topic of subj.topics) {
        batch.set(
          db.collection('topics').doc(topic.id),
          {
            id: topic.id,
            subjectId: subj.id,
            name: topic.name,
            isActive: true,
          },
          { merge: true }
        );
      }
    }

    for (const exam of CORE_EXAMINATIONS) {
      const examPayload = {
        ...exam,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      };
      batch.set(db.collection('examinations').doc(exam.id), examPayload, { merge: true });
      batch.set(db.collection('exams').doc(exam.id), examPayload, { merge: true });
    }

    for (const item of CURATED_SEED_QUESTIONS) {
      const qRef = db.collection('questions').doc(item.id);
      const keyRef = db.collection('question_keys').doc(item.id);

      batch.set(
        qRef,
        {
          id: item.id,
          examId: item.examId,
          subjectId: item.subjectId,
          topicId: item.topicId,
          languageId: item.languageId,
          type: item.type,
          difficulty: item.difficulty,
          questionText: item.questionText,
          passageText: item.passageText ?? null,
          assertionText: item.assertionText ?? null,
          reasonText: item.reasonText ?? null,
          options: item.options,
          marks: item.marks,
          negativeMarks: item.negativeMarks,
          source: 'CURATED',
          approvalStatus: 'APPROVED',
          createdAt: now,
        },
        { merge: true }
      );

      batch.set(
        keyRef,
        {
          questionId: item.id,
          correctOptionIds: item.correctOptionIds,
          correctNumericalValue: item.correctNumericalValue ?? null,
          numericalTolerance: 0.01,
          explanation: item.explanation,
          concepts: item.concepts,
          referenceSource: item.referenceSource,
          updatedAt: now,
        },
        { merge: true }
      );
    }

    const schedules = [
      {
        id: 'upsc_polity_mock_01',
        title: 'UPSC CSE Prelims: Indian Polity & Constitution Mock',
        description:
          'Timed full-standard Polity assessment with negative marking (-0.66).',
        examId: 'upsc_cse',
        examName: 'UPSC CSE',
        subjectIds: ['indian_polity'],
        topicIds: ['fundamental_rights', 'parliament_executive'],
        languageId: 'en',
        difficulty: 'MIXED',
        questionIds: CURATED_SEED_QUESTIONS.filter((q) => q.examId === 'upsc_cse').map(
          (q) => q.id
        ),
        questionCount: CURATED_SEED_QUESTIONS.filter((q) => q.examId === 'upsc_cse')
          .length,
        durationMinutes: 20,
        totalMarks:
          CURATED_SEED_QUESTIONS.filter((q) => q.examId === 'upsc_cse').length * 2,
        negativeMarkPerQuestion: 0.66,
        passingMarks: 4,
        isProctored: false,
        isFreePreview: true,
        scheduledStartAt: now - 3600_000,
        scheduledEndAt: now + 30 * 86400_000,
        status: 'LIVE',
        createdBy: uid,
        createdAt: now,
      },
      {
        id: 'mpsc_rajyaseva_proctored_01',
        title: 'MPSC Rajyaseva Proctored GS Scholarship Test',
        description:
          'Remotely proctored MPSC examination covering History, Polity & Maharashtra GK.',
        examId: 'mpsc',
        examName: 'MPSC',
        subjectIds: ['indian_polity', 'state_gk', 'modern_history'],
        topicIds: ['fundamental_rights', 'state_admin'],
        languageId: 'en',
        difficulty: 'MEDIUM',
        questionIds: CURATED_SEED_QUESTIONS.filter(
          (q) => q.examId === 'mpsc' || q.examId === 'upsc_cse'
        ).map((q) => q.id),
        questionCount: CURATED_SEED_QUESTIONS.filter(
          (q) => q.examId === 'mpsc' || q.examId === 'upsc_cse'
        ).length,
        durationMinutes: 25,
        totalMarks:
          CURATED_SEED_QUESTIONS.filter(
            (q) => q.examId === 'mpsc' || q.examId === 'upsc_cse'
          ).length * 2,
        negativeMarkPerQuestion: 0.5,
        passingMarks: 5,
        isProctored: true,
        isFreePreview: false,
        scheduledStartAt: now - 3600_000,
        scheduledEndAt: now + 30 * 86400_000,
        status: 'LIVE',
        createdBy: uid,
        createdAt: now,
      },
    ];

    for (const sc of schedules) {
      batch.set(db.collection('exam_schedules').doc(sc.id), sc, { merge: true });
    }

    batch.set(
      db.collection('system_config').doc('ai'),
      {
        defaultModel: 'gemini-2.5-flash',
        dailyUserRequestLimit: 40,
        dailyQuestionGenLimit: 25,
        enableCaching: true,
        updatedAt: now,
      },
      { merge: true }
    );

    await batch.commit();
    res.json({
      seeded: true,
      examinations: CORE_EXAMINATIONS.length,
      subjects: CORE_SUBJECTS.length,
      questions: CURATED_SEED_QUESTIONS.length,
    });
  })
);

router.post(
  '/api/admin/questions/upsert',
  requireAuthMiddleware,
  requireAdminMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const input = UpsertQuestionSchema.parse(req.body);
    const now = Date.now();
    const qRef = input.id
      ? db.collection('questions').doc(input.id)
      : db.collection('questions').doc();

    await db.runTransaction(async (tx) => {
      tx.set(
        qRef,
        {
          id: qRef.id,
          examId: input.examId,
          subjectId: input.subjectId,
          topicId: input.topicId,
          languageId: input.languageId,
          type: input.type,
          difficulty: input.difficulty,
          questionText: input.questionText,
          passageText: input.passageText ?? null,
          assertionText: input.assertionText ?? null,
          reasonText: input.reasonText ?? null,
          options: input.options,
          marks: input.marks,
          negativeMarks: input.negativeMarks,
          source: input.source,
          approvalStatus: input.approvalStatus,
          createdAt: now,
        },
        { merge: true }
      );
      tx.set(
        db.collection('question_keys').doc(qRef.id),
        {
          questionId: qRef.id,
          correctOptionIds: input.correctOptionIds,
          correctNumericalValue: input.correctNumericalValue ?? null,
          numericalTolerance: input.numericalTolerance ?? 0.01,
          explanation: input.explanation,
          concepts: input.concepts,
          referenceSource: input.referenceSource,
          updatedAt: now,
        },
        { merge: true }
      );
    });

    res.json({ id: qRef.id });
  })
);

router.post(
  '/api/admin/questions/import',
  requireAuthMiddleware,
  requireAdminMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const input = ImportQuestionsBatchSchema.parse(req.body);
    const now = Date.now();
    const batch = db.batch();

    for (const item of input.questions) {
      const qRef = db.collection('questions').doc();
      batch.set(qRef, {
        id: qRef.id,
        examId: item.examId,
        subjectId: item.subjectId,
        topicId: item.topicId,
        languageId: item.languageId,
        type: item.type,
        difficulty: item.difficulty,
        questionText: item.questionText,
        passageText: item.passageText ?? null,
        assertionText: item.assertionText ?? null,
        reasonText: item.reasonText ?? null,
        options: item.options,
        marks: item.marks,
        negativeMarks: item.negativeMarks,
        source: 'IMPORTED',
        approvalStatus: item.approvalStatus ?? 'APPROVED',
        createdAt: now,
      });
      batch.set(db.collection('question_keys').doc(qRef.id), {
        questionId: qRef.id,
        correctOptionIds: item.correctOptionIds,
        correctNumericalValue: item.correctNumericalValue ?? null,
        numericalTolerance: item.numericalTolerance ?? 0.01,
        explanation: item.explanation,
        concepts: item.concepts,
        referenceSource: item.referenceSource,
        updatedAt: now,
      });
    }

    await batch.commit();
    res.json({ importedCount: input.questions.length });
  })
);

router.post(
  '/api/admin/questions/review',
  requireAuthMiddleware,
  requireAdminMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const input = ReviewAIQuestionSchema.parse(req.body);

    const ref = db.collection('questions').doc(input.questionId);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new ApiError(404, 'not-found', 'Question not found.');
    }

    await ref.update({ approvalStatus: input.approvalStatus });
    res.json({ id: input.questionId, approvalStatus: input.approvalStatus });
  })
);

router.post(
  '/api/admin/proctoring/review',
  requireAuthMiddleware,
  requireAdminMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const adminUid = getAuthUid(req);
    const input = AdminReviewProctoringSchema.parse(req.body);

    const reportRef = db.collection('proctoring_reports').doc(input.attemptId);
    const snap = await reportRef.get();
    if (!snap.exists) {
      throw new ApiError(404, 'not-found', 'Proctoring report not found.');
    }

    const now = Date.now();
    const report = snap.data()!;
    await reportRef.update({
      reviewDecision: input.decision,
      reviewNotes: input.reviewNotes,
      reviewedBy: adminUid,
      reviewedAt: now,
      updatedAt: now,
    });

    await createAndSendNotification({
      uid: String(report.uid),
      title: 'Proctoring Review Updated',
      body: `Your examination proctoring report for ${report.examTitle} was reviewed: ${input.decision}.`,
      category: 'PROCTORING',
      actionRoute: `/results/${input.attemptId}`,
    });

    res.json({ updated: true, decision: input.decision });
  })
);

router.get(
  '/api/admin/metrics',
  requireAuthMiddleware,
  requireAdminMiddleware,
  asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
    const [
      studentsCountSnap,
      activeSubsSnap,
      expiredSubsSnap,
      attemptsCountSnap,
      capturedPaymentsSnap,
      aiUsageSnap,
    ] = await Promise.all([
      db.collection('student_profiles').count().get(),
      db.collection('subscriptions').where('status', '==', 'ACTIVE').count().get(),
      db.collection('subscriptions').where('status', '==', 'EXPIRED').count().get(),
      db.collection('exam_attempts').count().get(),
      db
        .collection('payments')
        .where('status', '==', 'CAPTURED')
        .where('createdAt', '>=', Date.now() - 30 * 86400_000)
        .get(),
      db
        .collection('ai_usage')
        .where('createdAt', '>=', Date.now() - 30 * 86400_000)
        .get(),
    ]);

    const monthlyRevenueINR = capturedPaymentsSnap.docs.reduce(
      (sum, d) => sum + Number(d.data().amountPaise || 0) / 100,
      0
    );

    let totalTokens30d = 0;
    let totalAICostUSD30d = 0;
    aiUsageSnap.docs.forEach((d) => {
      totalTokens30d += Number(d.data().totalTokens || 0);
      totalAICostUSD30d += Number(d.data().estimatedCostUSD || 0);
    });

    res.json({
      totalStudents: studentsCountSnap.data().count,
      activeSubscriptions: activeSubsSnap.data().count,
      expiredSubscriptions: expiredSubsSnap.data().count,
      monthlyRevenueINR: Math.round(monthlyRevenueINR * 100) / 100,
      totalExamAttempts: attemptsCountSnap.data().count,
      totalTokens30d,
      totalAICostUSD30d: Math.round(totalAICostUSD30d * 10000) / 10000,
    });
  })
);

export default router;
