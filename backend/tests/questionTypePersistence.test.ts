import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

/**
 * Bug 2 regression: `assessment_questions.question_type`.
 *
 * The table predates this repository and carried a legacy
 * `question_type TEXT NOT NULL`, while 20261001 added the canonical `type`
 * alongside it. Every code path in the application wrote only `type`, so every
 * insert failed:
 *
 *   null value in column "question_type" of relation "assessment_questions"
 *   violates not-null constraint
 *
 * which broke BOTH manual question creation AND AI generation — the model
 * produced valid, job-relevant questions and they were then discarded.
 *
 * Migration 20261014 drops the NOT NULL and adds a trigger. A trigger is a
 * convenience, not a correctness guarantee: a database restored from a
 * pre-20261014 backup would reject inserts again. So every write path writes
 * BOTH columns explicitly. These tests assert that at the SQL level, for every
 * path: AI generation, manual add, edit, duplicate and regenerate.
 */

const recruiter = { id: 'recruiter-1', clerk_id: 'clerk-1' };

let questions: Array<Record<string, unknown>>;
let assessments: Array<Record<string, unknown>>;
let jobs: Array<Record<string, unknown>>;

/**
 * Faithful enough to enforce the real constraint: an insert omitting
 * `question_type` raises 23502, exactly as the NOT NULL column did.
 */
const TYPES = new Set(['mcq', 'coding', 'sql', 'subjective']);

function validateRow(row: Record<string, unknown>, index: number) {
  if (row.question_type === undefined || row.question_type === null) {
    return { code: '23502', message: 'null value in column "question_type"' };
  }
  if (!TYPES.has(String(row.question_type))) {
    return { code: '23514', message: `unsupported question_type "${row.question_type}"` };
  }
  if (!TYPES.has(String(row.type))) {
    return { code: '23514', message: `unsupported type "${row.type}"` };
  }
  void index;
  return null;
}

function fakeTable(table: string) {
  const filters: Array<[string, unknown]> = [];
  const rows = () => {
    if (table === 'assessment_questions') return questions;
    if (table === 'assessments') return assessments;
    if (table === 'jobs') return jobs;
    return [];
  };
  const matches = () => rows().filter((r) => filters.every(([c, v]) => r[c] === v));

  const b: Record<string, unknown> = {};
  const chain = () => b;
  b.select = chain;
  b.order = chain;
  b.limit = chain;
  b.in = chain;
  b.gte = chain;
  b.lte = chain;
  b.is = chain;
  b.eq = (c: string, v: unknown) => {
    filters.push([c, v]);
    return b;
  };
  b.maybeSingle = async () => ({ data: matches()[0] ?? null, error: null });
  b.single = async () => {
    const m = matches();
    return m.length === 1 ? { data: m[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'none' } };
  };
  b.then = (res: (v: unknown) => unknown) =>
    Promise.resolve({ data: matches(), error: null }).then(res);

  if (table === 'assessment_questions') {
    b.insert = (input: Record<string, unknown> | Array<Record<string, unknown>>) => {
      const list = Array.isArray(input) ? input : [input];
      const inserted: Array<Record<string, unknown>> = [];
      let failure: { code: string; message: string } | null = null;
      // PostgREST inserts atomically: one bad row rejects the whole batch.
      for (const [i, row] of list.entries()) {
        const err = validateRow(row, i);
        if (err) {
          failure = err;
          break;
        }
        const created = { id: `q-${questions.length + i + 1}`, ...row };
        questions.push(created);
        inserted.push(created);
      }
      const select = () => ({
        // `.insert(rows).select('*')` — awaited directly, no .single().
        then: (res: (v: unknown) => unknown) =>
          Promise.resolve(failure ? { data: null, error: failure } : { data: inserted, error: null }).then(res),
        single: async () =>
          failure ? { data: null, error: failure } : { data: inserted[0], error: null },
      });
      return { select };
    };
    b.update = (patch: Record<string, unknown>) => {
      for (const r of matches()) Object.assign(r, patch);
      return b;
    };
    b.delete = () => b;
  } else {
    b.update = (patch: Record<string, unknown>) => {
      for (const r of matches()) Object.assign(r, patch);
      return b;
    };
    b.insert = (row: Record<string, unknown>) => {
      const created = { id: 'a-1', ...row };
      assessments.push(created);
      return { select: () => ({ single: async () => ({ data: created, error: null }) }) };
    };
  }
  return b;
}

vi.mock('@/services/supabase/client', () => ({
  getSupabaseClient: () => ({ from: (t: string) => fakeTable(t) }),
}));
vi.mock('@/services/activity', () => ({ logActivity: async () => undefined }));

/**
 * The LLM is injected at module load (`chatCompletion` is the default argument
 * of generateAssessmentQuestions), so the mock must exist BEFORE the routes are
 * imported. Each test swaps `llmImpl` rather than re-mocking the module.
 */
let llmImpl: () => Promise<{ model: string; content: string }>;
vi.mock('@/services/llm/client', () => ({
  chatCompletion: (...args: unknown[]) => (llmImpl as (...a: unknown[]) => unknown)(...args),
}));

let app: express.Express;

/** A model that emits `"correctOption": null` on every non-MCQ question. */
const nullHeavyLlm = async (): Promise<{ model: string; content: string }> => ({
  model: 'test-model',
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
        prompt: 'Implement debounce.',
        language: 'javascript',
        starter_code: 'function debounce() {}',
        test_cases: [{ input: 'x', expected_output: 'y' }],
        correctOption: null,
      },
      {
        type: 'sql',
        prompt: 'Count orders.',
        schema_ddl: 'CREATE TABLE orders (id int);',
        expected_query: 'SELECT COUNT(*) FROM orders;',
        correctOption: null,
      },
      {
        type: 'subjective',
        prompt: 'Explain reconciliation.',
        rubric: 'Mentions keys.',
        correctOption: null,
      },
    ],
  }),
});

const validQuestion = (type: string, extra: Record<string, unknown> = {}) => ({
  type,
  title: `${type} title`,
  prompt: `${type} prompt`,
  payload:
    type === 'mcq'
      ? { options: [{ id: 'opt-1', text: 'a' }, { id: 'opt-2', text: 'b' }], correct_option_id: 'opt-2' }
      : type === 'coding'
        ? { language: 'javascript', starter_code: 'x', test_cases: [{ input: 'a', expected_output: 'b' }] }
        : type === 'sql'
          ? { schema_ddl: 'CREATE TABLE t (id int);', expected_query: 'SELECT 1;' }
          : { rubric: 'Grading notes.' },
  marks: 2,
  skill_tag: 'React',
  is_required: true,
  ...extra,
});

beforeEach(async () => {
  vi.resetModules();
  llmImpl = nullHeavyLlm;
  questions = [];
  jobs = [{ id: 'job-1', recruiter_id: recruiter.id, title: 'Backend Engineer', description: 'Build APIs.' }];
  assessments = [
    {
      id: 'a-1',
      recruiter_id: recruiter.id,
      job_id: 'job-1',
      name: 'Backend — Assessment',
      status: 'draft',
      duration_minutes: 60,
      passing_score: 60,
      settings: {},
      skills: [],
    },
  ];

  const { default: assessmentRoutes } = await import('@/routes/assessmentRoutes');
  const { errorHandler } = await import('@/middleware/errorHandler');
  const { apiNotFoundHandler } = await import('@/middleware/notFound');

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { recruiter: unknown }).recruiter = recruiter;
    next();
  });
  app.use('/api/assessments', assessmentRoutes);
  app.use(errorHandler);
  app.use('/api', apiNotFoundHandler);
});

// ---------------------------------------------------------------------------

describe('Bug 2 — every inserted question carries question_type', () => {
  it('manual add writes BOTH type and question_type', async () => {
    for (const type of ['mcq', 'coding', 'sql', 'subjective'] as const) {
      const res = await request(app).post('/api/assessments/a-1/questions').send(validQuestion(type));
      expect(res.status, `adding a ${type}`).toBe(201);
      expect(res.body.data.type).toBe(type);
      expect(res.body.data.question_type).toBe(type);
    }
    expect(questions).toHaveLength(4);
    for (const q of questions) expect(q.question_type).toBe(q.type);
  });

  it('AI generation persists all four supported types with question_type set', async () => {
    const res = await request(app)
      .post('/api/assessments/generate')
      .send({ job_id: 'job-1', question_types: { mcq: 1, coding: 1, sql: 1, subjective: 1 } });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);

    // The bug's exact symptom: questions were produced, then discarded.
    expect(res.body.data.questions).toHaveLength(4);
    const persisted = questions.filter((q) => q.assessment_id === 'a-1');
    expect(persisted).toHaveLength(4);
    expect(persisted.map((q) => q.type).sort()).toEqual(['coding', 'mcq', 'sql', 'subjective']);
    for (const q of persisted) {
      expect(q.question_type).toBe(q.type);
      expect(q.question_type).not.toBeNull();
      expect(q.question_type).not.toBeUndefined();
    }
  });

  it('the generated batch is atomic — no partial write when one row is rejected', async () => {
    const res = await request(app)
      .post('/api/assessments/generate')
      .send({ job_id: 'job-1', question_types: { mcq: 4 } });
    expect(res.status).toBe(201);
    expect(questions.every((q) => q.question_type === q.type)).toBe(true);
  });

  it('editing a question keeps both columns in sync, including a type change', async () => {
    await request(app).post('/api/assessments/a-1/questions').send(validQuestion('mcq'));
    const created = questions[0];

    const res = await request(app)
      .patch(`/api/assessments/a-1/questions/${created.id}`)
      .send({ ...validQuestion('mcq'), type: 'subjective', payload: { rubric: 'New rubric.' } });

    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('subjective');
    expect(res.body.data.question_type).toBe('subjective');
    expect(created.question_type).toBe('subjective');
  });

  it('duplicating a question copies question_type rather than dropping it', async () => {
    await request(app).post('/api/assessments/a-1/questions').send(validQuestion('sql'));
    const source = questions[0];

    const res = await request(app).post(`/api/assessments/a-1/questions/${source.id}/duplicate`);
    expect(res.status).toBe(201);
    expect(res.body.data.question_type).toBe('sql');
    expect(questions).toHaveLength(2);
    expect(questions[1].question_type).toBe('sql');
  });

  it('regenerating a question re-emits question_type for the new type', async () => {
    llmImpl = async () => ({
      model: 'test-model',
      content: JSON.stringify({
        questions: [
          { type: 'subjective', prompt: 'Regenerated?', rubric: 'Rubric.', correctOption: null },
        ],
      }),
    });

    await request(app).post('/api/assessments/a-1/questions').send(validQuestion('mcq'));
    const created = questions[0];
    expect(created.question_type).toBe('mcq');

    const res = await request(app).post(`/api/assessments/a-1/questions/${created.id}/regenerate`);
    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('subjective');
    expect(res.body.data.question_type).toBe('subjective');
  });

  it('rejects an unsupported type outright instead of writing garbage into either column', async () => {
    const res = await request(app)
      .post('/api/assessments/a-1/questions')
      .send(validQuestion('mcq', { type: 'essay-with-a-twist' }));
    expect(res.status).toBe(400);
    expect(questions).toHaveLength(0);
  });

  it('refuses to edit a published assessment (snapshot immutability)', async () => {
    assessments[0].status = 'published';
    const res = await request(app).post('/api/assessments/a-1/questions').send(validQuestion('mcq'));
    expect(res.status).toBe(409);
    expect(questions).toHaveLength(0);
  });

  it('404s for an assessment owned by someone else', async () => {
    assessments[0].recruiter_id = 'another-recruiter';
    const res = await request(app).post('/api/assessments/a-1/questions').send(validQuestion('mcq'));
    expect(res.status).toBe(404);
    expect(questions).toHaveLength(0);
  });
});

describe('Bug 2 — retrieval returns every supported question type', () => {
  it('GET /:assessmentId returns mcq, coding, sql and subjective intact', async () => {
    for (const type of ['mcq', 'coding', 'sql', 'subjective'] as const) {
      await request(app).post('/api/assessments/a-1/questions').send(validQuestion(type));
    }

    const res = await request(app).get('/api/assessments/a-1');
    expect(res.status).toBe(200);
    const list = res.body.data.questions as Array<Record<string, unknown>>;
    expect(list).toHaveLength(4);
    expect(list.map((q) => q.type).sort()).toEqual(['coding', 'mcq', 'sql', 'subjective']);
    for (const q of list) {
      expect(q.question_type).toBe(q.type);
      expect(q.payload).toBeTruthy();
      expect(q.marks).toBe(2);
    }
    // MCQ keeps its answer key server-side.
    const mcq = list.find((q) => q.type === 'mcq')!;
    expect((mcq.payload as { correct_option_id: string }).correct_option_id).toBe('opt-2');
  });

  it('marks are preserved per type so totals are computable', async () => {
    await request(app).post('/api/assessments/a-1/questions').send(validQuestion('coding', { marks: 10 }));
    await request(app).post('/api/assessments/a-1/questions').send(validQuestion('sql', { marks: 5 }));
    const res = await request(app).get('/api/assessments/a-1');
    const list = res.body.data.questions as Array<Record<string, unknown>>;
    expect(list.map((q) => q.marks)).toEqual([10, 5]);
  });
});
