import OpenAI from 'openai';
import { z } from 'zod';
import { db } from '../config/firebase';
import { QuestionType } from '../shared/scoring';
import { ApiError } from '../utils/errors';

const DEFAULT_MODEL = 'gpt-4o-mini';

const MODEL_PRICING_PER_1K: Record<string, { input: number; output: number }> = {
  'gpt-4o-mini': { input: 0.00015, output: 0.0006 },
  'gpt-4o': { input: 0.0025, output: 0.01 },
  'gpt-4.1-mini': { input: 0.0004, output: 0.0016 },
};

export interface AISystemConfigData {
  defaultModel: string;
  dailyUserRequestLimit: number;
  dailyQuestionGenLimit: number;
  enableCaching: boolean;
}

const GeneratedQuestionSchema = z.object({
  questionText: z.string().min(10),
  passageText: z.string().nullable().optional(),
  assertionText: z.string().nullable().optional(),
  reasonText: z.string().nullable().optional(),
  options: z.array(z.object({ id: z.string().min(1), text: z.string().min(1) })),
  correctOptionIds: z.array(z.string()),
  correctNumericalValue: z.number().nullable().optional(),
  explanation: z.string().min(15),
  distractorExplanations: z.array(
    z.object({ optionId: z.string(), reason: z.string().min(3) })
  ),
  concepts: z.array(z.string()).min(1),
  examTip: z.string().min(5),
  referenceSource: z.string().min(3),
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']),
  topic: z.string().min(2),
});

const GeneratedQuestionBatchSchema = z.object({
  questions: z.array(GeneratedQuestionSchema).min(1),
});

const ExplanationResponseSchema = z.object({
  whyCorrect: z.string().min(10),
  whyOthersIncorrect: z.array(
    z.object({ optionId: z.string(), reason: z.string().min(4) })
  ),
  relevantConcepts: z.array(z.string()).min(1),
  examTips: z.array(z.string()).min(1),
  verificationNote: z.string().min(5),
});

const StudyAssistantResponseSchema = z.object({
  answer: z.string().min(10),
  keyPoints: z.array(z.string()).min(1),
  syllabusRelevance: z.string().min(3),
  suggestedPracticeTopic: z.string(),
  verificationDisclaimer: z.string().min(5),
});

const PerformanceAnalysisSchema = z.object({
  summary: z.string().min(10),
  weakSubjects: z.array(z.string()),
  weakTopics: z.array(z.string()),
  errorPatterns: z.array(z.string()),
  recommendedDifficulty: z.enum(['EASY', 'MEDIUM', 'HARD']),
  studyPlan: z.array(
    z.object({
      title: z.string().min(3),
      action: z.string().min(5),
      priority: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    })
  ),
});

const ProctoringSummarySchema = z.object({
  classification: z.enum(['NORMAL', 'MINOR_ANOMALY', 'NEEDS_HUMAN_REVIEW']),
  summary: z.string().min(10),
  keyObservations: z.array(z.string()),
  recommendedAction: z.string().min(5),
});

export async function getAISystemConfig(): Promise<AISystemConfigData> {
  const snap = await db.collection('system_config').doc('ai').get();
  if (!snap.exists) {
    return {
      defaultModel: DEFAULT_MODEL,
      dailyUserRequestLimit: 40,
      dailyQuestionGenLimit: 25,
      enableCaching: true,
    };
  }
  const data = snap.data()!;
  return {
    defaultModel: (data.defaultModel as string) || DEFAULT_MODEL,
    dailyUserRequestLimit: Number(data.dailyUserRequestLimit) || 40,
    dailyQuestionGenLimit: Number(data.dailyQuestionGenLimit) || 25,
    enableCaching: data.enableCaching !== false,
  };
}

export async function enforceAndTrackAIRateLimit(
  uid: string,
  feature: 'REQUEST' | 'QUESTION_GEN'
): Promise<AISystemConfigData> {
  const config = await getAISystemConfig();
  const today = new Date().toISOString().slice(0, 10);
  const docRef = db.collection('ai_rate_limits').doc(`${uid}_${today}`);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const current = snap.exists ? snap.data()! : { totalRequests: 0, questionGenCount: 0 };
    const totalRequests = Number(current.totalRequests || 0);
    const questionGenCount = Number(current.questionGenCount || 0);

    if (totalRequests >= config.dailyUserRequestLimit) {
      throw new ApiError(
        429,
        'resource-exhausted',
        `Daily AI request limit (${config.dailyUserRequestLimit}) reached. Please try again tomorrow.`
      );
    }
    if (feature === 'QUESTION_GEN' && questionGenCount >= config.dailyQuestionGenLimit) {
      throw new ApiError(
        429,
        'resource-exhausted',
        `Daily AI question generation limit (${config.dailyQuestionGenLimit}) reached.`
      );
    }

    tx.set(
      docRef,
      {
        uid,
        date: today,
        totalRequests: totalRequests + 1,
        questionGenCount: feature === 'QUESTION_GEN' ? questionGenCount + 1 : questionGenCount,
        updatedAt: Date.now(),
      },
      { merge: true }
    );
  });

  return config;
}

async function logAIUsage(params: {
  uid: string;
  feature:
    | 'QUESTION_GEN'
    | 'EXPLANATION'
    | 'STUDY_ASSISTANT'
    | 'PERFORMANCE_ANALYSIS'
    | 'PROCTORING_SUMMARY';
  model: string;
  promptTokens: number;
  completionTokens: number;
  cached: boolean;
}): Promise<void> {
  const pricing = MODEL_PRICING_PER_1K[params.model] ?? MODEL_PRICING_PER_1K['gpt-4o-mini'];
  const estimatedCostUSD =
    (params.promptTokens / 1000) * pricing.input +
    (params.completionTokens / 1000) * pricing.output;

  const ref = db.collection('ai_usage').doc();
  await ref.set({
    id: ref.id,
    uid: params.uid,
    feature: params.feature,
    model: params.model,
    promptTokens: params.promptTokens,
    completionTokens: params.completionTokens,
    totalTokens: params.promptTokens + params.completionTokens,
    estimatedCostUSD: Math.round(estimatedCostUSD * 1_000_000) / 1_000_000,
    cached: params.cached,
    createdAt: Date.now(),
  });
}

function getClient(apiKey: string): OpenAI {
  if (!apiKey || apiKey.trim().length < 10) {
    throw new ApiError(
      503,
      'failed-precondition',
      'OPENAI_API_KEY environment variable is not configured on the server.'
    );
  }
  return new OpenAI({ apiKey });
}

export function validateGeneratedQuestionStructure(
  q: z.infer<typeof GeneratedQuestionSchema>,
  questionType: QuestionType
): boolean {
  if (questionType === 'NUMERICAL') {
    return typeof q.correctNumericalValue === 'number' && !Number.isNaN(q.correctNumericalValue);
  }
  if (questionType === 'TRUE_FALSE') {
    if (q.options.length < 2) return false;
  } else if (q.options.length < 4) {
    return false;
  }
  const optionIds = new Set(q.options.map((o) => o.id));
  if (q.correctOptionIds.length === 0) return false;
  if (questionType !== 'MSQ' && q.correctOptionIds.length !== 1) return false;
  return q.correctOptionIds.every((id) => optionIds.has(id));
}

export async function generateStructuredQuestions(params: {
  apiKey: string;
  uid: string;
  model: string;
  examName: string;
  subjectName: string;
  topicName: string;
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  languageName: string;
  questionType: QuestionType;
  count: number;
}) {
  const client = getClient(params.apiKey);

  const systemPrompt = `You are a senior Indian competitive exam paper setter (UPSC/MPSC/State PSC standards).
Generate strictly accurate, syllabus-aligned ${params.questionType} questions in ${params.languageName}.
Never fabricate obscure facts; cite well-established NCERT, standard Indian Constitution, or standard textbook sources in referenceSource.
For MCQ/TRUE_FALSE/ASSERTION_REASON/MATCH_FOLLOWING/PASSAGE: provide exactly 1 id in correctOptionIds matching options[].id.
For MSQ: provide 2 or more ids in correctOptionIds.
For TRUE_FALSE: provide 2 options with ids "A" (True) and "B" (False).
For NUMERICAL: provide an empty options array, empty correctOptionIds, and numeric correctNumericalValue.`;

  const userPrompt = `Generate ${params.count} ${params.difficulty} ${params.questionType} question(s) for:
Examination: ${params.examName}
Subject: ${params.subjectName}
Topic: ${params.topicName}
Language: ${params.languageName}
Return valid JSON matching the schema.`;

  const completion = await client.chat.completions.create({
    model: params.model,
    temperature: 0.4,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'rankup_question_batch',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['questions'],
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: [
                  'questionText',
                  'passageText',
                  'assertionText',
                  'reasonText',
                  'options',
                  'correctOptionIds',
                  'correctNumericalValue',
                  'explanation',
                  'distractorExplanations',
                  'concepts',
                  'examTip',
                  'referenceSource',
                  'difficulty',
                  'topic',
                ],
                properties: {
                  questionText: { type: 'string' },
                  passageText: { type: ['string', 'null'] },
                  assertionText: { type: ['string', 'null'] },
                  reasonText: { type: ['string', 'null'] },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['id', 'text'],
                      properties: {
                        id: { type: 'string' },
                        text: { type: 'string' },
                      },
                    },
                  },
                  correctOptionIds: {
                    type: 'array',
                    items: { type: 'string' },
                  },
                  correctNumericalValue: { type: ['number', 'null'] },
                  explanation: { type: 'string' },
                  distractorExplanations: {
                    type: 'array',
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['optionId', 'reason'],
                      properties: {
                        optionId: { type: 'string' },
                        reason: { type: 'string' },
                      },
                    },
                  },
                  concepts: { type: 'array', items: { type: 'string' } },
                  examTip: { type: 'string' },
                  referenceSource: { type: 'string' },
                  difficulty: { type: 'string', enum: ['EASY', 'MEDIUM', 'HARD'] },
                  topic: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
  });

  const raw = completion.choices[0]?.message?.content;
  if (!raw) {
    throw new ApiError(500, 'internal', 'Empty AI response received.');
  }

  let parsed: z.infer<typeof GeneratedQuestionBatchSchema>;
  try {
    parsed = GeneratedQuestionBatchSchema.parse(JSON.parse(raw));
  } catch (err) {
    throw new ApiError(500, 'internal', `Malformed AI question output rejected: ${(err as Error).message}`);
  }

  const verifiedQuestions = parsed.questions.filter((q) =>
    validateGeneratedQuestionStructure(q, params.questionType)
  );
  if (verifiedQuestions.length === 0) {
    throw new ApiError(
      500,
      'internal',
      'AI-generated questions failed answer structure verification.'
    );
  }

  await logAIUsage({
    uid: params.uid,
    feature: 'QUESTION_GEN',
    model: params.model,
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
    cached: false,
  });

  return verifiedQuestions;
}

export async function generateStructuredExplanation(params: {
  apiKey: string;
  uid: string;
  model: string;
  examName: string;
  languageName: string;
  questionText: string;
  options: { id: string; text: string }[];
  correctOptionIds: string[];
  studentSelectedIds: string[];
  referenceSource: string;
}) {
  const client = getClient(params.apiKey);

  const completion = await client.chat.completions.create({
    model: params.model,
    temperature: 0.3,
    messages: [
      {
        role: 'system',
        content: `You are an expert mentor for ${params.examName}. Explain in ${params.languageName} clearly why the official answer is correct, why distractors are wrong, core syllabus concepts, and exam tips. Ground explanations in standard textbooks (${params.referenceSource}) and include a brief verificationNote reminding the student to cross-check with standard syllabus references.`,
      },
      {
        role: 'user',
        content: JSON.stringify({
          questionText: params.questionText,
          options: params.options,
          correctOptionIds: params.correctOptionIds,
          studentSelectedIds: params.studentSelectedIds,
        }),
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'rankup_answer_explanation',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: [
            'whyCorrect',
            'whyOthersIncorrect',
            'relevantConcepts',
            'examTips',
            'verificationNote',
          ],
          properties: {
            whyCorrect: { type: 'string' },
            whyOthersIncorrect: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['optionId', 'reason'],
                properties: {
                  optionId: { type: 'string' },
                  reason: { type: 'string' },
                },
              },
            },
            relevantConcepts: { type: 'array', items: { type: 'string' } },
            examTips: { type: 'array', items: { type: 'string' } },
            verificationNote: { type: 'string' },
          },
        },
      },
    },
  });

  const raw = completion.choices[0]?.message?.content;
  if (!raw) throw new ApiError(500, 'internal', 'Empty AI explanation response.');

  const parsed = ExplanationResponseSchema.parse(JSON.parse(raw));
  await logAIUsage({
    uid: params.uid,
    feature: 'EXPLANATION',
    model: params.model,
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
    cached: false,
  });

  return parsed;
}

export async function askStructuredStudyAssistant(params: {
  apiKey: string;
  uid: string;
  model: string;
  examName: string;
  languageName: string;
  subjects: string[];
  question: string;
}) {
  const client = getClient(params.apiKey);

  const completion = await client.chat.completions.create({
    model: params.model,
    temperature: 0.4,
    messages: [
      {
        role: 'system',
        content: `You are RankUP AI Study Assistant for ${params.examName} covering subjects: ${params.subjects.join(', ')}. Answer in ${params.languageName}. Stay strictly within competitive exam academic syllabus. Never present uncertain claims as authoritative; note standard reference books (NCERT, Laxmikanth, etc.) in verificationDisclaimer.`,
      },
      { role: 'user', content: params.question },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'rankup_study_assistant',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: [
            'answer',
            'keyPoints',
            'syllabusRelevance',
            'suggestedPracticeTopic',
            'verificationDisclaimer',
          ],
          properties: {
            answer: { type: 'string' },
            keyPoints: { type: 'array', items: { type: 'string' } },
            syllabusRelevance: { type: 'string' },
            suggestedPracticeTopic: { type: 'string' },
            verificationDisclaimer: { type: 'string' },
          },
        },
      },
    },
  });

  const raw = completion.choices[0]?.message?.content;
  if (!raw) throw new ApiError(500, 'internal', 'Empty AI Study Assistant response.');

  const parsed = StudyAssistantResponseSchema.parse(JSON.parse(raw));
  await logAIUsage({
    uid: params.uid,
    feature: 'STUDY_ASSISTANT',
    model: params.model,
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
    cached: false,
  });

  return parsed;
}

export async function analyzeStudentPerformanceWithAI(params: {
  apiKey: string;
  uid: string;
  model: string;
  examName: string;
  metricsSummary: Record<string, unknown>;
}) {
  const client = getClient(params.apiKey);

  const completion = await client.chat.completions.create({
    model: params.model,
    temperature: 0.3,
    messages: [
      {
        role: 'system',
        content: `You are an academic performance analyst for ${params.examName}. Analyze the student's quantitative exam metrics, identify weak subjects/topics, error patterns, recommended next practice difficulty (EASY, MEDIUM, or HARD), and a concrete actionable study plan.`,
      },
      { role: 'user', content: JSON.stringify(params.metricsSummary) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'rankup_performance_analysis',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: [
            'summary',
            'weakSubjects',
            'weakTopics',
            'errorPatterns',
            'recommendedDifficulty',
            'studyPlan',
          ],
          properties: {
            summary: { type: 'string' },
            weakSubjects: { type: 'array', items: { type: 'string' } },
            weakTopics: { type: 'array', items: { type: 'string' } },
            errorPatterns: { type: 'array', items: { type: 'string' } },
            recommendedDifficulty: { type: 'string', enum: ['EASY', 'MEDIUM', 'HARD'] },
            studyPlan: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['title', 'action', 'priority'],
                properties: {
                  title: { type: 'string' },
                  action: { type: 'string' },
                  priority: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
                },
              },
            },
          },
        },
      },
    },
  });

  const raw = completion.choices[0]?.message?.content;
  if (!raw) throw new ApiError(500, 'internal', 'Empty AI performance analysis response.');

  const parsed = PerformanceAnalysisSchema.parse(JSON.parse(raw));
  await logAIUsage({
    uid: params.uid,
    feature: 'PERFORMANCE_ANALYSIS',
    model: params.model,
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
    cached: false,
  });

  return parsed;
}

export async function summarizeProctoringEventsWithAI(params: {
  apiKey: string;
  uid: string;
  model: string;
  incidentCounts: Record<string, number>;
  totalIncidents: number;
  examTitle: string;
}) {
  const client = getClient(params.apiKey);

  const completion = await client.chat.completions.create({
    model: params.model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You summarize automated examination proctoring event logs for human reviewers. Never recommend automatic disqualification; emphasize fair human review and note environmental causes (lighting, connectivity).',
      },
      {
        role: 'user',
        content: JSON.stringify({
          examTitle: params.examTitle,
          totalIncidents: params.totalIncidents,
          incidentCounts: params.incidentCounts,
        }),
      },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'rankup_proctoring_summary',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['classification', 'summary', 'keyObservations', 'recommendedAction'],
          properties: {
            classification: {
              type: 'string',
              enum: ['NORMAL', 'MINOR_ANOMALY', 'NEEDS_HUMAN_REVIEW'],
            },
            summary: { type: 'string' },
            keyObservations: { type: 'array', items: { type: 'string' } },
            recommendedAction: { type: 'string' },
          },
        },
      },
    },
  });

  const raw = completion.choices[0]?.message?.content;
  if (!raw) throw new ApiError(500, 'internal', 'Empty AI proctoring summary response.');

  const parsed = ProctoringSummarySchema.parse(JSON.parse(raw));
  await logAIUsage({
    uid: params.uid,
    feature: 'PROCTORING_SUMMARY',
    model: params.model,
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
    cached: false,
  });

  return parsed;
}
