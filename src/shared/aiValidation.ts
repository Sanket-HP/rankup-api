import { z } from 'zod';
import { QuestionType } from './scoring';

export const GeneratedQuestionSchema = z.object({
  questionText: z.string().trim().min(10),
  passageText: z.string().nullable().optional(),
  assertionText: z.string().nullable().optional(),
  reasonText: z.string().nullable().optional(),
  options: z.array(
    z.object({
      id: z.string().trim().min(1),
      text: z.string().trim().min(1),
    })
  ),
  correctOptionIds: z.array(z.string().trim()),
  correctNumericalValue: z.number().nullable().optional(),
  explanation: z.string().trim().min(15),
  distractorExplanations: z.array(
    z.object({
      optionId: z.string().trim().min(1),
      reason: z.string().trim().min(3),
    })
  ),
  concepts: z.array(z.string().trim().min(1)).min(1),
  examTip: z.string().trim().min(5),
  referenceSource: z.string().trim().min(3),
  difficulty: z.enum(['EASY', 'MEDIUM', 'HARD']),
  topic: z.string().trim().min(2),
});

export type GeneratedQuestionPayload = z.infer<typeof GeneratedQuestionSchema>;

export const GeneratedQuestionBatchSchema = z.object({
  questions: z.array(GeneratedQuestionSchema).min(1),
});

export const ExplanationResponseSchema = z.object({
  whyCorrect: z.string().trim().min(10),
  whyOthersIncorrect: z.array(
    z.object({
      optionId: z.string().trim().min(1),
      reason: z.string().trim().min(4),
    })
  ),
  relevantConcepts: z.array(z.string().trim().min(1)).min(1),
  examTips: z.array(z.string().trim().min(1)).min(1),
  verificationNote: z.string().trim().min(5),
});

export const StudyAssistantResponseSchema = z.object({
  answer: z.string().trim().min(10),
  keyPoints: z.array(z.string().trim().min(1)).min(1),
  syllabusRelevance: z.string().trim().min(3),
  suggestedPracticeTopic: z.string().trim(),
  verificationDisclaimer: z.string().trim().min(5),
});

export const PerformanceAnalysisSchema = z.object({
  summary: z.string().trim().min(10),
  weakSubjects: z.array(z.string().trim()),
  weakTopics: z.array(z.string().trim()),
  errorPatterns: z.array(z.string().trim()),
  recommendedDifficulty: z.enum(['EASY', 'MEDIUM', 'HARD']),
  studyPlan: z.array(
    z.object({
      title: z.string().trim().min(3),
      action: z.string().trim().min(5),
      priority: z.enum(['HIGH', 'MEDIUM', 'LOW']),
    })
  ),
});

export const ProctoringSummarySchema = z.object({
  classification: z.enum(['NORMAL', 'MINOR_ANOMALY', 'NEEDS_HUMAN_REVIEW']),
  summary: z.string().trim().min(10),
  keyObservations: z.array(z.string().trim()),
  recommendedAction: z.string().trim().min(5),
});

export function validateGeneratedQuestionStructure(
  q: GeneratedQuestionPayload,
  questionType: QuestionType
): boolean {
  if (questionType === 'NUMERICAL') {
    return (
      typeof q.correctNumericalValue === 'number' &&
      Number.isFinite(q.correctNumericalValue)
    );
  }
  if (questionType === 'TRUE_FALSE') {
    if (q.options.length < 2) return false;
  } else if (q.options.length < 4) {
    return false;
  }

  const uniqueOptionIds = new Set(q.options.map((o) => o.id));
  if (uniqueOptionIds.size !== q.options.length) return false;
  if (q.correctOptionIds.length === 0) return false;
  if (questionType !== 'MSQ' && q.correctOptionIds.length !== 1) return false;

  return q.correctOptionIds.every((id) => uniqueOptionIds.has(id));
}

export function normalizeQuestionStem(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function filterAndDeduplicateQuestions(
  questions: GeneratedQuestionPayload[],
  questionType: QuestionType,
  existingStems: Iterable<string> = []
): GeneratedQuestionPayload[] {
  const seen = new Set<string>();
  for (const stem of existingStems) {
    const norm = normalizeQuestionStem(stem);
    if (norm) seen.add(norm);
  }

  const accepted: GeneratedQuestionPayload[] = [];
  for (const q of questions) {
    if (!validateGeneratedQuestionStructure(q, questionType)) {
      continue;
    }
    const norm = normalizeQuestionStem(q.questionText);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    accepted.push(q);
  }
  return accepted;
}
