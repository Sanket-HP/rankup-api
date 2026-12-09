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
import {
  getAISystemConfig,
  summarizeProctoringEventsWithAI,
} from '../services/aiService';

const router = Router();

const ProctoringEventBatchSchema = z.object({
  attemptId: z.string().min(1),
  events: z
    .array(
      z.object({
        type: z.enum([
          'CAMERA_PERMISSION_GRANTED',
          'CAMERA_PERMISSION_DENIED',
          'FACE_PRESENT',
          'FACE_MISSING',
          'MULTIPLE_FACES',
          'TAB_SWITCH',
          'FULLSCREEN_EXIT',
          'CAMERA_INTERRUPTED',
        ]),
        severity: z.enum(['INFO', 'LOW', 'MEDIUM', 'HIGH']),
        details: z.string().max(300).optional(),
        timestamp: z.number(),
      })
    )
    .min(1)
    .max(50),
});

const FinalizeProctoringSchema = z.object({
  attemptId: z.string().min(1),
});

const SubmitAppealSchema = z.object({
  attemptId: z.string().min(1),
  appealText: z.string().trim().min(10).max(1200),
});

const INCIDENT_TYPES = new Set([
  'CAMERA_PERMISSION_DENIED',
  'FACE_MISSING',
  'MULTIPLE_FACES',
  'TAB_SWITCH',
  'FULLSCREEN_EXIT',
  'CAMERA_INTERRUPTED',
]);

router.post(
  '/api/proctoring/events',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = ProctoringEventBatchSchema.parse(req.body);

    const attemptSnap = await db.collection('exam_attempts').doc(input.attemptId).get();
    if (!attemptSnap.exists || attemptSnap.data()?.uid !== uid) {
      throw new ApiError(404, 'not-found', 'Exam attempt not found.');
    }

    const batch = db.batch();
    const incidentIncrements: Record<string, number> = {};
    let newIncidents = 0;

    for (const ev of input.events) {
      const evRef = db.collection('proctoring_events').doc();
      batch.set(evRef, {
        id: evRef.id,
        attemptId: input.attemptId,
        uid,
        type: ev.type,
        severity: ev.severity,
        details: ev.details ?? null,
        timestamp: ev.timestamp,
      });

      if (INCIDENT_TYPES.has(ev.type)) {
        newIncidents += 1;
        incidentIncrements[ev.type] = (incidentIncrements[ev.type] || 0) + 1;
      }
    }

    const reportRef = db.collection('proctoring_reports').doc(input.attemptId);
    const reportUpdate: Record<string, unknown> = {
      updatedAt: Date.now(),
    };
    if (newIncidents > 0) {
      reportUpdate.totalIncidents = FieldValue.increment(newIncidents);
      for (const [k, v] of Object.entries(incidentIncrements)) {
        reportUpdate[`incidentCounts.${k}`] = FieldValue.increment(v);
      }
    }

    batch.set(reportRef, reportUpdate, { merge: true });
    await batch.commit();

    res.json({ logged: input.events.length });
  })
);

router.post(
  '/api/proctoring/finalize',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = FinalizeProctoringSchema.parse(req.body);

    const reportRef = db.collection('proctoring_reports').doc(input.attemptId);
    const reportSnap = await reportRef.get();
    if (!reportSnap.exists || reportSnap.data()?.uid !== uid) {
      throw new ApiError(404, 'not-found', 'Proctoring report not found.');
    }

    const report = reportSnap.data()!;
    const totalIncidents = Number(report.totalIncidents || 0);
    const incidentCounts = (report.incidentCounts as Record<string, number>) || {};

    let riskLevel: 'LOW' | 'MODERATE' | 'HIGH' = 'LOW';
    if (totalIncidents >= 6 || (incidentCounts.MULTIPLE_FACES || 0) >= 2) {
      riskLevel = 'HIGH';
    } else if (totalIncidents >= 2) {
      riskLevel = 'MODERATE';
    }

    let aiSummary: string | undefined;
    if (totalIncidents > 0 && (env.geminiApiKey || env.openAIApiKey)) {
      try {
        const config = await getAISystemConfig();
        const summaryRes = await summarizeProctoringEventsWithAI({
          geminiApiKey: env.geminiApiKey,
          openAIApiKey: env.openAIApiKey,
          uid,
          model: config.defaultModel,
          incidentCounts,
          totalIncidents,
          examTitle: String(report.examTitle || 'Proctored Exam'),
        });
        aiSummary = `${summaryRes.summary} (${summaryRes.recommendedAction})`;
      } catch (err) {
        console.warn('[rankup-api] Proctoring AI summary skipped:', err);
      }
    }

    const reviewDecision = totalIncidents === 0 ? 'CLEARED' : 'PENDING_REVIEW';

    await reportRef.update({
      riskLevel,
      aiSummary: aiSummary ?? (totalIncidents === 0 ? 'No proctoring anomalies detected.' : null),
      reviewDecision,
      updatedAt: Date.now(),
    });

    res.json({
      attemptId: input.attemptId,
      riskLevel,
      reviewDecision,
      totalIncidents,
    });
  })
);

router.post(
  '/api/proctoring/appeal',
  requireAuthMiddleware,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const uid = getAuthUid(req);
    const input = SubmitAppealSchema.parse(req.body);

    const reportRef = db.collection('proctoring_reports').doc(input.attemptId);
    const snap = await reportRef.get();
    if (!snap.exists || snap.data()?.uid !== uid) {
      throw new ApiError(404, 'not-found', 'Proctoring report not found.');
    }

    await reportRef.update({
      appealText: input.appealText,
      appealedAt: Date.now(),
      reviewDecision: 'APPEAL_SUBMITTED',
      updatedAt: Date.now(),
    });

    res.json({ submitted: true });
  })
);

export default router;
