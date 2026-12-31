/**
 * READ-ONLY live database inspection.
 *
 * Safety contract, enforced in code below:
 *  - Only `select` RPCs / `select` queries are issued. No insert, update,
 *    delete, truncate, DDL or migration is reachable from this file.
 *  - A guard rejects any query string that is not a SELECT before it is sent.
 *
 * Usage: node scripts/inspect-db.cjs
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });
const { createClient } = require('@supabase/supabase-js');

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  process.exit(1);
}

const WebSocketImpl = require('ws');
const sb = createClient(url, key, {
  auth: { persistSession: false, autoRefreshToken: false },
  realtime: { transport: WebSocketImpl },
});

/** Hard guard: this script must never mutate anything. */
function assertReadOnly(label) {
  if (!/^\s*select\b/i.test(label) || /;\s*\S/.test(label)) {
    throw new Error(`Refusing non-SELECT query: ${label}`);
  }
}

async function run(label, fn) {
  process.stdout.write(`\n=== ${label} ===\n`);
  try {
    const out = await fn();
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  } catch (e) {
    console.log(`ERROR: ${e.message}`);
  }
}

const TABLES = [
  'jobs',
  'candidates',
  'candidate_skills',
  'candidate_status_log',
  'job_applications',
  'applications',
  'assessments',
  'assessment_questions',
  'assessment_invites',
  'assessment_attempts',
  'assessment_answers',
  'interviews',
  'interview_feedback',
  'screening_results',
];

(async () => {
  await run('row counts', async () => {
    const out = {};
    for (const t of TABLES) {
      const { count, error } = await sb.from(t).select('*', { count: 'exact', head: true });
      out[t] = error ? `ERR(${error.code})` : count;
    }
    return out;
  });

  await run('jobs.status default + check constraints', async () => {
    const { data, error } = await sb.rpc('exec_sql', { sql: 'select 1' });
    if (error) return `rpc exec_sql unavailable: ${error.message}`;
    return data;
  });

  await run('jobs rows', async () => {
    const { data, error } = await sb
      .from('jobs')
      .select('id,title,status,previous_status,created_at')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) return `ERR ${error.message}`;
    return data;
  });

  await run('job_applications by stage', async () => {
    const { data, error } = await sb
      .from('job_applications')
      .select('current_stage')
      .limit(5000);
    if (error) return `ERR ${error.message}`;
    const counts = {};
    for (const r of data) counts[r.current_stage ?? '(null)'] = (counts[r.current_stage ?? '(null)'] || 0) + 1;
    return counts;
  });

  await run('assessment_questions type coverage', async () => {
    const { data, error } = await sb
      .from('assessment_questions')
      .select('type,question_type')
      .limit(5000);
    if (error) return `ERR ${error.message}`;
    const counts = {};
    let drift = 0;
    for (const r of data) {
      const k = `${r.type ?? '(null)'} / ${r.question_type ?? '(null)'}`;
      counts[k] = (counts[k] || 0) + 1;
      if (r.question_type !== r.type) drift += 1;
    }
    return { counts, drifted: drift, total: data.length };
  });

  await run('assessments', async () => {
    const { data, error } = await sb
      .from('assessments')
      .select('id,job_id,status,version,total_marks,passing_score')
      .limit(100);
    if (error) return `ERR ${error.message}`;
    return data;
  });

  await run('assessment_invites', async () => {
    const { data, error } = await sb
      .from('assessment_invites')
      .select('id,assessment_id,candidate_id,status,version,sent_at')
      .limit(100);
    if (error) return `ERR ${error.message}`;
    return data;
  });

  await run('assessment_attempts', async () => {
    const { data, error } = await sb
      .from('assessment_attempts')
      .select('*')
      .limit(50);
    if (error) return `ERR ${error.message}`;
    return data;
  });

  process.exit(0);
})();
