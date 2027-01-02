import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { FakeDb, makeClient } from './helpers/fakeSupabase';

/**
 * END-TO-END recruitment pipeline — the flow the product is built around,
 * driven over HTTP against the REAL routers and controllers, with only the
 * transport faked (Supabase in memory, email queued, LLM scripted).
 *
 *   job -> application -> screening -> shortlist -> assessment generation
 *   -> edit -> publish (immutable snapshot) -> invite -> candidate token
 *   -> autosave -> submit -> server-side scoring -> results review
 *   -> decision -> later rounds -> final decision
 *
 * Code-level verification only. It deliberately does NOT touch the live
 * Supabase: the live database has suffered data loss and is protected, and the
 * standalone E2E harness (`e2e-pipeline.cjs`) cleans up by DELETING rows it
 * created — which is a destructive action on the live DB and therefore out of
 * scope without authorisation. Everything here runs against a throwaway
 * in-memory double.
 */

const db = new FakeDb();

vi.mock('@/services/supabase/client', () => ({
  getSupabaseClient: () => makeClient(db),
}));

const enqueuedEmails: Array<Record<string, unknown>> = [];
vi.mock('@/services/queue/emailQueue', () => ({
  enqueueEmail: vi.fn(async (p: Record<string, unknown>) => {
    enqueuedEmails.push(p);
    return { queued: true, deduplicated: false };
  }),
  emailJobId: (k: string) => `email-${k}`,
}));

const scriptedAi: Array<Record<string, unknown>> = [];
vi.mock('@/services/llm/client', () => ({
  chatCompletion: async () => ({
    model: 'test-model',
    content: JSON.stringify(scriptedAi[scriptedAi.length - 1] ?? { questions: [] }),
  }),
}));

// Progression is async via BullMQ in production; capture jobs instead of
// connecting to Redis.
const progressionJobs: Array<Record<string, unknown>> = [];
vi.mock('@/services/queue/progressionQueue', () => ({
  enqueueProgressionJob: vi.fn(async (p: Record<string, unknown>) => {
    progressionJobs.push(p);
    return { deduplicated: false };
  }),
  progressionJobId: (t: string, id: string) => `${t}-${id}`,
}));

/**
 * Code execution stand-in: Judge0 is an external HTTP transport, which is not
 * part of what this file verifies. The in-process evaluator compiles the same
 * source the hidden-test grading path receives and returns real pass counts,
 * so `scoreQuestion` / `computeTotals` / `isPassing` run against genuine
 * results (unlike the real MockExecutionProvider, which refuses to score —
 * that refusal is exercised separately in unit tests).
 */
vi.mock('@/services/codeExecution', () => {
  const runJs = (source: string, input: string): string => {
    const declared = source.match(/function\s+([A-Za-z_$][\w$]*)(?=\s*\()/);
    const entry = declared?.[1] ?? 'main';
    const fn = new Function('input', `${source}\n;return ${entry}(input);`);
    return String(fn(input));
  };
  const provider = {
    name: 'in-process-e2e',
    isMock: false,
    runVisible: async ({ sourceCode, visibleTests }: { sourceCode: string; visibleTests: Array<{ input: string }> }) => ({
      stdout: visibleTests.map((t) => runJs(sourceCode, t.input)).join('\n'),
      stderr: '',
      exitCode: 0,
      executionTimeMs: 1,
      timedOut: false,
      testResults: visibleTests.map((t) => ({ input: t.input, passed: true, actual: runJs(sourceCode, t.input) })),
      provider: 'in-process-e2e',
      isMock: false,
    }),
    evaluateSubmission: async ({
      sourceCode,
      hiddenTests,
    }: {
      sourceCode: string
      hiddenTests: Array<{ input: string; expected_output: string }>
    }) => {
      let hiddenPassed = 0;
      for (const t of hiddenTests) {
        try {
          if (runJs(sourceCode, t.input) === t.expected_output) hiddenPassed += 1;
        } catch {
          // A throwing solution simply fails the case, like a real runner.
        }
      }
      return {
        hiddenPassed,
        hiddenTotal: hiddenTests.length,
        provider: 'in-process-e2e',
        isMock: false,
        untrustworthy: false,
      };
    },
  };
  return {
    getExecutionProvider: () => provider,
    executionMode: () => ({ provider: 'in-process-e2e', isMock: false, judge0Configured: false }),
    runVisibleCode: async (input: { sourceCode: string; visibleTests: Array<{ input: string }> }) =>
      provider.runVisible(input),
    evaluateCodeSubmission: async (input: { sourceCode: string; hiddenTests: Array<{ input: string; expected_output: string }> }) =>
      provider.evaluateSubmission(input),
  };
});

vi.mock('@/services/events', () => ({
  broadcast: vi.fn(),
  initWebSocketServer: vi.fn(),
}));
vi.mock('@/services/websocket', () => ({
  broadcast: vi.fn(),
  initWebSocketServer: vi.fn(),
}));
vi.mock('@/services/redis/manager', () => ({
  ensureRedisConnected: async () => {},
  setRedisClientOrigin: () => {},
  getRedisClient: () => null,
}));
vi.mock('@/services/qdrant/client', () => ({
  healthCheck: async () => true,
  isQdrantAvailable: async () => false, // exercise the Supabase keyword fallback
  resetQdrantAvailability: () => {},
  getQdrantClient: () => {
    throw new Error('Qdrant should not be called in the fallback E2E path');
  },
  getClient: () => null,
}));

const REC = 'recruiter-e2e';
const JOB = 'job-e2e';
const OTHER_JOB = 'job-other';
const CAND = 'cand-a';
const NOW = new Date().toISOString();

function shortlistRow(): Record<string, unknown> {
  return {
    job_id: JOB,
    candidate_id: CAND,
    overall: 85,
    semantic_score: 80,
    skills_score: 80,
    experience_score: 80,
    education_score: 80,
    ai_overall: 80,
    ai_status: 'shortlisted',
    status: 'shortlisted',
    matched_skills: ['Node', 'SQL'],
    missing_skills: ['Go'],
    recruiter_override: false,
    override_reason: null,
    override_by: null,
    explanation: null,
    created_at: NOW,
    updated_at: NOW,
  };
}

function seedBase() {
  db.seed('recruiters', [{ id: REC, clerk_id: 'clerk_e2e' }]);
  db.seed('jobs', [
    {
      id: JOB,
      recruiter_id: REC,
      title: 'Backend Engineer',
      description: 'Own the backend services.',
      status: 'open',
      progression_config: {},
      required_skills: ['Node'],
      education_required: '',
      experience_min: 1,
      experience_max: null,
    },
  ]);
  db.seed('candidates', [
    { id: 'cand-a', recruiter_id: REC, full_name: 'Ada Lovelace', email: 'ada@example.com', current_status: 'Applied' },
    { id: 'cand-b', recruiter_id: REC, full_name: 'Grace Hopper', email: 'grace@example.com', current_status: 'Applied' },
  ]);
  seedApplications();
  db.seed('screening_results', []);
  db.seed('candidate_status_log', []);
  db.seed('hiring_progression_events', []);
  db.seed('hiring_stages', []);
  db.seed('assessments', []);
  db.seed('assessment_questions', []);
  db.seed('assessment_invites', []);
  db.seed('assessment_attempts', []);
  db.seed('assessment_answers', []);
  db.seed('assessment_snapshots', []);
  db.seed('interviews', []);
  db.seed('interview_invites', []);
  db.seed('interview_evaluations', []);
  db.seed('candidate_timeline_events', []);
  db.seed('email_logs', []);
  db.seed('candidate_sessions', []);
  db.addUniqueConstraint('assessment_attempts', ['assessment_id', 'candidate_id', 'attempt_number']);
  db.addUniqueConstraint('assessment_snapshots', ['assessment_id', 'version']);
  db.addUniqueConstraint('job_applications', ['job_id', 'candidate_id']);
  db.addUniqueConstraint('assessment_invites', ['assessment_id', 'candidate_id']);
  db.addUniqueConstraint('assessment_answers', ['attempt_id', 'question_id']);
  db.derive('job_pipeline', () =>
    db
      .rows('job_applications')
      .map(({ current_stage, ...rest }) => ({ ...rest, stage: current_stage })),
  );
}

function seedApplications() {
  db.seed('job_applications', [
    {
      id: 'app-a',
      job_id: JOB,
      candidate_id: CAND,
      recruiter_id: REC,
      current_stage: 'Screening',
      source: 'recruiter_upload',
      applied_at: NOW,
      stage_changed_at: NOW,
      updated_at: NOW,
    },
    {
      id: 'app-b',
      job_id: JOB,
      candidate_id: 'cand-b',
      recruiter_id: REC,
      current_stage: 'Applied',
      source: 'recruiter_upload',
      applied_at: NOW,
      stage_changed_at: NOW,
      updated_at: NOW,
    },
  ]);
}

let app: Express;

beforeEach(async () => {
  vi.resetModules();
  seedBase();
  const { default: routes } = await import('@/routes');
  const { errorHandler } = await import('@/middleware/errorHandler');
  const { apiNotFoundHandler } = await import('@/middleware/notFound');
  const express = (await import('express')).default;

  app = express();
  app.use(express.json({ limit: '2mb' }));
  // Recruiter identity injected directly; Clerk and the network are not what
  // this file verifies.
  app.use(((req: unknown, _res: unknown, next: () => void) => {
    (req as { recruiter: unknown }).recruiter = { id: REC, clerk_id: 'clerk_e2e' };
    next();
  }) as never);
  app.use('/api', routes);
  app.use(errorHandler);
  app.use('/api', apiNotFoundHandler);
});

// ── typed supertest helpers ─────────────────────────────────────────────────
const anyApp = () => app;
type Res = {
  status: number
  headers: Record<string, string>
  body: {
    success: boolean
    error?: string
    code?: string
    data?: Record<string, unknown> & {
      pipeline?: Array<Record<string, unknown>>
      questions?: Array<Record<string, unknown>>
      assessmentId?: string
      attemptId?: string
      expiresAt?: string | null
      stage?: string
      changed?: boolean
      deduplicated?: boolean
      passed?: boolean
      score?: number
      percentage?: number
      counts?: Record<string, number>
      message?: string
    }
  }
}
const post = (url: string, body?: object) =>
  request(app).post(url).send(body ?? {}) as unknown as Promise<Res>
const patch = (url: string, body?: object) =>
  request(app).patch(url).send(body ?? {}) as unknown as Promise<Res>
const get = (url: string) => request(app).get(url) as unknown as Promise<Res>
const del = (url: string, body?: object) =>
  request(app).delete(url).send(body ?? {}) as unknown as Promise<Res>

/** Publish the flow's standard AI payload. */
function scriptAi() {
  scriptedAi.length = 0;
  scriptedAi.push({
    questions: [
      {
        type: 'mcq',
        prompt: 'Which SQL clause filters rows?',
        options: ['ORDER BY', 'WHERE', 'LIMIT'],
        correctOption: 1,
        marks: 5,
      },
      {
        type: 'coding',
        prompt: 'Write a function that returns n * 2.',
        language: 'javascript',
        starter_code: 'function double(n) {}',
        test_cases: [{ input: '4', expected_output: '8' }],
        marks: 10,
        // The AI quirk behind Bug 3.
        correctOption: null,
      },
    ],
  });
}

async function navigate(): Promise<{ assessmentId: string; mcqId: string; codedId: string }> {
  scriptAi();
  const gen = await post('/api/assessments/generate', { job_id: JOB, question_types: { mcq: 1, coding: 1 } });
  expect(gen.status, `generate: ${gen.body.error ?? ''}`).toBe(201);
  const assessmentId = String(gen.body.data?.assessmentId);
  const rows = db.rows('assessment_questions') as Array<Record<string, unknown>>;
  return {
    assessmentId,
    mcqId: String(rows.find((q) => q.type === 'mcq')?.id),
    codedId: String(rows.find((q) => q.type === 'coding')?.id),
  };
}

/** Generate + publish for the downstream legs. */
async function publishStd(): Promise<{ ids: { assessmentId: string; mcqId: string; codedId: string } }> {
  const ids = await navigate();
  const res = await post(`/api/assessments/${ids.assessmentId}/publish`, {});
  expect(res.status, `publish: ${res.body.error ?? ''}`).toBe(200);
  return { ids };
}

// ═══════════════════════════════════════════════════════════════════════════
// LEG 1 — job creation, lifecycle and cross-job isolation
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 1 — job creation and lifecycle', () => {
  it('creates a job whose status is written explicitly, never the legacy default (Bug 1)', async () => {
    const res = await post('/api/jobs', { title: 'QA Engineer' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const created = db.inserted.jobs[0] as Record<string, unknown>;
    expect(created.status).toBe('open');
    expect(created.status).not.toBe('draft');
    // Explicitly checked instead of inferred from the row, so the assertion
    // fails loudly if the handler ever goes back to relying on the default.
    expect(Object.keys(created)).toContain('status');
  });

  it('rejects the legacy status vocabulary with 400 rather than leaking a DB 23514', async () => {
    const res = await post('/api/jobs', { title: 'Nope', status: 'draft' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/open\|closed|open.*closed|closed/i);
    expect(db.rows('jobs')).toHaveLength(1); // only the seeded one
  });

  it('keeps the job lifecycle separate from the assessment lifecycle', async () => {
    const res = await post('/api/jobs', { title: 'Mixed', status: 'published' });
    expect(res.status).toBe(400);
  });

  it('closes a job, then reopens it, preserving the record throughout', async () => {
    db.seed('job_applications', [
      {
        id: 'app-close',
        job_id: JOB,
        candidate_id: 'cand-b',
        recruiter_id: REC,
        current_stage: 'Applied',
        source: 'recruiter_upload',
        applied_at: NOW,
        updated_at: NOW,
      },
    ]);

    await patch(`/api/jobs/${JOB}/status`, { status: 'closed' });
    expect((db.rows('jobs')[0] as Record<string, unknown>).status).toBe('closed');
    expect(db.rows('job_applications')).toHaveLength(1); // nothing deleted

    const reopened = await patch(`/api/jobs/${JOB}/status`, { status: 'open' });
    expect(reopened.status).toBe(200);
    expect((db.rows('jobs')[0] as Record<string, unknown>).status).toBe('open');
    expect((db.rows('jobs')[0] as Record<string, unknown>).reopened_at).toBeTruthy();
    expect(db.rows('job_applications')).toHaveLength(1);
  });

  it('is idempotent — repeating the same transition reports changed:false', async () => {
    db.seed('job_applications', []);
    const first = await patch(`/api/jobs/${JOB}/status`, { status: 'closed' });
    const second = await patch(`/api/jobs/${JOB}/status`, { status: 'closed' });
    expect(second.status).toBe(200);
    expect(second.body.data?.changed).toBe(false);
    expect(first.body.data?.changed).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 2 — shortlist and cross-job isolation
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 2 — shortlisting is job-scoped, audited and idempotent', () => {
  beforeEach(() => {
    db.seed('screening_results', [shortlistRow()]);
  });

  it('shortlists for THIS job and stamps the application + timeline', async () => {
    const res = await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    expect(res.status).toBe(201);
    expect(res.body.data?.stage).toBe('Shortlisted');

    const appRow = db.rows('job_applications').find((r) => r.candidate_id === CAND);
    expect(appRow?.current_stage).toBe('Shortlisted');
    expect(appRow?.shortlisted_at).toBeTruthy();
    expect(appRow?.shortlisted_by).toBe(REC);

    const logs = db.rows('candidate_status_log').filter((r) => r.candidate_id === CAND);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('Shortlisted');
  });

  it('is idempotent — the second call creates no new timeline event', async () => {
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    const logs = db.rows('candidate_status_log').length;

    const again = await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    expect(again.status).toBe(200);
    expect(again.body.data?.changed).toBe(false);
    expect(db.rows('candidate_status_log')).toHaveLength(logs);
  });

  it('does not touch a global candidate status, only the job application', async () => {
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    const cand = db.rows('candidates').find((c) => c.id === CAND);
    expect(cand?.current_stage).toBeUndefined();
    expect(['Applied', 'Shortlisted']).toContain(String(cand?.current_status ?? 'Applied'));
  });

  it('keeps one candidate in different stages for different jobs', async () => {
    db.seed('job_applications', [
      ...(db.rows('job_applications') as Array<Record<string, unknown>>),
      {
        id: 'app-other',
        job_id: OTHER_JOB,
        candidate_id: CAND,
        recruiter_id: REC,
        current_stage: 'Rejected',
        source: 'recruiter_upload',
        applied_at: NOW,
        stage_changed_at: NOW,
        updated_at: NOW,
      },
    ]);

    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});

    const stages = db
      .rows('job_applications')
      .filter((a) => a.candidate_id === CAND)
      .reduce((acc, a) => ({ ...acc, [String(a.job_id)]: a.current_stage }), {});
    expect(stages[JOB]).toBe('Shortlisted');
    expect(stages[OTHER_JOB]).toBe('Rejected');
  });

  it('un-shortlisting is reversible and audited', async () => {
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    const res = await del(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, { reason: 'wrong role' });
    expect(res.status).toBe(200);
    const appRow = db.rows('job_applications').find((r) => r.candidate_id === CAND);
    expect(appRow?.current_stage).toBe('Screening');
    // The audit trail keeps the history — it is not erased.
    expect(db.rows('candidate_status_log').length).toBeGreaterThanOrEqual(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 3 — assessment generation, validation and persistence
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 3 — AI generation persists every supported type (Bugs 2 + 3)', () => {
  beforeEach(async () => {
    db.seed('screening_results', [shortlistRow()]);
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
  });

  it('persists mcq + coding with question_type set for both', async () => {
    scriptAi();
    const res = await post('/api/assessments/generate', { job_id: JOB, question_types: { mcq: 1, coding: 1 } });
    expect(res.status).toBe(201);
    expect(res.body.data?.questions).toHaveLength(2);

    const persisted = db.rows('assessment_questions') as Array<Record<string, unknown>>;
    expect(persisted).toHaveLength(2);
    for (const q of persisted) {
      expect(q.question_type).toBe(q.type);
      expect(q.position).toBeTypeOf('number');
      expect(q.marks).toBeTypeOf('number');
    }
    expect(persisted.map((q) => q.type).sort()).toEqual(['coding', 'mcq']);
  });

  it('weights marks per question and keeps the MCQ answer key server-side', async () => {
    scriptAi();
    await post('/api/assessments/generate', { job_id: JOB, question_types: { mcq: 1 } });
    const mcq = (db.rows('assessment_questions').find((q) => q.type === 'mcq') ?? {}) as Record<string, unknown>;
    expect(mcq.marks).toBe(5);
    const payload = mcq.payload as { correct_option_id?: string; options?: unknown };
    expect(payload.options).toHaveLength(3);
    expect(payload.correct_option_id).toBe('opt-2');
  });

  it('survives a partially malformed AI batch and only drops the bad one', async () => {
    scriptedAi.length = 0;
    scriptedAi.push({
      questions: [
        {
          type: 'subjective',
          prompt: 'Explain ACID properties.',
          rubric: 'Atomicity, Isolation keys.',
          correctOption: null,
        },
        {
          type: 'mcq',
          prompt: 'Which hook manages side effects?',
          options: ['useState', 'useEffect'],
          correctOption: 1,
        },
        { type: 'nonsense-type', prompt: 'Bad type?' },
      ],
    });
    const res = await post('/api/assessments/generate', { job_id: JOB, question_types: { subjective: 1, mcq: 1 } });
    expect(res.status).toBe(201);
    expect(res.body.data?.questions).toHaveLength(2);
    expect(res.body.data?.questions.map((q) => q.type).sort()).toEqual(['mcq', 'subjective']);
    // Nothing silently vanished — the recruiter is told what was skipped.
    expect((res.body.data as Record<string, unknown>).dropped).toBe(1);
    expect(((res.body.data as Record<string, unknown>).warnings as string[]).length).toBeGreaterThan(0);
  });

  it('rejects a request with zero requested questions before calling the model', async () => {
    scriptAi();
    const res = await post('/api/assessments/generate', { job_id: JOB, question_types: {} });
    expect(res.status).toBe(400);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 4 — publish, immutable version, edit lock, invite
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 4 — publish creates an immutable, versioned snapshot', () => {
  let ids: { assessmentId: string; mcqId: string; codedId: string };

  beforeEach(async () => {
    db.seed('screening_results', [shortlistRow()]);
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    ids = await navigate();
  });

  it('publishes and stamps assessment + snapshot rows', async () => {
    const res = await post(`/api/assessments/${ids.assessmentId}/publish`, {});
    expect(res.status).toBe(200);

    const assessment = db.rows('assessments').find((a) => a.id === ids.assessmentId) as Record<string, unknown>;
    expect(assessment.status).toBe('published');
    expect(Number(assessment.snapshot_version)).toBeGreaterThan(0);
    expect(assessment.published_snapshot).toBeTruthy();
    const snap = db.rows('assessment_snapshots').find((s) => s.assessment_id === ids.assessmentId);
    expect(snap).toBeDefined();
    expect(Number(snap?.version)).toBeGreaterThan(0);
  });

  it('refuses to edit a published assessment and leaves questions untouched', async () => {
    await post(`/api/assessments/${ids.assessmentId}/publish`, {});
    // questionPayloadSchema is a full-replace body: `type` is required.
    const res = await patch(`/api/assessments/${ids.assessmentId}/questions/${ids.mcqId}`, {
      type: 'mcq',
      prompt: 'Should be blocked.',
      payload: {},
      marks: 5,
    });
    expect(res.status).toBe(409);
    const q = db.rows('assessment_questions').find((r) => r.id === ids.mcqId);
    expect(q?.prompt).toBe('Which SQL clause filters rows?');
  });

  it('editing a DRAFT is allowed — marks update sticks', async () => {
    const before = (db.rows('assessment_questions') as Array<Record<string, unknown>>)
      .map((q) => q.position)
      .sort();
    expect(before).toEqual([0, 1]);

    const res = await patch(`/api/assessments/${ids.assessmentId}/questions/${ids.mcqId}`, {
      type: 'mcq',
      prompt: 'Which SQL clause filters rows?',
      payload: {
        options: [
          { id: 'opt-1', text: 'ORDER BY' },
          { id: 'opt-2', text: 'WHERE' },
          { id: 'opt-3', text: 'LIMIT' },
        ],
        correct_option_id: 'opt-2',
      },
      marks: 100,
    });
    expect(res.status).toBe(200);
    expect((db.rows('assessment_questions').find((r) => r.id === ids.mcqId) as Record<string, unknown>).marks).toBe(100);
  });

  it('republishing creates a NEW version while the earlier snapshot is preserved', async () => {
    await post(`/api/assessments/${ids.assessmentId}/publish`, {});
    const v1 = db.rows('assessment_snapshots').find((s) => s.assessment_id === ids.assessmentId);
    const v1Version = Number(v1?.version);
    const v1Snapshot = v1?.snapshot;

    await post(`/api/assessments/${ids.assessmentId}/unpublish`, {});
    await post(`/api/assessments/${ids.assessmentId}/publish`, {});

    const versions = db
      .rows('assessment_snapshots')
      .filter((s) => s.assessment_id === ids.assessmentId)
      .map((s) => Number(s.version))
      .sort();
    expect(versions).toHaveLength(2);
    expect(versions[0]).toBe(v1Version);
    expect(
      db.rows('assessment_snapshots').find((s) => Number(s.version) === v1Version)?.snapshot,
    ).toEqual(v1Snapshot);
  });

  it('publishing a draft with zero questions is rejected', async () => {
    const empty = db.rows('assessments')[0] as Record<string, unknown>;
    // Delete every question through the real endpoint so the draft is empty.
    for (const q of [...(db.rows('assessment_questions') as Array<Record<string, unknown>>)]) {
      await del(`/api/assessments/${String(q.assessment_id)}/questions/${String(q.id)}`);
    }
    const res = await post(`/api/assessments/${String(empty.id)}/publish`, {});
    expect(res.status).toBe(400);
  });

  it('only shortlisted candidates are returned as invite-eligible', async () => {
    const res = await get(`/api/assessments/${db.rows('assessments')[0]!.id}/eligible-candidates`);
    expect(res.status).toBe(200);
    const ids = (res.body.data?.candidates ?? []).map((c) => String(c.candidateId ?? c.candidate_id ?? c.id));
    expect(ids).toContain(CAND);
    expect(ids).not.toContain('cand-b'); // not shortlisted
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 5 — invite → candidate token → autosave → submit → server-side scoring
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 5 — invitation, candidate attempt and scoring', () => {
  beforeEach(async () => {
    db.seed('screening_results', [shortlistRow()]);
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
  });

  it('refuses to invite a candidate who is not shortlisted', async () => {
    const { ids } = await publishStd();
    await del(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    const res = await post(`/api/assessments/${ids.assessmentId}/invites`, {
      candidateIds: [CAND],
    });
    expect(res.status).toBe(409);
    expect(res.body.data?.invited ?? []).toHaveLength(0);
  });

  it('walks invite → exchange → autosave → run code → submit → scored', async () => {
    const { ids } = await publishStd();

    // ── invite: 200, token-bearing link, queued email, snapshot pin ──
    const invite = await post(`/api/assessments/${ids.assessmentId}/invites`, {
      candidateIds: [CAND],
    });
    expect(invite.status, `invite: ${JSON.stringify(invite.body).slice(0, 400)}`).toBe(200);
    const invitedRow = (invite.body.data?.invited as Array<{ candidateId: string; email: string; link: string }>)[0];
    expect(invitedRow?.candidateId).toBe(CAND);
    expect(invitedRow?.email).toBe('ada@example.com');
    const rawToken = invitedRow!.link.split('/').pop() as string;
    expect(rawToken.length).toBeGreaterThanOrEqual(20);
    expect(Number(invite.body.data?.snapshotVersion)).toBeGreaterThanOrEqual(1);

    // Exactly ONE email goes out, keyed for idempotent retry.
    expect(enqueuedEmails).toHaveLength(1);
    expect(enqueuedEmails[0].to).toBe('ada@example.com');
    expect(String(enqueuedEmails[0].idempotencyKey)).toContain(CAND);

    const inviteRow = db.rows('assessment_invites').find((r) => r.candidate_id === CAND);
    expect(inviteRow?.status).toBe('sent');
    expect(Number(inviteRow?.snapshot_version)).toBe(Number(invite.body.data?.snapshotVersion));
    expect(inviteRow?.token_hash).toBeTypeOf('string');

    // The application moves into the Assessment stage at invite time.
    const appRow = db.rows('job_applications').find((r) => r.candidate_id === CAND);
    expect(appRow?.current_stage).toBe('Assessment');

    // Re-inviting is a no-op (no second email, no second row).
    const again = await post(`/api/assessments/${ids.assessmentId}/invites`, { candidateIds: [CAND] });
    expect(again.status).toBe(200);
    expect(again.body.data?.invited ?? []).toHaveLength(0);
    expect(enqueuedEmails).toHaveLength(1);

    // ── exchange: an invalid token is rejected before any session exists ──
    const bad = await post('/api/candidate/assessment/exchange', { token: 'definitely-not-a-token' });
    expect(bad.status).toBe(404);

    const agent = request.agent(anyApp());
    const exchange = await agent
      .post('/api/candidate/assessment/exchange')
      .send({ token: rawToken });
    expect(exchange.status, `exchange: ${JSON.stringify(exchange.body).slice(0, 400)}`).toBe(200);
    const cookieHeader = String(exchange.headers['set-cookie']);
    expect(cookieHeader).toContain('hs_candidate=');
    const attemptId = String(exchange.body.data?.attemptId);

    // Session check behind the cookie.
    const session = await agent.get('/api/candidate/session');
    expect(session.status).toBe(200);
    expect(session.body.data?.candidateId).toBe(CAND);
    expect(session.body.data?.scope).toBe('assessment');

    // Unauthenticated requests without the session cookie fail closed.
    const unauth = await get('/api/candidate/assessment');
    expect(unauth.status).toBe(401);

    // ── candidate loads the paper: answers hidden, no correct_option_id ──
    const paper = await agent.get('/api/candidate/assessment');
    expect(paper.status, `paper: ${JSON.stringify(paper.body).slice(0, 300)}`).toBe(200);
    const paperQuestions = (paper.body.data?.questions ?? []) as Array<Record<string, unknown>>;
    expect(paperQuestions).toHaveLength(2);
    for (const q of paperQuestions) {
      const payload = (q.payload ?? {}) as Record<string, unknown>;
      expect(payload.correct_option_id).toBeUndefined();
    }

    // ── autosave both answers (double-save overwrites, idempotent) ──
    const mcqQuestion = paperQuestions.find((q) => q.type === 'mcq') as { id: string };
    const codingQuestion = paperQuestions.find((q) => q.type === 'coding') as { id: string };
    expect(mcqQuestion?.id).toBeTruthy();
    expect(codingQuestion?.id).toBeTruthy();

    const save1 = await agent
      .patch(`/api/candidate/attempts/${attemptId}/answers`)
      .send({ questionId: mcqQuestion.id, answer: { selected_option_id: 'opt-2' } });
    expect(save1.status, `save1: ${JSON.stringify(save1.body).slice(0, 300)}`).toBe(200);
    // Same question saved again — autosave overwrite, not a duplicate row.
    const save2 = await agent
      .patch(`/api/candidate/attempts/${attemptId}/answers`)
      .send({ questionId: mcqQuestion.id, answer: { selected_option_id: 'opt-2' } });
    expect(save2.status).toBe(200);
    expect((db.rows('assessment_answers') as Array<Record<string, unknown>>).filter((a) => a.question_id === mcqQuestion.id)).toHaveLength(1);

    // Candidate code, saved via the code-capable autosave call.
    const save3 = await agent
      .patch(`/api/candidate/attempts/${attemptId}/answers`)
      .send({ questionId: codingQuestion.id, answer: { value: 'ok' }, language: 'javascript', code: 'function double(n) { return n * 2; }' });
    expect(save3.status).toBe(200);

    // ── run code (visible tests only, no scoring) ──
    const runRes = await agent
      .post(`/api/candidate/attempts/${attemptId}/code/run`)
      .send({ questionId: codingQuestion.id, language: 'javascript', sourceCode: 'function double(n) { return n * 2; }' });
    expect(runRes.status, `run: ${JSON.stringify(runRes.body).slice(0, 300)}`).toBe(200);
    expect(runRes.body.data?.stdout).toBe('8');
    expect(runRes.body.data?.testResults).toHaveLength(1);

    // ── submit: server-side hidden grading; MCQ + coding both full marks ──
    const submitRes = await agent.post(`/api/candidate/attempts/${attemptId}/submit`).send({});
    expect(submitRes.status, `submit: ${JSON.stringify(submitRes.body).slice(0, 300)}`).toBe(200);
    expect(submitRes.body.data?.score).toBe(15); // 5 mcq + 10 coding
    expect(submitRes.body.data?.maxScore).toBe(15);
    expect(submitRes.body.data?.percentage).toBe(100);
    expect(submitRes.body.data?.passed).toBe(true);
    expect(submitRes.body.data?.deduplicated).toBe(false);

    const attemptRow = db.rows('assessment_attempts').find((r) => String(r.id) === attemptId);
    expect(attemptRow?.status).toBe('evaluated');
    expect(Number(attemptRow?.snapshot_version)).toBe(Number(inviteRow?.snapshot_version));

    // Invite closure and the async progression trigger.
    const inviteAfter = db.rows('assessment_invites').find((r) => r.candidate_id === CAND);
    expect(inviteAfter?.status).toBe('completed');
    expect(progressionJobs).toHaveLength(1);
    expect(progressionJobs[0].fromStage).toBe('Assessment');
    expect(progressionJobs[0].triggerType).toBe('assessment_submission');
    expect(progressionJobs[0].passed).toBe(true);

    // ── double-submit is idempotent and never re-scores ──
    const resubmit = await agent.post(`/api/candidate/attempts/${attemptId}/submit`).send({});
    expect(resubmit.status).toBe(200);
    expect(resubmit.body.data?.deduplicated).toBe(true);
    expect(resubmit.body.data?.score).toBe(15);
    expect(progressionJobs).toHaveLength(1); // no second progression job

    // ── answers were graded answer-by-answer ──
    const answers = db.rows('assessment_answers') as Array<Record<string, unknown>>;
    const mcqAnswer = answers.find((a) => a.question_id === mcqQuestion.id);
    const codeAnswer = answers.find((a) => a.question_id === codingQuestion.id);
    expect(mcqAnswer?.score).toBe(5);
    expect(mcqAnswer?.is_correct).toBe(true);
    expect(codeAnswer?.score).toBe(10);
  });

  it('rejects an expired invitation token with 410', async () => {
    const { ids } = await publishStd();
    const invite = await post(`/api/assessments/${ids.assessmentId}/invites`, { candidateIds: [CAND] });
    const rawToken = ((invite.body.data?.invited as Array<{ link: string }>)[0]?.link ?? '').split('/').pop();
    // Published assessments lock field edits (verdict above), and the window is
    // copied onto the invite AT SEND TIME. Expiry is simulated by advancing the
    // invite row past its window — exactly what a candidate opening a stale link
    // hits after the window passed.
    const inviteRow = db.rows('assessment_invites').find((r) => r.candidate_id === CAND);
    inviteRow!.available_until = '2000-01-01T00:00:00Z';
    const res = await post('/api/candidate/assessment/exchange', { token: rawToken });
    expect(res.status).toBe(410);
    expect(db.rows('assessment_attempts')).toHaveLength(0);
  });

  it('rejects a revoked invitation token with 410', async () => {
    const { ids } = await publishStd();
    const invite = await post(`/api/assessments/${ids.assessmentId}/invites`, { candidateIds: [CAND] });
    const rawToken = ((invite.body.data?.invited as Array<{ link: string }>)[0]?.link ?? '').split('/').pop();
    // Revoke through the real endpoint.
    const revoked = await post(`/api/assessments/${ids.assessmentId}/invites/${CAND}/revoke`, {});
    expect(revoked.status).toBe(200);
    const res = await post('/api/candidate/assessment/exchange', { token: rawToken });
    expect(res.status).toBe(410);
    expect(db.rows('assessment_attempts')).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 6 — decision, technical round, offer, hire — and the audit trail
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 6 — downstream decisions', () => {
  beforeEach(async () => {
    db.seed('screening_results', [shortlistRow()]);
    await post(`/api/jobs/${JOB}/applications/${CAND}/shortlist`, {});
    // The candidate completed the assessment leg: issuing the invite moved the
    // application from Shortlisted into Assessment (that transition is fully
    // exercised in leg 5). Decisions here start from that stage.
    const app = db.rows('job_applications').find((a) => a.candidate_id === CAND);
    app!.current_stage = 'Assessment';
  });

  it('moves a shortlisted candidate into Technical Round with score context recorded', async () => {
    const res = await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, {
      decision: 'Technical Round',
      percentage: 100,
      passed: true,
    });
    expect(res.status, `decision: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    const appRow = db.rows('job_applications').find((r) => r.candidate_id === CAND);
    expect(appRow?.current_stage).toBe('Technical Round');

    const logs = db.rows('candidate_status_log').filter((r) => r.candidate_id === CAND);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    expect(logs[logs.length - 1].status).toBe('Technical Round');
  });

  it('rejects an invalid decision value with 400', async () => {
    const res = await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, { decision: 'Promoted' });
    expect(res.status).toBe(400);
    expect(db.rows('job_applications').find((r) => r.candidate_id === CAND)?.current_stage).toBe('Assessment');
  });

  it('rejects a REJECTED decision with a reason recorded and application updated', async () => {
    const res = await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, {
      decision: 'Rejected',
      reason: 'Not a culture fit',
    });
    expect(res.status, `reject: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    const appRow = db.rows('job_applications').find((r) => r.candidate_id === CAND);
    expect(appRow?.current_stage).toBe('Rejected');
  });

  it('schedules a technical interview from the decision stage', async () => {
    const decision = await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, { decision: 'Technical Round' });
    expect(decision.status, `decision: ${JSON.stringify(decision.body).slice(0, 200)}`).toBe(200);
    // Compute a future date at runtime — a hardcoded date rots the moment the
    // system clock passes it (the validator rejects past dates with 400).
    const futureDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const res = await post(`/api/candidates/${CAND}/interviews`, {
      scheduledDate: futureDate,
      scheduledTime: '10:00',
      interviewType: 'in_person',
      interviewerName: 'Priya',
    });
    expect(res.status, `schedule: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    const row = db.rows('interviews')[0] as Record<string, unknown> | undefined;
    expect(row).toBeTruthy();
    expect(row?.candidate_id).toBe(CAND);
    expect(row?.scheduled_date ?? row?.scheduledDate).toBeTruthy();
  });

  it('runs the stepwise decision path to the hire finale', async () => {
    await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, { decision: 'Technical Round' });
    const interview = await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, { decision: 'Interview' });
    expect(interview.status, `interview decision: ${JSON.stringify(interview.body).slice(0, 200)}`).toBe(200);
    const final = await post(`/api/jobs/${JOB}/applications/${CAND}/decision`, { decision: 'Final Decision' });
    expect(final.status, `final decision: ${JSON.stringify(final.body).slice(0, 200)}`).toBe(200);
    expect(
      db.rows('job_applications').find((r) => r.candidate_id === CAND)?.current_stage,
    ).toBe('Final Decision');

    const offer = await post(`/api/candidates/${CAND}/offer`, { salary: 90000 });
    expect(offer.status, `offer: ${JSON.stringify(offer.body).slice(0, 300)}`).toBe(200);
    const cand = db.rows('candidates').find((c) => c.id === CAND);
    expect(String(cand?.current_status)).toBe('Offered');

    const hire = await post(`/api/candidates/${CAND}/hire`, {});
    expect(hire.status, `hire: ${JSON.stringify(hire.body).slice(0, 300)}`).toBe(200);
    expect(String(db.rows('candidates').find((c) => c.id === CAND)?.current_status)).toBe('Hired');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 7 — workspace counts and exact (untruncated) pipeline numbers
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 7 — workspace counts match reality exactly', () => {
  beforeEach(() => {
    db.seed('screening_results', [shortlistRow()]);
  });

  it('reports exact per-stage and assessment sub-state counts with pipelineTotal', async () => {
    // Build a pipeline: 1 Assessment (completed, passed), 1 Assessment
    // (invited, in progress), 1 Screening, 1 Rejected, 1 Hired.
    db.seed('job_applications', [
      { id: 'app-1', job_id: JOB, candidate_id: 'cand-1', recruiter_id: REC, current_stage: 'Assessment', source: 'recruiter_upload', applied_at: NOW, updated_at: NOW },
      { id: 'app-2', job_id: JOB, candidate_id: 'cand-2', recruiter_id: REC, current_stage: 'Assessment', source: 'recruiter_upload', applied_at: NOW, updated_at: NOW },
      { id: 'app-3', job_id: JOB, candidate_id: 'cand-3', recruiter_id: REC, current_stage: 'Screening', source: 'recruiter_upload', applied_at: NOW, updated_at: NOW },
      { id: 'app-4', job_id: JOB, candidate_id: 'cand-4', recruiter_id: REC, current_stage: 'Rejected', source: 'recruiter_upload', applied_at: NOW, updated_at: NOW },
      { id: 'app-5', job_id: JOB, candidate_id: 'cand-5', recruiter_id: REC, current_stage: 'Hired', source: 'recruiter_upload', applied_at: NOW, updated_at: NOW },
    ]);
    for (const id of ['cand-1', 'cand-2', 'cand-3', 'cand-4', 'cand-5']) {
      (db.rows('candidates') as Array<Record<string, unknown>>).push({
        id, recruiter_id: REC, full_name: `C ${id}`, email: `${id}@example.com`, current_status: 'Applied',
      });
    }
    db.seed('assessment_invites', [
      { id: 'inv-1', assessment_id: 'asmt-ws', candidate_id: 'cand-1', recruiter_id: REC, email: 'c1@example.com', status: 'completed', snapshot_version: 1, send_count: 1, delivery_status: 'sent' },
      { id: 'inv-2', assessment_id: 'asmt-ws', candidate_id: 'cand-2', recruiter_id: REC, email: 'c2@example.com', status: 'opened', snapshot_version: 1, send_count: 1, delivery_status: 'sent' },
    ]);
    db.seed('assessment_attempts', [
      { id: 'att-1', assessment_id: 'asmt-ws', candidate_id: 'cand-1', invite_id: 'inv-1', attempt_number: 1, status: 'evaluated', score: 15, max_score: 15, percentage: 100, passed: true },
      { id: 'att-2', assessment_id: 'asmt-ws', candidate_id: 'cand-2', invite_id: 'inv-2', attempt_number: 1, status: 'in_progress', score: null, max_score: 15, percentage: null, passed: null },
    ]);
    db.seed('assessments', [
      { id: 'asmt-ws', recruiter_id: REC, job_id: JOB, name: 'WS', description: '', instructions: '', duration_minutes: 60, passing_score: 60, skills: [], status: 'published', snapshot_version: 1, settings: {} },
    ]);

    const res = await get(`/api/jobs/${JOB}/workspace`);
    expect(res.status, `workspace: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    const data = res.body.data as Record<string, unknown>;
    const counts = data.counts as Record<string, number>;
    expect(counts.applied).toBe(0);
    expect(counts.screening).toBe(1);
    expect(counts.assessment).toBe(2);
    expect(counts.hired).toBe(1);
    expect(counts.rejected).toBe(1);
    // Assessment sub-states come from real invite/attempt rows.
    expect(counts.completed).toBe(1);
    expect(counts.inProgress).toBe(1);
    expect(counts.passed).toBe(1);
    expect(counts.failedAssessment).toBe(0);
    // Completed + graded, and no recruiter decision helps yet.
    expect(counts.awaitingReview).toBe(1);
    // The pipeline is totalled exactly — no 2000-row truncation blind spot.
    expect(Number(data.pipelineTotal)).toBe(5);
    expect(Number(data.pipelineLoaded)).toBeLessThanOrEqual(5);
    expect(data.pipelineTruncated).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// LEG 8 — dead vector cluster: candidate search degrades to Supabase keyword
// ═══════════════════════════════════════════════════════════════════════════
describe('E2E leg 8 — Qdrant outage resilience', () => {
  it('returns recruiter-scoped keyword results with degraded=true instead of 500', async () => {
    // JD parse is LLM-backed; script a minimal parsed JD.
    scriptedAi.push({
      title: 'Node.js Engineer',
      skills: ['Node.js', 'SQL'],
      experience: { min: 2, max: 5 },
      education: { level: 'Bachelor', field: 'Computer Science' },
    });

    // Two skill-bearing owned candidates + one candidate owned by another
    // recruiter (must never leak through the fallback).
    db.seed('candidates', [
      ...(db.rows('candidates') as Array<Record<string, unknown>>),
      {
        id: 'cand-search-1', recruiter_id: REC, full_name: 'Katherine Johnson', email: 'kj@example.com',
        current_status: 'Applied', total_experience_years: 4,
        parsed_json: { skills: ['Node.js', 'TypeScript', 'SQL'], education: 'Bachelor Computer Science' },
        raw_resume_text: 'Backend engineer building Node services with PostgreSQL.',
      },
      {
        id: 'cand-search-2', recruiter_id: REC, full_name: 'Linus Torvalds', email: 'lt@example.com',
        current_status: 'Applied', total_experience_years: 12,
        parsed_json: { skills: ['C', 'Linux', 'Node.js'], education: 'Master Computer Science' },
        raw_resume_text: 'Systems engineer, Linux kernel.',
      },
      {
        id: 'cand-foreign', recruiter_id: 'some-other-recruiter', full_name: 'Foreign Owner', email: 'f@example.com',
        current_status: 'Applied', total_experience_years: 3,
        parsed_json: { skills: ['Node.js'], education: 'Bachelor' },
        raw_resume_text: 'Should never appear in this recruiter results.',
      },
    ]);

    const res = await post('/api/candidates/search', {
      jdText: 'Looking for a Node.js engineer with SQL experience',
      limit: 20,
      page: 1,
    });

    expect(res.status, `search: ${JSON.stringify(res.body).slice(0, 400)}`).toBe(200);
    const data = res.body.data as {
      results?: Array<{ candidate: { id: string } }>
      total?: number
      degraded?: boolean
      degradedReason?: string
    };
    expect(data.degraded).toBe(true);
    expect(data.degradedReason).toBe('semantic_index_unavailable');

    const ids = (data.results ?? []).map((r) => r.candidate.id);
    // Owned candidates only — the foreign recruiter's row is excluded.
    expect(ids).toContain('cand-search-1');
    expect(ids).toContain('cand-search-2');
    expect(ids).not.toContain('cand-foreign');
    // Every returned id belongs to this recruiter (no cross-tenant leak).
    const ownedIds = new Set(
      (db.rows('candidates') as Array<Record<string, unknown>>)
        .filter((c) => c.recruiter_id === REC)
        .map((c) => String(c.id)),
    );
    for (const id of ids) expect(ownedIds.has(id)).toBe(true);
    expect(data.total).toBe(ids.length);
  });

  it('still applies skill filters in keyword fallback mode', async () => {
    scriptedAi.push({ title: 'Designer', skills: ['Figma'], experience: { min: 1, max: 3 }, education: { level: 'Bachelor' } });
    db.seed('candidates', [
      ...(db.rows('candidates') as Array<Record<string, unknown>>),
      {
        id: 'cand-skill-yes', recruiter_id: REC, full_name: 'Skill Yes', email: 'sy@example.com',
        current_status: 'Applied', total_experience_years: 2,
        parsed_json: { skills: ['Figma', 'Design Systems'], education: 'Bachelor' }, raw_resume_text: 'Product designer.',
      },
      {
        id: 'cand-skill-no', recruiter_id: REC, full_name: 'Skill No', email: 'sn@example.com',
        current_status: 'Applied', total_experience_years: 2,
        parsed_json: { skills: ['Accounting'], education: 'Bachelor' }, raw_resume_text: 'Accountant.',
      },
    ]);

    const res = await post('/api/candidates/search', {
      jdText: 'Figma designer',
      limit: 20,
      filters: { skills: ['Figma'] },
    });
    expect(res.status, `filtered search: ${JSON.stringify(res.body).slice(0, 300)}`).toBe(200);
    const ids = ((res.body.data as { results?: Array<{ candidate: { id: string } }> }).results ?? []).map(
      (r) => r.candidate.id,
    );
    expect(ids).toContain('cand-skill-yes');
    expect(ids).not.toContain('cand-skill-no');
  });
});
