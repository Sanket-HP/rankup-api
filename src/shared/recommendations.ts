export interface HistoricalResultSummary {
  id?: string;
  examTitle?: string;
  accuracy?: number;
  accuracyPercentage?: number;
  obtainedMarks?: number;
  totalMarks?: number;
  timeSpentSeconds?: number;
  subjectBreakdown?:
    | Record<
        string,
        { correct: number; incorrect: number; total?: number; totalQuestions?: number; accuracy: number; subjectName?: string }
      >
    | Array<{
        subjectId: string;
        subjectName?: string;
        correct: number;
        incorrect: number;
        total?: number;
        totalQuestions?: number;
        accuracy: number;
      }>;
  topicBreakdown?:
    | Record<
        string,
        { correct: number; incorrect?: number; total?: number; totalQuestions?: number; accuracy: number; topicName?: string }
      >
    | Array<{
        topicId: string;
        topicName?: string;
        correct: number;
        incorrect?: number;
        total?: number;
        totalQuestions?: number;
        accuracy: number;
      }>;
  difficultyBreakdown?:
    | Record<
        string,
        { correct: number; incorrect: number; unanswered: number; total?: number; totalQuestions?: number; accuracy: number }
      >
    | Array<{
        difficulty: string;
        correct: number;
        incorrect: number;
        unanswered: number;
        totalQuestions?: number;
        accuracy: number;
      }>;
  createdAt?: number;
}

export interface StudyRecommendationPlan {
  hasAttemptHistory: boolean;
  weakSubjects: Array<{
    subjectId: string;
    accuracy: number;
    questionsAttempted: number;
    recommendation: string;
  }>;
  weakTopics: Array<{
    topicId: string;
    topicName: string;
    accuracy: number;
    questionsAttempted: number;
    priority: 'HIGH' | 'MEDIUM';
  }>;
  recommendedDifficulty: 'EASY' | 'MEDIUM' | 'HARD';
  recommendedDailyTarget: number;
  revisionSchedule: Array<{
    dayLabel: string;
    focus: string;
    action: string;
    targetQuestions: number;
  }>;
  nextPracticeSession: {
    title: string;
    subjectId: string;
    topicIds: string[];
    topicNames: string[];
    difficulty: 'EASY' | 'MEDIUM' | 'HARD';
    questionCount: number;
    reason: string;
  } | null;
  summary: string;
}

export function buildPersonalizedStudyRecommendations(params: {
  results: HistoricalResultSummary[];
  selectedSubjectIds?: string[];
  selectedTopicIds?: string[];
  currentDailyTarget?: number;
  defaultExamName?: string;
}): StudyRecommendationPlan {
  const {
    results,
    selectedSubjectIds = [],
    selectedTopicIds = [],
    currentDailyTarget = 30,
    defaultExamName = 'Competitive Exam',
  } = params;

  if (results.length === 0) {
    const firstSubject = selectedSubjectIds[0] || 'indian_polity';
    return {
      hasAttemptHistory: false,
      weakSubjects: [],
      weakTopics: [],
      recommendedDifficulty: 'MEDIUM',
      recommendedDailyTarget: Math.max(20, currentDailyTarget),
      revisionSchedule: [
        {
          dayLabel: 'Today',
          focus: 'Baseline Diagnostic Practice',
          action: `Complete a 10-question diagnostic set for ${defaultExamName} to calibrate weak topics.`,
          targetQuestions: 10,
        },
        {
          dayLabel: 'Day 2',
          focus: 'Core Concept Review',
          action: 'Review NCERT fundamentals and solve 15 mixed-concept MCQs.',
          targetQuestions: 15,
        },
        {
          dayLabel: 'Day 3',
          focus: 'Timed Sectional Practice',
          action: 'Attempt a 20-minute timed practice test on your primary subject.',
          targetQuestions: 20,
        },
      ],
      nextPracticeSession: {
        title: `${defaultExamName} Baseline Practice`,
        subjectId: firstSubject,
        topicIds: selectedTopicIds.slice(0, 3),
        topicNames: [],
        difficulty: 'MEDIUM',
        questionCount: 10,
        reason: 'Establish an initial baseline across your selected syllabus.',
      },
      summary:
        'Complete your first practice session or mock test to unlock data-driven weak-topic diagnostics and tailored revision schedules.',
    };
  }

  const subjectAgg: Record<string, { correct: number; total: number }> = {};
  const topicAgg: Record<string, { correct: number; total: number; name: string }> = {};
  let totalAccuracySum = 0;

  for (const res of results) {
    totalAccuracySum += Number(res.accuracyPercentage ?? res.accuracy ?? 0);
    if (res.subjectBreakdown) {
      const entries = Array.isArray(res.subjectBreakdown)
        ? res.subjectBreakdown.map((item) => [item.subjectId, item] as const)
        : Object.entries(res.subjectBreakdown);
      for (const [subjectId, stats] of entries) {
        if (!subjectAgg[subjectId]) subjectAgg[subjectId] = { correct: 0, total: 0 };
        subjectAgg[subjectId].correct += Number(stats.correct || 0);
        subjectAgg[subjectId].total += Number(stats.totalQuestions ?? stats.total ?? 0);
      }
    }
    if (res.topicBreakdown) {
      const entries = Array.isArray(res.topicBreakdown)
        ? res.topicBreakdown.map((item) => [item.topicId, item] as const)
        : Object.entries(res.topicBreakdown);
      for (const [topicId, stats] of entries) {
        if (!topicAgg[topicId]) {
          topicAgg[topicId] = {
            correct: 0,
            total: 0,
            name: stats.topicName || topicId.replace(/_/g, ' '),
          };
        }
        topicAgg[topicId].correct += Number(stats.correct || 0);
        topicAgg[topicId].total += Number(stats.totalQuestions ?? stats.total ?? 0);
      }
    }
  }

  const overallAvgAccuracy = Math.round((totalAccuracySum / results.length) * 100) / 100;

  const weakSubjects = Object.entries(subjectAgg)
    .map(([subjectId, stats]) => {
      const accuracy = stats.total > 0 ? Math.round((stats.correct / stats.total) * 10000) / 100 : 0;
      return {
        subjectId,
        accuracy,
        questionsAttempted: stats.total,
        recommendation:
          accuracy < 55
            ? 'Revise core concepts from standard textbooks before attempting timed drills.'
            : accuracy < 75
              ? 'Solve targeted MSQ and Assertion-Reason sets to eliminate close distractor errors.'
              : 'Maintain speed with timed sectional revisions.',
      };
    })
    .sort((a, b) => a.accuracy - b.accuracy);

  const weakTopics = Object.entries(topicAgg)
    .map(([topicId, stats]) => {
      const accuracy = stats.total > 0 ? Math.round((stats.correct / stats.total) * 10000) / 100 : 0;
      return {
        topicId,
        topicName: stats.name,
        accuracy,
        questionsAttempted: stats.total,
        priority: (accuracy < 60 ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
      };
    })
    .filter((t) => t.accuracy < 80)
    .sort((a, b) => a.accuracy - b.accuracy)
    .slice(0, 6);

  const recommendedDifficulty: 'EASY' | 'MEDIUM' | 'HARD' =
    overallAvgAccuracy < 50 ? 'EASY' : overallAvgAccuracy >= 78 ? 'HARD' : 'MEDIUM';

  const recommendedDailyTarget =
    overallAvgAccuracy < 55
      ? Math.max(currentDailyTarget, 40)
      : overallAvgAccuracy < 75
        ? Math.max(currentDailyTarget, 35)
        : Math.max(currentDailyTarget, 25);

  const weakestSubject = weakSubjects[0]?.subjectId || selectedSubjectIds[0] || 'indian_polity';
  const topWeakTopics = weakTopics.slice(0, 3);

  const revisionSchedule = [
    {
      dayLabel: 'Today',
      focus: topWeakTopics[0]?.topicName || weakestSubject.replace(/_/g, ' '),
      action: `Practice ${recommendedDifficulty.toLowerCase()} questions focusing on your lowest accuracy area (${weakSubjects[0]?.accuracy ?? overallAvgAccuracy}%).`,
      targetQuestions: 15,
    },
    {
      dayLabel: 'Day 2',
      focus: topWeakTopics[1]?.topicName || 'Mixed Error Review',
      action: 'Review wrong answers from recent attempts and write 5 crisp revision notes.',
      targetQuestions: 20,
    },
    {
      dayLabel: 'Day 3',
      focus: `${defaultExamName} Timed Consolidation`,
      action: 'Take a timed sectional test combining weak topics with stronger areas.',
      targetQuestions: 25,
    },
  ];

  const nextPracticeSession = {
    title: `Target Revision: ${weakestSubject.replace(/_/g, ' ').toUpperCase()}`,
    subjectId: weakestSubject,
    topicIds: topWeakTopics.map((t) => t.topicId),
    topicNames: topWeakTopics.map((t) => t.topicName),
    difficulty: recommendedDifficulty,
    questionCount: 10,
    reason:
      topWeakTopics.length > 0
        ? `Prioritizes weak topics (${topWeakTopics.map((t) => `${t.topicName} ${t.accuracy}%`).join(', ')}) at ${recommendedDifficulty} difficulty.`
        : `Focuses on ${weakestSubject.replace(/_/g, ' ')} at ${recommendedDifficulty} difficulty based on ${overallAvgAccuracy}% average accuracy.`,
  };

  return {
    hasAttemptHistory: true,
    weakSubjects: weakSubjects.slice(0, 5),
    weakTopics,
    recommendedDifficulty,
    recommendedDailyTarget,
    revisionSchedule,
    nextPracticeSession,
    summary: `Across ${results.length} completed session(s), your average accuracy is ${overallAvgAccuracy}%. Recommended next difficulty: ${recommendedDifficulty} with a ${recommendedDailyTarget} Q/day target.`,
  };
}
