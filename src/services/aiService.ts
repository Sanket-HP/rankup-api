import type {
  Schema,
  Type as GeminiTypeEnum,
} from '@google/genai' with { 'resolution-mode': 'import' };
import { ApiError } from '../utils/errors';
import { db } from '../config/firebase';
import { QuestionType } from '../shared/scoring';
import {
  ExplanationResponseSchema,
  filterAndDeduplicateQuestions,
  GeneratedQuestionBatchSchema,
  GeneratedQuestionPayload,
  PerformanceAnalysisSchema,
  ProctoringSummarySchema,
  StudyAssistantResponseSchema,
} from '../shared/aiValidation';
import {
  analyzeStudentPerformanceWithAI as openAIAnalyzePerformance,
  askStructuredStudyAssistant as openAIStudyAssistant,
  AISystemConfigData,
  enforceAndTrackAIRateLimit as sharedEnforceAIRateLimit,
  generateStructuredExplanation as openAIExplanation,
  generateStructuredQuestions as openAIGenerateQuestions,
  getAISystemConfig as sharedGetAISystemConfig,
  summarizeProctoringEventsWithAI as openAISummarizeProctoring,
} from './openaiService';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

const GEMINI_PRICING_PER_1K: Record<string, { input: number; output: number }> = {
  'gemini-2.5-flash': { input: 0.00015, output: 0.0006 },
  'gemini-2.5-pro': { input: 0.00125, output: 0.005 },
  'gemini-2.0-flash': { input: 0.0001, output: 0.0004 },
};

export async function getAISystemConfig(): Promise<AISystemConfigData> {
  const config = await sharedGetAISystemConfig();
  const snap = await db.collection('system_config').doc('ai').get();
  if (!snap.exists) {
    return { ...config, defaultModel: DEFAULT_GEMINI_MODEL };
  }
  return config;
}

export const enforceAndTrackAIRateLimit = sharedEnforceAIRateLimit;

async function logAIUsage(params: {
  uid: string;
  provider: 'GEMINI' | 'OPENAI';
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
  const pricing =
    GEMINI_PRICING_PER_1K[params.model] ?? GEMINI_PRICING_PER_1K[DEFAULT_GEMINI_MODEL];
  const estimatedCostUSD =
    (params.promptTokens / 1000) * pricing.input +
    (params.completionTokens / 1000) * pricing.output;

  const ref = db.collection('ai_usage').doc();
  await ref.set({
    id: ref.id,
    uid: params.uid,
    provider: params.provider,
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

function resolveGeminiModel(requestedModel?: string): string {
  if (requestedModel && requestedModel.startsWith('gemini-')) {
    return requestedModel;
  }
  return DEFAULT_GEMINI_MODEL;
}

function resolveOpenAIModel(requestedModel?: string): string {
  if (requestedModel && requestedModel.startsWith('gpt-')) {
    return requestedModel;
  }
  return 'gpt-4o-mini';
}

function assertConfiguredKey(geminiApiKey?: string, openAIApiKey?: string): 'GEMINI' | 'OPENAI' {
  if (geminiApiKey && geminiApiKey.trim().length >= 10) {
    return 'GEMINI';
  }
  if (openAIApiKey && openAIApiKey.trim().length >= 10) {
    return 'OPENAI';
  }
  throw new ApiError(
    503,
    'failed-precondition',
    'AI service key is not configured. Configure GEMINI_API_KEY (or OPENAI_API_KEY) on the server.'
  );
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }
  return trimmed;
}

async function generateGeminiJson<T>(params: {
  geminiApiKey: string;
  model: string;
  systemInstruction: string;
  prompt: string;
  buildResponseSchema: (Type: typeof GeminiTypeEnum) => Schema;
  temperature?: number;
  maxRetries?: number;
  parse: (raw: unknown) => T;
}): Promise<{ data: T; promptTokens: number; completionTokens: number; modelUsed: string }> {
  const { GoogleGenAI, Type } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: params.geminiApiKey.trim() });
  const responseSchema = params.buildResponseSchema(Type);
  const modelUsed = resolveGeminiModel(params.model);
  const attempts = Math.max(1, params.maxRetries ?? 2);
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await ai.models.generateContent({
        model: modelUsed,
        contents: params.prompt,
        config: {
          systemInstruction: params.systemInstruction,
          responseMimeType: 'application/json',
          responseSchema,
          temperature: Math.max(0.1, (params.temperature ?? 0.35) - (attempt - 1) * 0.1),
        },
      });

      const rawText = response.text;
      if (!rawText || !rawText.trim()) {
        throw new Error('Empty JSON response returned by Gemini.');
      }

      const parsedJson = JSON.parse(stripJsonCodeFence(rawText));
      const data = params.parse(parsedJson);
      return {
        data,
        promptTokens: Number(response.usageMetadata?.promptTokenCount || 0),
        completionTokens: Number(response.usageMetadata?.candidatesTokenCount || 0),
        modelUsed,
      };
    } catch (err) {
      lastError = err;
    }
  }

  throw new ApiError(
    500,
    'internal',
    `AI response validation failed after retries: ${(lastError as Error)?.message || 'Unknown error'}`
  );
}

const buildQuestionBatchSchema = (Type: typeof GeminiTypeEnum): Schema => ({
  type: Type.OBJECT,
  required: ['questions'],
  properties: {
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        required: [
          'questionText',
          'options',
          'correctOptionIds',
          'explanation',
          'distractorExplanations',
          'concepts',
          'examTip',
          'referenceSource',
          'difficulty',
          'topic',
        ],
        properties: {
          questionText: { type: Type.STRING },
          passageText: { type: Type.STRING, nullable: true },
          assertionText: { type: Type.STRING, nullable: true },
          reasonText: { type: Type.STRING, nullable: true },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              required: ['id', 'text'],
              properties: {
                id: { type: Type.STRING },
                text: { type: Type.STRING },
              },
            },
          },
          correctOptionIds: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          correctNumericalValue: { type: Type.NUMBER, nullable: true },
          explanation: { type: Type.STRING },
          distractorExplanations: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              required: ['optionId', 'reason'],
              properties: {
                optionId: { type: Type.STRING },
                reason: { type: Type.STRING },
              },
            },
          },
          concepts: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          examTip: { type: Type.STRING },
          referenceSource: { type: Type.STRING },
          difficulty: {
            type: Type.STRING,
            enum: ['EASY', 'MEDIUM', 'HARD'],
          },
          topic: { type: Type.STRING },
        },
      },
    },
  },
});

export async function generateStructuredQuestions(params: {
  geminiApiKey?: string;
  openAIApiKey?: string;
  uid: string;
  model: string;
  examName: string;
  subjectName: string;
  topicNames: string[];
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  languageName: string;
  questionType: QuestionType;
  count: number;
  preparationLevel?: string;
  existingStems?: string[];
}): Promise<{
  questions: GeneratedQuestionPayload[];
  provider: 'GEMINI' | 'OPENAI';
  modelUsed: string;
  promptTokens: number;
  completionTokens: number;
}> {
  const provider = assertConfiguredKey(params.geminiApiKey, params.openAIApiKey);
  const topicsLabel =
    params.topicNames.length > 0 ? params.topicNames.join(', ') : params.subjectName;

  if (provider === 'GEMINI') {
    const systemInstruction = `You are a senior Indian competitive exam paper setter (${params.examName} standards).
Generate strictly accurate, original, syllabus-aligned ${params.questionType} questions in ${params.languageName}.
Tailor the depth to student preparation level: ${params.preparationLevel || 'INTERMEDIATE'}.
Spread questions proportionally across these requested topics: ${topicsLabel}.
Never repeat or paraphrase the same question stem within a batch.
Never fabricate obscure facts; cite well-established NCERT, Constitution of India, Economic Survey, or standard competitive textbooks in referenceSource.
Rules by questionType:
- MCQ, ASSERTION_REASON, MATCH_FOLLOWING, PASSAGE: provide exactly 4 options with ids "A", "B", "C", "D" and exactly 1 id in correctOptionIds.
- MSQ: provide 4 options with ids "A", "B", "C", "D" and 2 or more ids in correctOptionIds.
- TRUE_FALSE: provide 2 options with ids "A" (True) and "B" (False) and 1 id in correctOptionIds.
- NUMERICAL: provide empty options array [], empty correctOptionIds [], and numeric correctNumericalValue.
- PASSAGE: populate passageText with a short academic passage.
- ASSERTION_REASON: populate assertionText and reasonText clearly.`;

    const prompt = `Generate ${params.count} distinct ${params.difficulty} ${params.questionType} question(s) for:
Examination: ${params.examName}
Subject: ${params.subjectName}
Selected Topics: ${topicsLabel}
Language: ${params.languageName}
Student Preparation Level: ${params.preparationLevel || 'INTERMEDIATE'}
Return valid JSON matching the schema.`;

    const { data, promptTokens, completionTokens, modelUsed } = await generateGeminiJson({
      geminiApiKey: params.geminiApiKey!,
      model: params.model,
      systemInstruction,
      prompt,
      buildResponseSchema: buildQuestionBatchSchema,
      temperature: 0.4,
      maxRetries: 2,
      parse: (raw) => GeneratedQuestionBatchSchema.parse(raw),
    });

    const verified = filterAndDeduplicateQuestions(
      data.questions,
      params.questionType,
      params.existingStems || []
    );

    if (verified.length === 0) {
      throw new ApiError(
        500,
        'internal',
        'AI-generated questions failed structure or duplicate verification.'
      );
    }

    await logAIUsage({
      uid: params.uid,
      provider: 'GEMINI',
      feature: 'QUESTION_GEN',
      model: modelUsed,
      promptTokens,
      completionTokens,
      cached: false,
    });

    return {
      questions: verified.slice(0, params.count),
      provider: 'GEMINI',
      modelUsed,
      promptTokens,
      completionTokens,
    };
  }

  const openAIModel = resolveOpenAIModel(params.model);
  const rawQuestions = await openAIGenerateQuestions({
    apiKey: params.openAIApiKey!,
    uid: params.uid,
    model: openAIModel,
    examName: params.examName,
    subjectName: params.subjectName,
    topicName: topicsLabel,
    difficulty: params.difficulty,
    languageName: params.languageName,
    questionType: params.questionType,
    count: params.count,
  });

  const verified = filterAndDeduplicateQuestions(
    rawQuestions,
    params.questionType,
    params.existingStems || []
  );

  return {
    questions: verified.slice(0, params.count),
    provider: 'OPENAI',
    modelUsed: openAIModel,
    promptTokens: 0,
    completionTokens: 0,
  };
}

const buildExplanationSchema = (Type: typeof GeminiTypeEnum): Schema => ({
  type: Type.OBJECT,
  required: [
    'whyCorrect',
    'whyOthersIncorrect',
    'relevantConcepts',
    'examTips',
    'verificationNote',
  ],
  properties: {
    whyCorrect: { type: Type.STRING },
    whyOthersIncorrect: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        required: ['optionId', 'reason'],
        properties: {
          optionId: { type: Type.STRING },
          reason: { type: Type.STRING },
        },
      },
    },
    relevantConcepts: { type: Type.ARRAY, items: { type: Type.STRING } },
    examTips: { type: Type.ARRAY, items: { type: Type.STRING } },
    verificationNote: { type: Type.STRING },
  },
});

export async function generateStructuredExplanation(params: {
  geminiApiKey?: string;
  openAIApiKey?: string;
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
  const provider = assertConfiguredKey(params.geminiApiKey, params.openAIApiKey);

  if (provider === 'GEMINI') {
    const { data, promptTokens, completionTokens, modelUsed } = await generateGeminiJson({
      geminiApiKey: params.geminiApiKey!,
      model: params.model,
      systemInstruction: `You are an expert mentor for ${params.examName}. Explain in ${params.languageName} clearly why the official answer is correct, why distractors are wrong, core syllabus concepts, and exam tips. Ground explanations in standard textbooks (${params.referenceSource}) and include a brief verificationNote reminding the student to cross-check with standard syllabus references.`,
      prompt: JSON.stringify({
        questionText: params.questionText,
        options: params.options,
        correctOptionIds: params.correctOptionIds,
        studentSelectedIds: params.studentSelectedIds,
      }),
      buildResponseSchema: buildExplanationSchema,
      temperature: 0.3,
      maxRetries: 2,
      parse: (raw) => ExplanationResponseSchema.parse(raw),
    });

    await logAIUsage({
      uid: params.uid,
      provider: 'GEMINI',
      feature: 'EXPLANATION',
      model: modelUsed,
      promptTokens,
      completionTokens,
      cached: false,
    });

    return data;
  }

  return openAIExplanation({
    apiKey: params.openAIApiKey!,
    uid: params.uid,
    model: resolveOpenAIModel(params.model),
    examName: params.examName,
    languageName: params.languageName,
    questionText: params.questionText,
    options: params.options,
    correctOptionIds: params.correctOptionIds,
    studentSelectedIds: params.studentSelectedIds,
    referenceSource: params.referenceSource,
  });
}

const buildStudyAssistantSchema = (Type: typeof GeminiTypeEnum): Schema => ({
  type: Type.OBJECT,
  required: [
    'answer',
    'keyPoints',
    'syllabusRelevance',
    'suggestedPracticeTopic',
    'verificationDisclaimer',
  ],
  properties: {
    answer: { type: Type.STRING },
    keyPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
    syllabusRelevance: { type: Type.STRING },
    suggestedPracticeTopic: { type: Type.STRING },
    verificationDisclaimer: { type: Type.STRING },
  },
});

export async function askStructuredStudyAssistant(params: {
  geminiApiKey?: string;
  openAIApiKey?: string;
  uid: string;
  model: string;
  examName: string;
  languageName: string;
  subjects: string[];
  question: string;
}) {
  const provider = assertConfiguredKey(params.geminiApiKey, params.openAIApiKey);

  if (provider === 'GEMINI') {
    const { data, promptTokens, completionTokens, modelUsed } = await generateGeminiJson({
      geminiApiKey: params.geminiApiKey!,
      model: params.model,
      systemInstruction: `You are RankUP AI Study Assistant for ${params.examName} covering subjects: ${params.subjects.join(', ')}. Answer in ${params.languageName}. Stay strictly within competitive exam academic syllabus. Never present uncertain claims as authoritative; note standard reference books (NCERT, Laxmikanth, etc.) in verificationDisclaimer.`,
      prompt: params.question,
      buildResponseSchema: buildStudyAssistantSchema,
      temperature: 0.35,
      maxRetries: 2,
      parse: (raw) => StudyAssistantResponseSchema.parse(raw),
    });

    await logAIUsage({
      uid: params.uid,
      provider: 'GEMINI',
      feature: 'STUDY_ASSISTANT',
      model: modelUsed,
      promptTokens,
      completionTokens,
      cached: false,
    });

    return data;
  }

  return openAIStudyAssistant({
    apiKey: params.openAIApiKey!,
    uid: params.uid,
    model: resolveOpenAIModel(params.model),
    examName: params.examName,
    languageName: params.languageName,
    subjects: params.subjects,
    question: params.question,
  });
}

const buildPerformanceAnalysisSchema = (Type: typeof GeminiTypeEnum): Schema => ({
  type: Type.OBJECT,
  required: [
    'summary',
    'weakSubjects',
    'weakTopics',
    'errorPatterns',
    'recommendedDifficulty',
    'studyPlan',
  ],
  properties: {
    summary: { type: Type.STRING },
    weakSubjects: { type: Type.ARRAY, items: { type: Type.STRING } },
    weakTopics: { type: Type.ARRAY, items: { type: Type.STRING } },
    errorPatterns: { type: Type.ARRAY, items: { type: Type.STRING } },
    recommendedDifficulty: {
      type: Type.STRING,
      enum: ['EASY', 'MEDIUM', 'HARD'],
    },
    studyPlan: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        required: ['title', 'action', 'priority'],
        properties: {
          title: { type: Type.STRING },
          action: { type: Type.STRING },
          priority: { type: Type.STRING, enum: ['HIGH', 'MEDIUM', 'LOW'] },
        },
      },
    },
  },
});

export async function analyzeStudentPerformanceWithAI(params: {
  geminiApiKey?: string;
  openAIApiKey?: string;
  uid: string;
  model: string;
  examName: string;
  metricsSummary: Record<string, unknown>;
}) {
  const provider = assertConfiguredKey(params.geminiApiKey, params.openAIApiKey);

  if (provider === 'GEMINI') {
    const { data, promptTokens, completionTokens, modelUsed } = await generateGeminiJson({
      geminiApiKey: params.geminiApiKey!,
      model: params.model,
      systemInstruction: `You are an academic performance analyst for ${params.examName}. Analyze the student's quantitative exam metrics, identify weak subjects/topics, error patterns, recommended next practice difficulty (EASY, MEDIUM, or HARD), and a concrete actionable study plan.`,
      prompt: JSON.stringify(params.metricsSummary),
      buildResponseSchema: buildPerformanceAnalysisSchema,
      temperature: 0.3,
      maxRetries: 2,
      parse: (raw) => PerformanceAnalysisSchema.parse(raw),
    });

    await logAIUsage({
      uid: params.uid,
      provider: 'GEMINI',
      feature: 'PERFORMANCE_ANALYSIS',
      model: modelUsed,
      promptTokens,
      completionTokens,
      cached: false,
    });

    return data;
  }

  return openAIAnalyzePerformance({
    apiKey: params.openAIApiKey!,
    uid: params.uid,
    model: resolveOpenAIModel(params.model),
    examName: params.examName,
    metricsSummary: params.metricsSummary,
  });
}

const buildProctoringSummarySchema = (Type: typeof GeminiTypeEnum): Schema => ({
  type: Type.OBJECT,
  required: ['classification', 'summary', 'keyObservations', 'recommendedAction'],
  properties: {
    classification: {
      type: Type.STRING,
      enum: ['NORMAL', 'MINOR_ANOMALY', 'NEEDS_HUMAN_REVIEW'],
    },
    summary: { type: Type.STRING },
    keyObservations: { type: Type.ARRAY, items: { type: Type.STRING } },
    recommendedAction: { type: Type.STRING },
  },
});

export async function summarizeProctoringEventsWithAI(params: {
  geminiApiKey?: string;
  openAIApiKey?: string;
  uid: string;
  model: string;
  incidentCounts: Record<string, number>;
  totalIncidents: number;
  examTitle: string;
}) {
  const provider = assertConfiguredKey(params.geminiApiKey, params.openAIApiKey);

  if (provider === 'GEMINI') {
    const { data, promptTokens, completionTokens, modelUsed } = await generateGeminiJson({
      geminiApiKey: params.geminiApiKey!,
      model: params.model,
      systemInstruction:
        'You summarize automated examination proctoring event logs for human reviewers. Never recommend automatic disqualification; emphasize fair human review and note environmental causes (lighting, connectivity).',
      prompt: JSON.stringify({
        examTitle: params.examTitle,
        totalIncidents: params.totalIncidents,
        incidentCounts: params.incidentCounts,
      }),
      buildResponseSchema: buildProctoringSummarySchema,
      temperature: 0.2,
      maxRetries: 2,
      parse: (raw) => ProctoringSummarySchema.parse(raw),
    });

    await logAIUsage({
      uid: params.uid,
      provider: 'GEMINI',
      feature: 'PROCTORING_SUMMARY',
      model: modelUsed,
      promptTokens,
      completionTokens,
      cached: false,
    });

    return data;
  }

  return openAISummarizeProctoring({
    apiKey: params.openAIApiKey!,
    uid: params.uid,
    model: resolveOpenAIModel(params.model),
    incidentCounts: params.incidentCounts,
    totalIncidents: params.totalIncidents,
    examTitle: params.examTitle,
  });
}
