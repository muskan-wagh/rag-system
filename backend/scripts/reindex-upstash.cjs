#!/usr/bin/env node
/**
 * Upstash Vector candidate re-index / disaster recovery.
 *
 * Companion to reindex-candidates.cjs (Qdrant). Use this when
 * VECTOR_PROVIDER=upstash — e.g. after the Qdrant free cluster was deleted for
 * inactivity and the vector store was migrated to an Upstash free index.
 *
 * The vectors are DERIVED DATA: every source of truth (resume text, parsed
 * skills/experience/education) still lives in Supabase, so the index is fully
 * rebuildable here.
 *
 * SAFETY CONTRACT
 *  - Supabase is READ-ONLY (SELECTs only). No candidate row is mutated.
 *  - Upstash writes are idempotent UPSERTs keyed by candidate id.
 *  - Default mode is DRY-RUN. Pass --apply to upsert vectors.
 *
 * USAGE
 *   node scripts/reindex-upstash.cjs                 # preview
 *   node scripts/reindex-upstash.cjs --apply         # build vectors
 *   node scripts/reindex-upstash.cjs --limit=5       # smoke test
 *
 * Required env (backend/.env or exported):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *   UPSTASH_VECTOR_REST_URL, UPSTASH_VECTOR_REST_TOKEN
 * Optional: EMBEDDING_MODEL (default Xenova/all-MiniLM-L6-v2, 384-d)
 */

const fs = require('fs');
const path = require('path');

for (const file of [
  path.resolve(__dirname, '..', '.env'),
  path.resolve(__dirname, '..', '..', '.env'),
]) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let val = m[2];
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = val;
  }
}

const APPLY = process.argv.includes('--apply');
const argNumber = (flag, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (!hit) return fallback;
  const n = Number(hit.split('=')[1]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
const LIMIT = argNumber('--limit', Infinity);
const BATCH = argNumber('--batch', 50);

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const UPSTASH_URL = process.env.UPSTASH_VECTOR_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_VECTOR_REST_TOKEN;
const MODEL = process.env.EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2';
const VECTOR_SIZE = 384;

function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

if (!SUPABASE_URL || !SUPABASE_KEY) fail('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are required.');
if (!UPSTASH_URL || !UPSTASH_TOKEN) {
  fail('UPSTASH_VECTOR_REST_URL / UPSTASH_VECTOR_REST_TOKEN are required.');
}

const { createClient } = require('@supabase/supabase-js');
const { Index } = require('@upstash/vector');

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const index = new Index({ url: UPSTASH_URL, token: UPSTASH_TOKEN });

function parseEducation(education) {
  const eduLower = String(education || '').toLowerCase();
  let level = '';
  if (/ph\.?d|doctorate/i.test(eduLower)) level = 'PhD';
  else if (/master|m\.?s/i.test(eduLower)) level = 'Master';
  else if (/bachelor|b\.?s/i.test(eduLower)) level = 'Bachelor';
  else if (/associate|a\.?s/i.test(eduLower)) level = 'Associate';
  else if (eduLower) level = 'Unknown';

  const fieldMatch = String(education || '').match(
    /\b(?:Computer Science|Engineering|Business|Mathematics|Physics|Chemistry|Biology|Psychology|Economics|Finance|Marketing|Law|Medicine|Education|Arts|Data Science|Information Technology|Electrical Engineering|Mechanical Engineering)\b/i,
  );
  return { level, field: fieldMatch ? fieldMatch[0] : '' };
}

function embeddingText(c) {
  const parsed = c.parsed_json || {};
  const skills = Array.isArray(parsed.skills) ? parsed.skills : [];
  const years = c.total_experience_years || parsed.total_experience_years || 0;
  const education = parsed.education || '';
  const resume = String(c.raw_resume_text || '').replace(/\s+/g, ' ').trim().slice(0, 8000);
  return [
    c.full_name || parsed.full_name || 'Unknown',
    `Skills: ${skills.join(', ')}`,
    `Experience: ${years} years`,
    `Education: ${education}`,
    resume,
  ]
    .filter(Boolean)
    .join('. ');
}

async function fetchCandidates() {
  const rows = [];
  const pageSize = 200;
  let from = 0;
  for (;;) {
    const to = from + pageSize - 1;
    const { data, error } = await supabase
      .from('candidates')
      .select('id, recruiter_id, full_name, email, total_experience_years, parsed_json, raw_resume_text')
      .order('created_at', { ascending: true })
      .range(from, to);
    if (error) fail(`Supabase read failed: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
    if (rows.length >= LIMIT) break;
  }
  return rows.slice(0, LIMIT);
}

async function main() {
  console.log(`HireStack Upstash reindex — mode: ${APPLY ? 'APPLY (writes to Upstash)' : 'DRY-RUN (no writes)'}`);
  console.log(`  Supabase : ${SUPABASE_URL}`);
  console.log(`  Upstash  : ${UPSTASH_URL}`);
  console.log(`  Model    : ${MODEL} (${VECTOR_SIZE}d)`);

  // Verify the index is reachable and matches the embedding dimension.
  try {
    const info = await index.info();
    console.log(
      `  Index    : dimension=${info.dimension} similarity=${info.similarityFunction} vectors=${info.vectorCount}`,
    );
    if (info.dimension !== VECTOR_SIZE) {
      fail(`Upstash index dimension is ${info.dimension}, expected ${VECTOR_SIZE}. Recreate the index with 384 dimensions.`);
    }
  } catch (err) {
    fail(`Could not reach Upstash index: ${err?.message || err}`);
  }

  const candidates = await fetchCandidates();
  const withContent = candidates.filter(
    (c) => String(c.raw_resume_text || '').trim().length > 0 || c.parsed_json,
  );
  console.log(`\n→ ${candidates.length} candidate(s) read; ${withContent.length} have parsed/resume content`);

  if (!APPLY) {
    console.log('\nDry run complete. Re-run with --apply to upsert vectors into Upstash.');
    return;
  }

  const transformers = await import('@xenova/transformers');
  transformers.env.allowRemoteModels = true;
  transformers.env.allowLocalModels = false;
  const extractor = await transformers.pipeline('feature-extraction', MODEL, { quantized: true });

  let indexed = 0;
  for (let i = 0; i < withContent.length; i += BATCH) {
    const chunk = withContent.slice(i, i + BATCH);
    const points = [];
    for (const c of chunk) {
      const parsed = c.parsed_json || {};
      const skills = Array.isArray(parsed.skills) ? parsed.skills : [];
      const years = c.total_experience_years || parsed.total_experience_years || 0;
      const { level, field } = parseEducation(parsed.education);
      const output = await extractor(embeddingText(c), { pooling: 'mean', normalize: true });
      const vector = Array.from(output.data);
      if (vector.length !== VECTOR_SIZE) {
        throw new Error(`Embedding for ${c.id} returned ${vector.length} dims, expected ${VECTOR_SIZE}`);
      }
      points.push({
        id: c.id,
        vector,
        metadata: {
          id: c.id,
          recruiter_id: c.recruiter_id || null,
          name: c.full_name || parsed.full_name || 'Unknown',
          email: c.email || parsed.email || '',
          skills,
          experience: years,
          education_level: level,
          education_field: field,
          summary: String(c.raw_resume_text || '').replace(/\s+/g, ' ').trim().slice(0, 500),
          source: 'reindex-upstash',
        },
      });
    }
    await index.upsert(points);
    indexed += points.length;
    process.stdout.write(`\r→ indexed ${indexed}/${withContent.length}`);
  }

  const after = await index.info();
  console.log(`\n\n✔ Reindex complete — index now reports ${after.vectorCount} vector(s).`);
}

main().catch((err) => {
  console.error('\n✖ Reindex failed:', err?.message || err);
  process.exit(1);
});
