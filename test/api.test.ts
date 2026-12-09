import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import { createApp } from '../src/app';
import {
  filterAndDeduplicateQuestions,
  GeneratedQuestionPayload,
  validateGeneratedQuestionStructure,
} from '../src/shared/aiValidation';
import { buildPersonalizedStudyRecommendations } from '../src/shared/recommendations';
import {
  AnswerKeyRecord,
  AnswerRecord,
  computeExamScore,
  QuestionRecord,
} from '../src/shared/scoring';
import {
  verifyRazorpayOrderSignature,
  verifyRazorpayWebhookSignature,
} from '../src/services/razorpayService';

async function withTestServer(
  run: (baseUrl: string) => Promise<void>
): Promise<void> {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('GET /health returns 200 healthy status and metadata', async () => {
  await withTestServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.service, 'rankup-api');
    assert.equal(body.status, 'healthy');
    assert.equal(typeof body.firebaseAdminConfigured, 'boolean');
  });
});

test('Protected endpoints reject unauthenticated requests', async () => {
  await withTestServer(async (baseUrl) => {
    const meRes = await fetch(`${baseUrl}/api/me`);
    assert.ok(meRes.status === 401 || meRes.status === 503);

    const cronRes = await fetch(`${baseUrl}/api/cron/expire-subscriptions`, {
      method: 'POST',
    });
    assert.ok(cronRes.status === 403 || cronRes.status === 503);

    const notFoundRes = await fetch(`${baseUrl}/api/non-existent-endpoint`);
    assert.equal(notFoundRes.status, 404);
  });
});

test('AI validation and deduplication reject broken answers and duplicates', () => {
  const validMcq: GeneratedQuestionPayload = {
    questionText: 'Which Article empowers the Supreme Court to issue writs for Fundamental Rights?',
    options: [
      { id: 'A', text: 'Article 14' },
      { id: 'B', text: 'Article 21' },
      { id: 'C', text: 'Article 32' },
      { id: 'D', text: 'Article 226' },
    ],
    correctOptionIds: ['C'],
    explanation: 'Article 32 empowers citizens to move the Supreme Court for enforcement of Fundamental Rights.',
    distractorExplanations: [{ optionId: 'D', reason: 'Article 226 applies to High Courts.' }],
    concepts: ['Writs', 'Constitutional Remedies'],
    examTip: 'Remember Article 32 vs Article 226.',
    referenceSource: 'Indian Polity by M. Laxmikanth',
    difficulty: 'MEDIUM',
    topic: 'Fundamental Rights',
  };

  assert.equal(validateGeneratedQuestionStructure(validMcq, 'MCQ'), true);
  const dup = { ...validMcq, questionText: `  ${validMcq.questionText}  ` };
  const bad = { ...validMcq, questionText: 'Invalid answer ref stem text', correctOptionIds: ['Z'] };
  const filtered = filterAndDeduplicateQuestions([validMcq, dup, bad], 'MCQ');
  assert.equal(filtered.length, 1);
});

test('computeExamScore accurately computes marks, accuracy, difficultyBreakdown, and time', () => {
  const questions: QuestionRecord[] = [
    {
      id: 'q1',
      examId: 'upsc_cse',
      subjectId: 'indian_polity',
      topicId: 'fundamental_rights',
      languageId: 'en',
      type: 'MCQ',
      difficulty: 'EASY',
      questionText: 'Art 32',
      options: [
        { id: 'A', text: '19' },
        { id: 'B', text: '32' },
      ],
      marks: 2,
      negativeMarks: 0.66,
    },
    {
      id: 'q2',
      examId: 'upsc_cse',
      subjectId: 'economics',
      topicId: 'monetary_policy',
      languageId: 'en',
      type: 'NUMERICAL',
      difficulty: 'HARD',
      questionText: 'Repo rate calc',
      options: [],
      marks: 4,
      negativeMarks: 0,
    },
  ];

  const keysById: Record<string, AnswerKeyRecord> = {
    q1: {
      questionId: 'q1',
      correctOptionIds: ['B'],
      explanation: 'Art 32',
      concepts: ['Rights'],
      referenceSource: 'NCERT',
    },
    q2: {
      questionId: 'q2',
      correctOptionIds: [],
      correctNumericalValue: 6.5,
      numericalTolerance: 0.05,
      explanation: '6.5%',
      concepts: ['MPC'],
      referenceSource: 'RBI',
    },
  };

  const answersById: Record<string, AnswerRecord> = {
    q1: {
      questionId: 'q1',
      selectedOptionIds: ['B'],
      markedForReview: false,
      visited: true,
      timeSpentSeconds: 15,
    },
    q2: {
      questionId: 'q2',
      selectedOptionIds: [],
      numericalAnswer: 6.5,
      markedForReview: false,
      visited: true,
      timeSpentSeconds: 45,
    },
  };

  const result = computeExamScore({
    questions,
    keysById,
    answersById,
    subjectNames: { indian_polity: 'Indian Polity', economics: 'Economics' },
    topicNames: { fundamental_rights: 'Fundamental Rights', monetary_policy: 'Monetary Policy' },
  });

  assert.equal(result.totalMarksObtained, 6);
  assert.equal(result.percentage, 100);
  assert.equal(result.timeSpentSeconds, 60);
  assert.equal(result.difficultyBreakdown.find((d) => d.difficulty === 'EASY')?.accuracy, 100);
  assert.equal(result.difficultyBreakdown.find((d) => d.difficulty === 'HARD')?.accuracy, 100);
});

test('buildPersonalizedStudyRecommendations identifies weak topics and difficulty', () => {
  const plan = buildPersonalizedStudyRecommendations({
    results: [
      {
        accuracyPercentage: 45,
        subjectBreakdown: [
          { subjectId: 'indian_polity', correct: 4, incorrect: 1, totalQuestions: 5, accuracy: 80 },
          { subjectId: 'economics', correct: 1, incorrect: 4, totalQuestions: 5, accuracy: 20 },
        ],
        topicBreakdown: [
          { topicId: 'monetary_policy', correct: 1, incorrect: 4, totalQuestions: 5, accuracy: 20, topicName: 'Monetary Policy' },
        ],
      },
    ],
    selectedSubjectIds: ['indian_polity', 'economics'],
  });
  assert.equal(plan.hasAttemptHistory, true);
  assert.equal(plan.recommendedDifficulty, 'EASY');
  assert.equal(plan.weakTopics[0].topicId, 'monetary_policy');
});

test('Razorpay HMAC-SHA256 verification accepts valid signatures and rejects tampered payloads', () => {
  const secret = 'test_secret_123';
  const orderSig = crypto.createHmac('sha256', secret).update('order_1|pay_1').digest('hex');
  assert.equal(
    verifyRazorpayOrderSignature({
      orderId: 'order_1',
      paymentId: 'pay_1',
      signature: orderSig,
      keySecret: secret,
    }),
    true
  );

  const rawBody = JSON.stringify({ event: 'payment.captured' });
  const whSig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  assert.equal(
    verifyRazorpayWebhookSignature({
      rawBody,
      signatureHeader: whSig,
      webhookSecret: secret,
    }),
    true
  );
  assert.equal(
    verifyRazorpayWebhookSignature({
      rawBody: '{"event":"tampered"}',
      signatureHeader: whSig,
      webhookSecret: secret,
    }),
    false
  );
});
