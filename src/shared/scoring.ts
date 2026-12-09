export type QuestionType =
  | 'MCQ'
  | 'MSQ'
  | 'TRUE_FALSE'
  | 'ASSERTION_REASON'
  | 'MATCH_FOLLOWING'
  | 'PASSAGE'
  | 'NUMERICAL';

export type DifficultyLevel = 'EASY' | 'MEDIUM' | 'HARD';

export interface QuestionRecord {
  id: string;
  examId: string;
  subjectId: string;
  topicId: string;
  languageId: string;
  type: QuestionType;
  difficulty: DifficultyLevel;
  questionText: string;
  passageText?: string;
  assertionText?: string;
  reasonText?: string;
  matchLeft?: { id: string; text: string }[];
  matchRight?: { id: string; text: string }[];
  options: { id: string; text: string }[];
  marks: number;
  negativeMarks: number;
}

export interface AnswerKeyRecord {
  questionId: string;
  correctOptionIds: string[];
  correctNumericalValue?: number;
  numericalTolerance?: number;
  explanation: string;
  concepts: string[];
  referenceSource: string;
}

export interface AnswerRecord {
  questionId: string;
  selectedOptionIds: string[];
  numericalAnswer?: number | null;
  markedForReview: boolean;
  visited: boolean;
  timeSpentSeconds: number;
}

function roundTwo(v: number): number {
  return Math.round(v * 100) / 100;
}

function normalizeSet(arr: string[]): string[] {
  return Array.from(new Set(arr.map((s) => s.trim()))).sort();
}

export function evaluateQuestion(
  question: QuestionRecord,
  key: AnswerKeyRecord | undefined,
  answer: AnswerRecord | undefined
): { isAttempted: boolean; isCorrect: boolean } {
  if (!answer || !key) {
    return { isAttempted: false, isCorrect: false };
  }
  if (question.type === 'NUMERICAL') {
    if (
      answer.numericalAnswer === undefined ||
      answer.numericalAnswer === null ||
      Number.isNaN(answer.numericalAnswer)
    ) {
      return { isAttempted: false, isCorrect: false };
    }
    const expected = key.correctNumericalValue ?? 0;
    const tol = key.numericalTolerance ?? 0.01;
    return {
      isAttempted: true,
      isCorrect: Math.abs(answer.numericalAnswer - expected) <= tol,
    };
  }
  const selected = normalizeSet(answer.selectedOptionIds || []);
  if (selected.length === 0) {
    return { isAttempted: false, isCorrect: false };
  }
  const expected = normalizeSet(key.correctOptionIds || []);
  return {
    isAttempted: true,
    isCorrect:
      selected.length === expected.length &&
      selected.every((v, i) => v === expected[i]),
  };
}

export function computeExamScore(params: {
  questions: QuestionRecord[];
  keysById: Record<string, AnswerKeyRecord>;
  answersById: Record<string, AnswerRecord>;
  subjectNames: Record<string, string>;
  topicNames: Record<string, string>;
}) {
  let correctCount = 0;
  let incorrectCount = 0;
  let unansweredCount = 0;
  let positiveMarks = 0;
  let negativeMarks = 0;
  let maxMarks = 0;
  let timeSpentSeconds = 0;

  const subjectMap = new Map<
    string,
    {
      subjectId: string;
      subjectName: string;
      totalQuestions: number;
      correct: number;
      incorrect: number;
      unanswered: number;
      marksObtained: number;
      maxMarks: number;
      accuracy: number;
    }
  >();

  const topicMap = new Map<
    string,
    {
      topicId: string;
      topicName: string;
      subjectId: string;
      totalQuestions: number;
      correct: number;
      incorrect: number;
      accuracy: number;
    }
  >();

  const difficultyMap = new Map<
    DifficultyLevel,
    {
      difficulty: DifficultyLevel;
      totalQuestions: number;
      correct: number;
      incorrect: number;
      unanswered: number;
      accuracy: number;
    }
  >([
    ['EASY', { difficulty: 'EASY', totalQuestions: 0, correct: 0, incorrect: 0, unanswered: 0, accuracy: 0 }],
    ['MEDIUM', { difficulty: 'MEDIUM', totalQuestions: 0, correct: 0, incorrect: 0, unanswered: 0, accuracy: 0 }],
    ['HARD', { difficulty: 'HARD', totalQuestions: 0, correct: 0, incorrect: 0, unanswered: 0, accuracy: 0 }],
  ]);

  const questionBreakdown = params.questions.map((q) => {
    const key = params.keysById[q.id];
    const ans = params.answersById[q.id];
    const qTime = ans?.timeSpentSeconds ?? 0;
    maxMarks += q.marks;
    if (qTime) timeSpentSeconds += qTime;

    const { isAttempted, isCorrect } = evaluateQuestion(q, key, ans);
    let marksAwarded = 0;
    if (!isAttempted) {
      unansweredCount += 1;
    } else if (isCorrect) {
      correctCount += 1;
      marksAwarded = q.marks;
      positiveMarks += q.marks;
    } else {
      incorrectCount += 1;
      marksAwarded = -q.negativeMarks;
      negativeMarks += q.negativeMarks;
    }

    const subj = subjectMap.get(q.subjectId) ?? {
      subjectId: q.subjectId,
      subjectName: params.subjectNames[q.subjectId] ?? q.subjectId,
      totalQuestions: 0,
      correct: 0,
      incorrect: 0,
      unanswered: 0,
      marksObtained: 0,
      maxMarks: 0,
      accuracy: 0,
    };
    subj.totalQuestions += 1;
    subj.maxMarks += q.marks;
    subj.marksObtained = roundTwo(subj.marksObtained + marksAwarded);
    if (!isAttempted) subj.unanswered += 1;
    else if (isCorrect) subj.correct += 1;
    else subj.incorrect += 1;
    const subjAttempted = subj.correct + subj.incorrect;
    subj.accuracy = subjAttempted > 0 ? roundTwo((subj.correct / subjAttempted) * 100) : 0;
    subjectMap.set(q.subjectId, subj);

    const topic = topicMap.get(q.topicId) ?? {
      topicId: q.topicId,
      topicName: params.topicNames[q.topicId] ?? q.topicId,
      subjectId: q.subjectId,
      totalQuestions: 0,
      correct: 0,
      incorrect: 0,
      accuracy: 0,
    };
    topic.totalQuestions += 1;
    if (isAttempted && isCorrect) topic.correct += 1;
    if (isAttempted && !isCorrect) topic.incorrect += 1;
    topic.accuracy = roundTwo((topic.correct / topic.totalQuestions) * 100);
    topicMap.set(q.topicId, topic);

    const diffEntry = difficultyMap.get(q.difficulty) ?? {
      difficulty: q.difficulty,
      totalQuestions: 0,
      correct: 0,
      incorrect: 0,
      unanswered: 0,
      accuracy: 0,
    };
    diffEntry.totalQuestions += 1;
    if (!isAttempted) diffEntry.unanswered += 1;
    else if (isCorrect) diffEntry.correct += 1;
    else diffEntry.incorrect += 1;
    const diffAttempted = diffEntry.correct + diffEntry.incorrect;
    diffEntry.accuracy = diffAttempted > 0 ? roundTwo((diffEntry.correct / diffAttempted) * 100) : 0;
    difficultyMap.set(q.difficulty, diffEntry);

    return {
      questionId: q.id,
      subjectId: q.subjectId,
      topicId: q.topicId,
      difficulty: q.difficulty,
      type: q.type,
      questionText: q.questionText,
      options: q.options,
      isAttempted,
      isCorrect,
      marksAwarded: roundTwo(marksAwarded),
      timeSpentSeconds: Math.round(qTime),
      selectedOptionIds: ans?.selectedOptionIds ?? [],
      numericalAnswer: ans?.numericalAnswer ?? null,
      correctOptionIds: key?.correctOptionIds ?? [],
      correctNumericalValue: key?.correctNumericalValue ?? null,
      explanation: key?.explanation ?? 'Explanation unavailable.',
      concepts: key?.concepts ?? [],
      referenceSource: key?.referenceSource ?? 'RankUP Syllabus Bank',
    };
  });

  const attempted = correctCount + incorrectCount;
  const totalMarksObtained = roundTwo(positiveMarks - negativeMarks);
  const percentage = maxMarks > 0 ? roundTwo((Math.max(0, totalMarksObtained) / maxMarks) * 100) : 0;

  return {
    totalQuestions: params.questions.length,
    correctCount,
    incorrectCount,
    unansweredCount,
    positiveMarks: roundTwo(positiveMarks),
    negativeMarks: roundTwo(negativeMarks),
    totalMarksObtained,
    maxMarks: roundTwo(maxMarks),
    percentage,
    accuracyPercentage: attempted > 0 ? roundTwo((correctCount / attempted) * 100) : 0,
    timeSpentSeconds: Math.round(timeSpentSeconds),
    subjectBreakdown: Array.from(subjectMap.values()),
    topicBreakdown: Array.from(topicMap.values()),
    difficultyBreakdown: Array.from(difficultyMap.values()).filter((d) => d.totalQuestions > 0),
    questionBreakdown,
  };
}
