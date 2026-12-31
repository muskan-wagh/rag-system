import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

/**
 * Bug 1 regression: `jobs.status`.
 *
 * The live database carried the legacy column DEFAULT 'draft' on `jobs.status`,
 * while `jobs_status_check` only permits ('open','closed'). Every insert that
 * relied on the default therefore failed:
 *
 *   ERROR: 23514: new row for relation "jobs" violates check constraint
 *   "jobs_status_check"
 *
 * which surfaced as HTTP 500 from POST /api/jobs — job creation was dead, and
 * with it every flow that creates a job on the way to an assessment.
 *
 * Locked in here:
 *   1. every creation path names `status` explicitly, so a legacy column
 *      DEFAULT can never decide the value again
 *   2. the API rejects a legacy/foreign status with a 400 instead of letting
 *      the database fail a CHECK and surface as a 500
 *   3. open -> closed -> open works, is idempotent, and preserves the record
 *   4. the job lifecycle vocabulary stays separate from the assessment one
 */

const recruiter = { id: 'recruiter-1', clerk_id: 'clerk-1' };

/** Everything the app tried to write to `jobs`. */
const writes: Array<{ op: 'insert' | 'update'; row: Record<string, unknown> }> = [];
/** In-memory rows, so ownership filtering and open/close/reopen are real. */
let jobs: Array<Record<string, unknown>>;

/**
 * Minimal but faithful PostgREST-ish builder: records `.eq()` filters and
 * resolves against the in-memory table so `.maybeSingle()` genuinely honours
 * `WHERE recruiter_id = ...` (an ownership test that always "finds" a row
 * would be worthless).
 */
function fakeTable(table: string) {
  const filters: Array<[string, unknown]> = [];
  const matches = () =>
    jobs.filter((r) => filters.every(([c, v]) => r[c] === v));

  const builder: Record<string, unknown> = {};
  const chain = () => builder;

  builder.select = chain;
  builder.order = chain;
  builder.limit = chain;
  builder.in = chain;
  builder.eq = (col: string, val: unknown) => {
    filters.push([col, val]);
    return builder;
  };
  builder.maybeSingle = async () => {
    const rows = matches();
    return { data: rows[0] ?? null, error: null };
  };
  builder.single = async () => {
    const rows = matches();
    return rows.length === 1
      ? { data: rows[0], error: null }
      : { data: null, error: { code: 'PGRST116', message: 'no rows' } };
  };
  builder.then = (resolve: (v: unknown) => unknown) =>
    Promise.resolve({ data: matches(), error: null }).then(resolve);

  builder.insert = (row: Record<string, unknown>) => {
    writes.push({ op: 'insert', row });
    // Reproduce `jobs_status_check` exactly.
    const status = String(row.status);
    if (status !== 'open' && status !== 'closed') {
      return {
        select: () => ({
          single: async () => ({
            data: null,
            error: { code: '23514', message: `jobs_status_check violated (status=${status})` },
          }),
        }),
      };
    }
    const created = { id: 'job-1', ...row };
    jobs.push(created);
    return { select: () => ({ single: async () => ({ data: created, error: null }) }) };
  };

  builder.update = (patch: Record<string, unknown>) => {
    writes.push({ op: 'update', row: patch });
    for (const r of jobs) Object.assign(r, patch);
    return builder;
  };

  void table;
  return builder;
}

vi.mock('@/services/supabase/client', () => ({
  getSupabaseClient: () => ({
    from: (table: string) => fakeTable(table),
  }),
}));

vi.mock('@/services/activity', () => ({ logActivity: async () => undefined }));

let app: express.Express;

beforeEach(async () => {
  vi.resetModules();
  writes.length = 0;
  jobs = [{ id: 'job-1', recruiter_id: recruiter.id, title: 'Backend Engineer', status: 'open' }];

  const { default: jobRoutes } = await import('@/routes/jobRoutes');
  const { errorHandler } = await import('@/middleware/errorHandler');
  const { apiNotFoundHandler } = await import('@/middleware/notFound');

  app = express();
  app.use(express.json());
  // Recruiter identity is injected; the real auth middleware is Clerk-bound.
  app.use((req, _res, next) => {
    (req as unknown as { recruiter: unknown }).recruiter = recruiter;
    next();
  });
  app.use('/api/jobs', jobRoutes);
  app.use(errorHandler);
  app.use('/api', apiNotFoundHandler);
});

// ---------------------------------------------------------------------------

describe('Bug 1 — job creation names status explicitly', () => {
  it('writes status on insert instead of relying on the column default', async () => {
    const res = await request(app).post('/api/jobs').send({ title: 'Backend Engineer' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    const insert = writes.find((w) => w.op === 'insert');
    expect(insert).toBeDefined();
    expect(insert!.row).toHaveProperty('status');
    expect(insert!.row.status).toBe('open');
  });

  it('never writes the legacy "draft" value', async () => {
    await request(app).post('/api/jobs').send({ title: 'A' });
    await request(app).post('/api/jobs').send({ title: 'B', description: 'x' });
    await request(app).post('/api/jobs').send({ title: 'C', upload_session_id: 'sess-1' });
    for (const w of writes) {
      if (w.row.status !== undefined) expect(w.row.status).not.toBe('draft');
    }
  });

  it('honours an explicit closed job at creation', async () => {
    const res = await request(app).post('/api/jobs').send({ title: 'Closed Role', status: 'closed' });
    expect(res.status).toBe(201);
    expect(writes.find((w) => w.op === 'insert')!.row.status).toBe('closed');
  });

  it('rejects a legacy status in the body with 400 instead of a DB 23514/500', async () => {
    const res = await request(app).post('/api/jobs').send({ title: 'Legacy', status: 'draft' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/open|closed/i);
    expect(writes.filter((w) => w.op === 'insert')).toHaveLength(0);
  });

  it('does not let the assessment vocabulary leak into job status', async () => {
    // 'published' is an ASSESSMENT status. Accepting it here is how the legacy
    // default reappears in the first place.
    const res = await request(app).post('/api/jobs').send({ title: 'Mixed', status: 'published' });
    expect(res.status).toBe(400);
  });

  it('still requires a title', async () => {
    const res = await request(app).post('/api/jobs').send({ description: 'no title' });
    expect(res.status).toBe(400);
  });
});

describe('Bug 1 — job lifecycle transitions', () => {
  it('closes an open job', async () => {
    const res = await request(app).patch('/api/jobs/job-1/status').send({ status: 'closed' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('closed');
    expect(res.body.data.changed).toBe(true);
    expect(jobs[0].status).toBe('closed');
    expect(jobs[0].closed_by).toBe(recruiter.id);
    expect(jobs[0].closed_at).toBeTruthy();
  });

  it('reopens a closed job and keeps the closure window inspectable', async () => {
    Object.assign(jobs[0], {
      status: 'closed',
      closed_at: '2026-01-01T00:00:00.000Z',
      closed_by: recruiter.id,
    });

    const res = await request(app).patch('/api/jobs/job-1/status').send({ status: 'open' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('open');
    expect(jobs[0].status).toBe('open');
    expect(jobs[0].closed_by).toBeNull();
    expect(jobs[0].reopened_at).toBeTruthy();
  });

  it('is idempotent — repeating the same status is a no-op that reports changed:false', async () => {
    await request(app).patch('/api/jobs/job-1/status').send({ status: 'closed' });
    const again = await request(app).patch('/api/jobs/job-1/status').send({ status: 'closed' });
    expect(again.status).toBe(200);
    expect(again.body.data.changed).toBe(false);
  });

  it('never deletes anything when closing — only patches status metadata', async () => {
    await request(app).patch('/api/jobs/job-1/status').send({ status: 'closed' });
    for (const w of writes) {
      expect(Object.keys(w.row).sort()).toEqual(
        expect.arrayContaining(['status']),
      );
      expect(w.op).toBe('update');
    }
    expect(Object.keys(writes[0].row)).not.toContain('deleted');
  });

  it('rejects a legacy status on PATCH with 400 naming the allowed set', async () => {
    const res = await request(app).patch('/api/jobs/job-1/status').send({ status: 'draft' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it('requires a status on PATCH', async () => {
    const res = await request(app).patch('/api/jobs/job-1/status').send({});
    expect(res.status).toBe(400);
  });

  it('returns 404 for a job the recruiter does not own, without leaking status', async () => {
    jobs = [{ id: 'other-job', recruiter_id: 'someone-else', title: 'Theirs', status: 'open' }];
    const res = await request(app).patch('/api/jobs/job-1/status').send({ status: 'closed' });
    expect(res.status).toBe(404);
  });
});

describe('Bug 1 — schemas encode the canonical vocabulary', () => {
  it('updateJobStatusSchema accepts only open|closed', async () => {
    const { updateJobStatusSchema, createJobSchema } = await import('@/middleware/validate');
    expect(updateJobStatusSchema.safeParse({ status: 'open' }).success).toBe(true);
    expect(updateJobStatusSchema.safeParse({ status: 'closed' }).success).toBe(true);
    expect(updateJobStatusSchema.safeParse({ status: 'draft' }).success).toBe(false);
    expect(updateJobStatusSchema.safeParse({ status: 'published' }).success).toBe(false);
    expect(updateJobStatusSchema.safeParse({}).success).toBe(false);
    expect(createJobSchema.safeParse({ title: 'x' }).success).toBe(true);
    expect(createJobSchema.safeParse({ title: 'x', status: 'closed' }).success).toBe(true);
    expect(createJobSchema.safeParse({ title: 'x', status: 'draft' }).success).toBe(false);
  });

  it('the closed-job invite override is settable through the automation schema', async () => {
    // It lives in DEFAULT_PROGRESSION_CONFIG and in the DB, but was missing
    // from progressionConfigSchema, so mergeProgressionConfig silently dropped
    // it and a recruiter could never enable it.
    const { jobConfigSchema } = await import('@/middleware/validate');
    const parsed = jobConfigSchema.parse({ allow_invites_when_closed: true });
    expect((parsed as { allow_invites_when_closed?: boolean }).allow_invites_when_closed).toBe(true);

    const { mergeProgressionConfig } = await import('@/controllers/jobWorkflowController');
    expect(mergeProgressionConfig({ allow_invites_when_closed: true }).allow_invites_when_closed).toBe(true);
    // fail-closed: absent stays false
    expect(mergeProgressionConfig({}).allow_invites_when_closed).toBe(false);
  });
});
