import { describe, it, expect, vi } from 'vitest';
import {
  generateAssessmentQuestions,
  normalizeGeneratedQuestion,
  buildGenerationPrompt,
  totalRequestedCount,
  type LlmFn,
} from '@/services/assessments/generationService';
import { normalizeQuestionType, isQuestionType } from '@/services/assessments/validation';

/**
 * Regression coverage for the three reported production bugs.
 *
 *  1. jobs.status legacy 'draft' default           -> jobLifecycleStatus.test.ts
 *  2. assessment_questions.question_type NOT NULL  -> questionTypeWrites.test.ts
 *  3. AI "correctOption": null rejected             -> this file
 *
 * Bug 3 in detail: the model emits `"correctOption": null` on coding/SQL/
 * subjective questions. `z.number().optional()` accepts `undefined` but
 * REJECTS `null`, so a single stray null failed the entire batch with a 502
 * and the recruiter lost eight good questions to one bad field.
 */

const baseRequest = {
  jobTitle: 'Frontend Engineer',
  jobDescription: 'Build React apps.',
  requiredSkills: ['React'],
  preferredSkills: [] as string[],
  experienceLevel: 'Mid',
  educationRequirements: '',
  questionTypes: { mcq: 1, coding: 1, sql: 1, subjective: 1 },
  difficulty: 'mixed' as const,
};

const okResult = { model: 'test-model' };

describe('Bug 3 — AI "correctOption": null must not fail the batch', () => {
  it('accepts a batch where every non-MCQ question carries correctOption: null', async () => {
    const llm: LlmFn = async () => ({
      ...okResult,
      content: JSON.stringify({
        questions: [
          {
            type: 'mcq',
            prompt: 'Which hook manages side effects?',
            options: ['useState', 'useEffect'],
            correctOption: 1,
          },
          {
            type: 'coding',
            prompt: 'Implement debounce().',
            language: 'javascript',
            starter_code: 'function debounce() {}',
            test_cases: [{ input: 'x', expected_output: 'y' }],
            // The exact field that used to reject the whole batch:
            correctOption: null,
          },
          {
            type: 'sql',
            prompt: 'Count orders per customer.',
            schema_ddl: 'CREATE TABLE orders (id int);',
            expected_query: 'SELECT COUNT(*) FROM orders;',
            correctOption: null,
          },
          {
            type: 'subjective',
            prompt: 'Explain reconciliation.',
            rubric: 'Mentions keys and state.',
            correctOption: null,
          },
        ],
      }),
    });

    const result = await generateAssessmentQuestions(baseRequest, llm);

    // All four survive — null is "not applicable", not "invalid".
    expect(result.questions).toHaveLength(4);
    expect(result.questions.map((q) => q.type).sort()).toEqual(['coding', 'mcq', 'sql', 'subjective']);
    expect(result.dropped).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(result.attempts).toBe(1);
  });

  it('omitting correctOption entirely is equivalent to null', async () => {
    const llm: LlmFn = async () => ({
      ...okResult,
      content: JSON.stringify({
        questions: [
          {
            type: 'subjective',
            prompt: 'Explain hooks.',
            rubric: 'Correctness, examples.',
            // key simply absent
          },
        ],
      }),
    });
    const result = await generateAssessmentQuestions(baseRequest, llm);
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].type).toBe('subjective');
  });

  it('still REQUIRES a valid correct option for an MCQ — null is not accepted there', async () => {
    const llm: LlmFn = async () => ({
      ...okResult,
      content: JSON.stringify({
        questions: [
          { type: 'mcq', prompt: 'Valid one?', options: ['a', 'b'], correctOption: 0 },
          // MCQ with a null correctOption is malformed and must be dropped,
          // not silently normalised to "no correct answer".
          { type: 'mcq', prompt: 'Broken one?', options: ['a', 'b'], correctOption: null },
        ],
      }),
    });

    const result = await generateAssessmentQuestions(baseRequest, llm);

    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].prompt).toBe('Valid one?');
    expect(result.dropped).toBe(1);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/skipped 1 mcq/i);
  });

  it('rejects an MCQ whose correctOption points outside the options array', async () => {
    const llm: LlmFn = async () => ({
      ...okResult,
      content: JSON.stringify({
        questions: [{ type: 'mcq', prompt: 'Out of range?', options: ['a', 'b'], correctOption: 7 }],
      }),
    });
    // The only question is unusable, so the whole batch fails — after the
    // bounded retry budget is spent. It is never persisted as a broken MCQ.
    await expect(generateAssessmentQuestions(baseRequest, llm)).rejects.toThrow(/try again/i);
  });

  it('keeps every valid question when only some are malformed, and says which were dropped', async () => {
    const llm: LlmFn = async () => ({
      ...okResult,
      content: JSON.stringify({
        questions: [
          { type: 'mcq', prompt: 'Good 1?', options: ['a', 'b'], correctOption: 0 },
          { type: 'mcq', prompt: '', options: ['a', 'b'], correctOption: 0 }, // empty prompt
          { type: 'mcq', prompt: 'Good 2?', options: ['x', 'y'], correctOption: 1 },
          { type: 'not-a-type', prompt: 'Bad type?' },
          { type: 'subjective', prompt: 'Good 3?', rubric: 'Clear.' },
        ],
      }),
    });

    const result = await generateAssessmentQuestions(baseRequest, llm);
    expect(result.questions.map((q) => q.prompt)).toEqual(['Good 1?', 'Good 2?', 'Good 3?']);
    // Both the contract-level rejection (bad type) and the empty prompt are
    // counted and explained — nothing disappears silently.
    expect(result.dropped).toBe(2);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.join(' ')).toMatch(/malformed/i);
  });

  it('does not retry a partially valid batch (no wasted spend, no discarded work)', async () => {
    const llm = vi.fn(async () => ({
      ...okResult,
      content: JSON.stringify({
        questions: [
          { type: 'mcq', prompt: 'Good?', options: ['a', 'b'], correctOption: 0 },
          { type: 'mcq', prompt: '', options: ['a', 'b'], correctOption: 0 },
        ],
      }),
    }));

    const result = await generateAssessmentQuestions(baseRequest, llm);
    expect(result.questions).toHaveLength(1);
    expect(result.attempts).toBe(1);
    expect(llm).toHaveBeenCalledTimes(1);
  });
});

describe('Bug 3 — controlled retry when the WHOLE batch is unusable', () => {
  it('retries once with a corrective instruction and returns the repaired batch', async () => {
    let call = 0;
    const llm = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return { ...okResult, content: 'this is not json at all' };
      }
      return {
        ...okResult,
        content: JSON.stringify({
          questions: [{ type: 'mcq', prompt: 'Recovered?', options: ['a', 'b'], correctOption: 0 }],
        }),
      };
    });

    const result = await generateAssessmentQuestions(baseRequest, llm);
    expect(result.questions).toHaveLength(1);
    expect(result.attempts).toBe(2);
    expect(llm).toHaveBeenCalledTimes(2);
  });

  it('the retry turn tells the model to omit inapplicable fields instead of emitting null', async () => {
    let call = 0;
    const llm = vi.fn(async () => {
      call += 1;
      if (call === 1) return { ...okResult, content: 'not json' };
      return {
        ...okResult,
        content: JSON.stringify({
          questions: [{ type: 'mcq', prompt: 'ok?', options: ['a', 'b'], correctOption: 0 }],
        }),
      };
    });

    await generateAssessmentQuestions(baseRequest, llm);
    const repairMessages = llm.mock.calls[1][0] as Array<{ role: string; content: string }>;
    const repair = repairMessages[repairMessages.length - 1];
    expect(repair.role).toBe('user');
    expect(repair.content).toMatch(/do not write null/i);
  });

  it('is bounded: a persistently broken model fails after maxAttempts, not in a loop', async () => {
    const llm = vi.fn(async () => ({ ...okResult, content: 'still not json' }));
    await expect(generateAssessmentQuestions(baseRequest, llm)).rejects.toThrow(/try again/i);
    expect(llm).toHaveBeenCalledTimes(2); // default maxAttempts
  });

  it('honours an explicit attempt budget', async () => {
    const llm = vi.fn(async () => ({ ...okResult, content: 'still not json' }));
    await expect(generateAssessmentQuestions(baseRequest, llm, 3)).rejects.toThrow();
    expect(llm).toHaveBeenCalledTimes(3);
  });

  it('does NOT retry a provider/network failure — that would hide a real outage', async () => {
    const llm = vi.fn(async () => {
      throw new Error('ECONNRESET talking to provider');
    });
    await expect(generateAssessmentQuestions(baseRequest, llm)).rejects.toThrow(/ECONNRESET/);
    expect(llm).toHaveBeenCalledTimes(1);
  });
});

describe('Bug 2 — question_type normalization', () => {
  it('maps the four supported types', () => {
    expect(normalizeQuestionType('mcq')).toBe('mcq');
    expect(normalizeQuestionType('coding')).toBe('coding');
    expect(normalizeQuestionType('sql')).toBe('sql');
    expect(normalizeQuestionType('subjective')).toBe('subjective');
  });

  it('tolerates case, padding and legacy aliases', () => {
    expect(normalizeQuestionType(' MCQ ')).toBe('mcq');
    expect(normalizeQuestionType('Subjective')).toBe('subjective');
    expect(normalizeQuestionType('multiple_choice')).toBe('mcq');
    expect(normalizeQuestionType('code')).toBe('coding');
    expect(normalizeQuestionType('long_answer')).toBe('subjective');
  });

  it('returns null for anything unsupported so callers reject instead of persisting it', () => {
    expect(normalizeQuestionType('draft')).toBeNull();
    expect(normalizeQuestionType('')).toBeNull();
    expect(normalizeQuestionType(undefined)).toBeNull();
    expect(normalizeQuestionType(42)).toBeNull();
  });

  it('agrees with isQuestionType for every canonical value', () => {
    for (const t of ['mcq', 'coding', 'sql', 'subjective'] as const) {
      expect(normalizeQuestionType(t)).toBe(t);
      expect(isQuestionType(t)).toBe(true);
    }
  });
});

describe('generation prompt', () => {
  it('requests the configured counts per type', () => {
    const { user } = buildGenerationPrompt({
      ...baseRequest,
      questionTypes: { mcq: 5, sql: 2 },
    });
    expect(user).toMatch(/mcq: 5/);
    expect(user).toMatch(/sql: 2/);
  });

  it('totalRequestedCount sums every type', () => {
    expect(totalRequestedCount({ ...baseRequest, questionTypes: { mcq: 5, coding: 2, sql: 1, subjective: 3 } })).toBe(11);
  });
});

describe('normalizeGeneratedQuestion', () => {
  it('produces a valid MCQ payload with a real correct_option_id', () => {
    const q = normalizeGeneratedQuestion(
      {
        type: 'mcq',
        prompt: 'Pick one',
        title: '',
        skill: '',
        difficulty: '',
        marks: undefined,
        options: ['a', 'b', 'c'],
        correctOption: 2,
        language: '',
        starter_code: '',
        test_cases: [],
        schema_ddl: '',
        expected_query: '',
        rubric: '',
      },
      2,
    );
    expect(q.type).toBe('mcq');
    expect((q.payload as { correct_option_id: string }).correct_option_id).toBe('opt-3');
  });

  it('carries the full SQL payload the validator requires', () => {
    const q = normalizeGeneratedQuestion(
      {
        type: 'sql',
        prompt: 'Find dupes',
        title: '',
        skill: '',
        difficulty: '',
        marks: undefined,
        options: [],
        language: '',
        starter_code: '',
        test_cases: [],
        schema_ddl: 'CREATE TABLE t (id int);',
        expected_query: 'SELECT id FROM t GROUP BY id;',
        rubric: '',
      },
      3,
    );
    expect(q.type).toBe('sql');
    expect(q.payload).toHaveProperty('schema_ddl');
    expect(q.payload).toHaveProperty('expected_query');
    expect(q.marks).toBe(3);
  });
});
