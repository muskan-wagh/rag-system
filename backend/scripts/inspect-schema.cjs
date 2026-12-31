/**
 * READ-ONLY live schema discovery.
 * Discovers columns/defaults by selecting a single row per table.
 * Never mutates: only `select` calls are issued.
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env'), quiet: true });
const { createClient } = require('@supabase/supabase-js');
const WebSocketImpl = require('ws');

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
  realtime: { transport: WebSocketImpl },
});

const TABLES = [
  'jobs', 'candidates', 'candidate_skills', 'candidate_status_log',
  'job_applications', 'assessments', 'assessment_questions',
  'assessment_invites', 'assessment_attempts', 'assessment_answers',
  'assessment_snapshots', 'interviews', 'screening_results',
  'job_automation', 'job_stage_config', 'technical_interviews',
];

(async () => {
  for (const t of TABLES) {
    const { data, error } = await sb.from(t).select('*').limit(1);
    if (error) {
      console.log(`\n### ${t}: ERR ${error.code} ${error.message}`);
      continue;
    }
    const row = data?.[0];
    if (!row) {
      console.log(`\n### ${t}: (empty) — columns unknown from data`);
      continue;
    }
    console.log(`\n### ${t}`);
    for (const [k, v] of Object.entries(row)) {
      console.log(`   ${k}: ${v === null ? 'NULL' : JSON.stringify(v)?.slice(0, 80)}`);
    }
  }
  process.exit(0);
})();
