import { Router, Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { db } from '../config/firebase';
import {
  AuthenticatedRequest,
  getAuthUid,
  requireAuthMiddleware,
} from '../middleware/auth';
import { asyncHandler } from '../middleware/errorHandler';
import { createAndSendNotification } from '../utils/notifications';
import {
  CORE_EXAMINATIONS,
  CORE_SUBJECTS,
  INDIAN_STATES,
  SUPPORTED_LANGUAGES,
} from '../shared/seedCatalog';

const router = Router();

const UpsertProfileSchema = z.object({
  fullName: z.string().trim().min(2).max(100),
  email: z.string().email().optional(),
  mobileNumber: z.string().trim().max(20).optional(),
  stateId: z.string().min(1),
  stateName: z.string().min(1),
  city: z.string().trim().min(1).max(80),
  educationLevel: z.string().trim().min(1).max(80),
  selectedExamId: z.string().min(1),
  selectedExamName: z.string().min(1),
  preferredLanguageId: z.string().min(1),
  preferredLanguageName: z.string().min(1),
  selectedSubjectIds: z.array(z.string().min(1)).min(1),
  selectedTopicIds: z.array(z.string().min(1)).optional(),
  difficultyPreference: z.enum(['EASY', 'MEDIUM', 'HARD', 'MIXED']).default('MEDIUM'),
  dailyStudyTarget: z.number().int().min(5).max(300).default(30),
  targetExamDate: z.string().max(40).optional().nullable(),
  preparationLevel: z
    .enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'REPEAT_ASPIRANT'])
    .default('INTERMEDIATE'),
  onboardingStep: z.number().int().min(1).max(5).default(5),
  onboardingCompleted: z.boolean().default(true),
});

const RegisterFcmTokenSchema = z.object({
  token: z.string().min(10).max(1000),
  platform: z.enum(['android', 'ios', 'web']).default('android'),
  deviceId: z.string().max(120).optional(),
});

router.post(
  '/api/profile',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = UpsertProfileSchema.parse(req.body);
    const now = Date.now();

    const batch = db.batch();
    batch.set(
      db.collection('student_profiles').doc(uid),
      {
        uid,
        fullName: input.fullName,
        email: input.email || req.auth?.email || '',
        mobileNumber: input.mobileNumber || '',
        stateId: input.stateId,
        stateName: input.stateName,
        city: input.city,
        educationLevel: input.educationLevel,
        selectedExamId: input.selectedExamId,
        selectedExamName: input.selectedExamName,
        preferredLanguageId: input.preferredLanguageId,
        preferredLanguageName: input.preferredLanguageName,
        selectedSubjectIds: input.selectedSubjectIds,
        selectedTopicIds: input.selectedTopicIds || [],
        difficultyPreference: input.difficultyPreference,
        dailyStudyTarget: input.dailyStudyTarget,
        targetExamDate: input.targetExamDate || null,
        preparationLevel: input.preparationLevel,
        onboardingStep: input.onboardingStep,
        onboardingCompleted: input.onboardingCompleted,
        updatedAt: now,
      },
      { merge: true }
    );

    batch.set(
      db.collection('users').doc(uid),
      {
        uid,
        fullName: input.fullName,
        mobileNumber: input.mobileNumber || null,
        updatedAt: now,
      },
      { merge: true }
    );

    await batch.commit();
    res.json({
      saved: true,
      uid,
      onboardingCompleted: input.onboardingCompleted,
    });
  })
);

router.get(
  '/api/catalog',
  requireAuthMiddleware,
  asyncHandler(async (_req: AuthenticatedRequest, res: Response) => {
    const [examSnap, subjectSnap, topicSnap, langSnap, stateSnap] = await Promise.all([
      db.collection('examinations').where('isActive', '==', true).get(),
      db.collection('subjects').where('isActive', '==', true).get(),
      db.collection('topics').where('isActive', '==', true).get(),
      db.collection('languages').where('isActive', '==', true).get(),
      db.collection('states').where('isActive', '==', true).get(),
    ]);

    const fallbackTopics = CORE_SUBJECTS.flatMap((s) =>
      s.topics.map((t) => ({ id: t.id, subjectId: s.id, name: t.name, isActive: true }))
    );

    res.json({
      examinations: examSnap.empty ? CORE_EXAMINATIONS : examSnap.docs.map((d) => d.data()),
      subjects: subjectSnap.empty ? CORE_SUBJECTS : subjectSnap.docs.map((d) => d.data()),
      topics: topicSnap.empty ? fallbackTopics : topicSnap.docs.map((d) => d.data()),
      languages: langSnap.empty ? SUPPORTED_LANGUAGES : langSnap.docs.map((d) => d.data()),
      states: stateSnap.empty ? INDIAN_STATES : stateSnap.docs.map((d) => d.data()),
    });
  })
);

router.post(
  '/api/notifications/fcm-token',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = RegisterFcmTokenSchema.parse(req.body);
    const now = Date.now();
    const docId = `${uid}_${input.platform}`;

    const batch = db.batch();
    batch.set(
      db.collection('fcm_tokens').doc(docId),
      {
        id: docId,
        uid,
        token: input.token,
        platform: input.platform,
        deviceId: input.deviceId || null,
        isActive: true,
        updatedAt: now,
      },
      { merge: true }
    );
    batch.set(
      db.collection('users').doc(uid),
      {
        fcmTokens: FieldValue.arrayUnion(input.token),
        updatedAt: now,
      },
      { merge: true }
    );
    await batch.commit();

    res.json({ registered: true, id: docId });
  })
);

export async function runSendStudyRemindersJob(): Promise<{ sentCount: number }> {
  const profilesSnap = await db
    .collection('student_profiles')
    .where('onboardingCompleted', '==', true)
    .limit(200)
    .get();

  const today = new Date().toISOString().slice(0, 10);
  let sentCount = 0;

  for (const profileDoc of profilesSnap.docs) {
    const profile = profileDoc.data();
    const uid = profileDoc.id;
    const progressSnap = await db.collection('study_progress').doc(uid).get();
    const progress = progressSnap.exists ? progressSnap.data()! : {};
    if (progress.dailyDate === today && Number(progress.dailyQuestionsSolved || 0) > 0) {
      continue;
    }

    const target = Number(profile.dailyStudyTarget || 30);
    const examName = String(profile.selectedExamName || 'your target exam');
    await createAndSendNotification({
      uid,
      title: 'Daily Study Reminder',
      body: `Keep your streak alive! Aim for ${target} practice questions for ${examName} today.`,
      category: 'SYSTEM',
      actionRoute: 'Practice',
    });
    sentCount += 1;
  }

  return { sentCount };
}

export default router;
