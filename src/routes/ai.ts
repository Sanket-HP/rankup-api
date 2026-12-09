import { Router, Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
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
import { checkEntitlementOrFreeQuota } from '../utils/entitlements';
import {
  analyzeStudentPerformanceWithAI,
  askStructuredStudyAssistant,
  enforceAndTrackAIRateLimit,
  generateStructuredExplanation,
  generateStructuredQuestions,
} from '../services/aiService';
import { QuestionType } from '../shared/scoring';

const router = Router();

const GenerateQuestionsSchema = z.object({
  examId: z.string().min(1),
  examName: z.string().min(2).max(120).optional(),
  subjectId: z.string().min(1),
  subjectName: z.string().min(2).max(120).optional(),
  topicId: z.string().optional(),
  topicIds: z.array(z.string().min(1)).max(15).optional(),
  topicName: z.string().max(120).optional(),
  topicNames: z.array(z.string().min(1).max(120)).max(15).optional(),
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']).default('MEDIUM'),
  languageId: z.string().default('en'),
  languageName: z.string().max(60).optional(),
  preparationLevel: z
    .enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'REPEAT_ASPIRANT'])
    .optional(),
  questionType: z
    .enum([
      'MCQ',
      'MSQ',
      'TRUE_FALSE',
      'ASSERTION_REASON',
      'MATCH_FOLLOWING',
      'PASSAGE',
      'NUMERICAL',
    ])
    .default('MCQ'),
  count: z.number().int().min(1).max(20).default(5),
});

const ExplainAnswerSchema = z.object({
  questionId: z.string().min(1),
  attemptId: z.string().min(1),
  languageName: z.string().default('English'),
  examName: z.string().default('Competitive Exam'),
});

const StudyAssistantSchema = z.object({
  question: z.string().trim().min(4).max(1200),
  examName: z.string().min(2).default('UPSC / State PSC'),
  languageName: z.string().min(2).default('English'),
  subjects: z.array(z.string()).max(15).default(['General Studies']),
});

const AnalyzePerformanceSchema = z.object({
  examName: z.string().default('Competitive Exam'),
});

function sanitizeQuestionForClient(docData: Record<string, unknown>, id: string) {
  return {
    id,
    examId:
      (docData.examId as string) ||
      (Array.isArray(docData.examIds) ? docData.examIds[0] : ''),
    examIds: docData.examIds ?? [],
    subjectId: docData.subjectId,
    topicId: docData.topicId,
    topicName: docData.topicName ?? null,
    languageId: docData.languageId,
    difficulty: docData.difficulty,
    type: (docData.type as string) || (docData.questionType as string) || 'MCQ',
    questionType: docData.questionType,
    questionText: docData.questionText,
    passageText: docData.passageText ?? null,
    assertionText: docData.assertionText ?? null,
    reasonText: docData.reasonText ?? null,
    options: docData.options ?? [],
    marks: docData.marks ?? 2,
    negativeMarks: docData.negativeMarks ?? 0.66,
    source: docData.source ?? 'AI_GENERATED',
  };
}

router.post(
  '/api/ai/generate-questions',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = GenerateQuestionsSchema.parse(req.body);

    const quota = await checkEntitlementOrFreeQuota(uid, 'AI_PRACTICE');
    const aiConfig = await enforceAndTrackAIRateLimit(uid, 'QUESTION_GEN');

    const resolvedTopicIds = Array.from(
      new Set([
        ...(input.topicIds || []),
        ...(input.topicId ? [input.topicId] : []),
      ])
    );

    const [profileSnap, examSnap, subjectSnap, langSnap] = await Promise.all([
      db.collection('student_profiles').doc(uid).get(),
      db.collection('examinations').doc(input.examId).get(),
      db.collection('subjects').doc(input.subjectId).get(),
      db.collection('languages').doc(input.languageId).get(),
    ]);

    const profileData = profileSnap.exists ? profileSnap.data()! : {};
    const examName =
      input.examName || (examSnap.data()?.name as string) || input.examId.toUpperCase();
    const subjectName =
      input.subjectName || (subjectSnap.data()?.name as string) || input.subjectId;
    const languageName =
      input.languageName || (langSnap.data()?.name as string) || 'English';
    const preparationLevel =
      input.preparationLevel || (profileData.preparationLevel as string) || 'INTERMEDIATE';

    let resolvedTopicNames = Array.from(
      new Set([
        ...(input.topicNames || []),
        ...(input.topicName ? [input.topicName] : []),
      ])
    );

    if (resolvedTopicIds.length > 0 && resolvedTopicNames.length === 0) {
      const topicDocs = await Promise.all(
        resolvedTopicIds.map((tId) => db.collection('topics').doc(tId).get())
      );
      resolvedTopicNames = topicDocs
        .map((snap, idx) =>
          snap.exists ? (snap.data()?.name as string) : resolvedTopicIds[idx]
        )
        .filter(Boolean);
    }
    if (resolvedTopicNames.length === 0) {
      resolvedTopicNames = [subjectName];
    }

    const existingSnaps = await db
      .collection('questions')
      .where('subjectId', '==', input.subjectId)
      .orderBy('createdAt', 'desc')
      .limit(20)
      .get();
    const existingStems = existingSnaps.docs
      .map((d) => String(d.data().questionText || ''))
      .filter(Boolean);

    const aiResult = await generateStructuredQuestions({
      geminiApiKey: env.geminiApiKey,
      openAIApiKey: env.openAIApiKey,
      uid,
      model: aiConfig.defaultModel,
      examName,
      subjectName,
      topicNames: resolvedTopicNames,
      difficulty: input.difficulty,
      languageName,
      questionType: input.questionType as QuestionType,
      count: input.count,
      preparationLevel,
      existingStems,
    });

    const now = Date.now();
    const batch = db.batch();
    const setRef = db.collection('question_sets').doc();
    const createdQuestionIds: string[] = [];
    const createdQuestions: Record<string, unknown>[] = [];
    const primaryTopicId = resolvedTopicIds[0] || `${input.subjectId}_general`;

    aiResult.questions.forEach((genQ, idx) => {
      const qRef = db.collection('questions').doc();
      const keyRef = db.collection('question_keys').doc(qRef.id);
      const assignedTopicId =
        resolvedTopicIds.length > 0
          ? resolvedTopicIds[idx % resolvedTopicIds.length]
          : primaryTopicId;

      const publicDoc: Record<string, unknown> = {
        id: qRef.id,
        questionSetId: setRef.id,
        createdByUid: uid,
        examId: input.examId,
        examIds: [input.examId],
        subjectId: input.subjectId,
        topicId: assignedTopicId,
        topicName:
          genQ.topic || resolvedTopicNames[idx % resolvedTopicNames.length] || subjectName,
        languageId: input.languageId,
        difficulty: genQ.difficulty,
        type: input.questionType,
        questionType: input.questionType,
        questionText: genQ.questionText,
        passageText: genQ.passageText ?? null,
        assertionText: genQ.assertionText ?? null,
        reasonText: genQ.reasonText ?? null,
        options: genQ.options,
        marks: 2,
        negativeMarks: input.questionType === 'NUMERICAL' ? 0 : 0.66,
        source: 'AI_GENERATED',
        aiProvider: aiResult.provider,
        aiModel: aiResult.modelUsed,
        approvalStatus: 'AI_PRACTICE',
        isActive: true,
        usageCount: 1,
        createdAt: now,
        updatedAt: now,
      };

      const keyDoc = {
        questionId: qRef.id,
        questionType: input.questionType,
        correctOptionIds: genQ.correctOptionIds,
        correctNumericalValue: genQ.correctNumericalValue ?? null,
        explanation: genQ.explanation,
        distractorExplanations: genQ.distractorExplanations,
        concepts: genQ.concepts,
        examTip: genQ.examTip,
        referenceSource: genQ.referenceSource,
        verifiedByAdmin: false,
        updatedAt: now,
      };

      batch.set(qRef, publicDoc);
      batch.set(keyRef, keyDoc);
      createdQuestionIds.push(qRef.id);
      createdQuestions.push(sanitizeQuestionForClient(publicDoc, qRef.id));
    });

    batch.set(setRef, {
      id: setRef.id,
      uid,
      examId: input.examId,
      examName,
      subjectId: input.subjectId,
      subjectName,
      topicIds: resolvedTopicIds,
      topicNames: resolvedTopicNames,
      difficulty: input.difficulty,
      languageId: input.languageId,
      languageName,
      questionType: input.questionType,
      preparationLevel,
      questionIds: createdQuestionIds,
      questionCount: createdQuestionIds.length,
      provider: aiResult.provider,
      model: aiResult.modelUsed,
      createdAt: now,
    });

    const logRef = db.collection('ai_generation_logs').doc();
    batch.set(logRef, {
      id: logRef.id,
      uid,
      questionSetId: setRef.id,
      examId: input.examId,
      subjectId: input.subjectId,
      topicIds: resolvedTopicIds,
      topicNames: resolvedTopicNames,
      difficulty: input.difficulty,
      languageId: input.languageId,
      questionType: input.questionType,
      requestedCount: input.count,
      generatedCount: createdQuestionIds.length,
      provider: aiResult.provider,
      model: aiResult.modelUsed,
      promptTokens: aiResult.promptTokens,
      completionTokens: aiResult.completionTokens,
      createdAt: now,
    });

    await batch.commit();

    res.json({
      questionSetId: setRef.id,
      questionIds: createdQuestionIds,
      questions: createdQuestions,
      cached: false,
      provider: aiResult.provider,
      model: aiResult.modelUsed,
      tier: quota.tier,
      remainingFreeToday: quota.remainingFreeToday,
    });
  })
);

router.post(
  '/api/ai/explain-answer',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = ExplainAnswerSchema.parse(req.body);

    const attemptSnap = await db.collection('exam_attempts').doc(input.attemptId).get();
    if (!attemptSnap.exists || attemptSnap.data()?.uid !== uid) {
      throw new ApiError(404, 'not-found', 'Exam attempt not found.');
    }
    if (attemptSnap.data()?.status === 'IN_PROGRESS') {
      throw new ApiError(
        412,
        'failed-precondition',
        'Explanations unlock only after exam submission.'
      );
    }

    const cacheId = `${input.questionId}_${input.languageName.toLowerCase().replace(/\s+/g, '_')}`;
    const cacheRef = db.collection('ai_explanation_cache').doc(cacheId);
    const cacheSnap = await cacheRef.get();

    const answerDoc = await db
      .collection('student_answers')
      .doc(`${input.attemptId}_${input.questionId}`)
      .get();
    const studentSelectedIds = (answerDoc.data()?.selectedOptionIds as string[]) || [];

    if (cacheSnap.exists && cacheSnap.data()?.explanation) {
      res.json({
        ...(cacheSnap.data()!.explanation as Record<string, unknown>),
        cached: true,
        studentSelectedIds,
      });
      return;
    }

    await checkEntitlementOrFreeQuota(uid, 'AI_PRACTICE');
    const aiConfig = await enforceAndTrackAIRateLimit(uid, 'REQUEST');
    const [qSnap, keySnap] = await Promise.all([
      db.collection('questions').doc(input.questionId).get(),
      db.collection('question_keys').doc(input.questionId).get(),
    ]);
    if (!qSnap.exists || !keySnap.exists) {
      throw new ApiError(404, 'not-found', 'Question data not found.');
    }

    const q = qSnap.data()!;
    const key = keySnap.data()!;

    const explanation = await generateStructuredExplanation({
      geminiApiKey: env.geminiApiKey,
      openAIApiKey: env.openAIApiKey,
      uid,
      model: aiConfig.defaultModel,
      examName: input.examName,
      languageName: input.languageName,
      questionText: String(q.questionText),
      options: (q.options as { id: string; text: string }[]) || [],
      correctOptionIds: (key.correctOptionIds as string[]) || [],
      studentSelectedIds,
      referenceSource: String(key.referenceSource || 'NCERT / Standard Syllabus'),
    });

    await cacheRef.set({
      questionId: input.questionId,
      languageName: input.languageName,
      explanation,
      updatedAt: Date.now(),
    });

    res.json({
      ...explanation,
      cached: false,
      studentSelectedIds,
    });
  })
);

router.post(
  '/api/ai/study-assistant',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = StudyAssistantSchema.parse(req.body);

    const quota = await checkEntitlementOrFreeQuota(uid, 'AI_PRACTICE');
    const aiConfig = await enforceAndTrackAIRateLimit(uid, 'REQUEST');

    const response = await askStructuredStudyAssistant({
      geminiApiKey: env.geminiApiKey,
      openAIApiKey: env.openAIApiKey,
      uid,
      model: aiConfig.defaultModel,
      examName: input.examName,
      languageName: input.languageName,
      subjects: input.subjects,
      question: input.question,
    });

    const convRef = db.collection('ai_study_chats').doc();
    await convRef.set({
      id: convRef.id,
      uid,
      question: input.question,
      response,
      createdAt: Date.now(),
    });

    res.json({
      ...response,
      tier: quota.tier,
      remainingFreeToday: quota.remainingFreeToday,
    });
  })
);

router.post(
  '/api/ai/analyze-performance',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = AnalyzePerformanceSchema.parse(req.body || {});

    await checkEntitlementOrFreeQuota(uid, 'AI_PRACTICE');
    const aiConfig = await enforceAndTrackAIRateLimit(uid, 'REQUEST');

    const resultsSnap = await db
      .collection('exam_results')
      .where('uid', '==', uid)
      .orderBy('createdAt', 'desc')
      .limit(10)
      .get();

    if (resultsSnap.empty) {
      throw new ApiError(
        412,
        'failed-precondition',
        'Complete at least one exam or practice session before requesting AI performance analysis.'
      );
    }

    const recentResults = resultsSnap.docs.map((d) => {
      const r = d.data();
      return {
        examTitle: r.examTitle,
        obtainedMarks: r.obtainedMarks ?? r.totalMarksObtained,
        totalMarks: r.totalMarks ?? r.maxMarks,
        accuracy: r.accuracy ?? r.accuracyPercentage,
        timeSpentSeconds: r.timeSpentSeconds,
        subjectBreakdown: r.subjectBreakdown,
        topicBreakdown: r.topicBreakdown,
        difficultyBreakdown: r.difficultyBreakdown,
      };
    });

    const progressSnap = await db.collection('study_progress').doc(uid).get();
    const analysis = await analyzeStudentPerformanceWithAI({
      geminiApiKey: env.geminiApiKey,
      openAIApiKey: env.openAIApiKey,
      uid,
      model: aiConfig.defaultModel,
      examName: input.examName,
      metricsSummary: {
        recentResults,
        overallStats: progressSnap.exists ? progressSnap.data() : {},
      },
    });

    await db
      .collection('student_profiles')
      .doc(uid)
      .set(
        {
          latestAIAnalysis: {
            ...analysis,
            generatedAt: Date.now(),
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

    res.json(analysis);
  })
);

export default router;
