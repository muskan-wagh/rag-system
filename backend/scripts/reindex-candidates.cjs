#!/usr/bin/env node
/**
 * Qdrant candidate re-index / disaster recovery.
 *
 * WHY THIS EXISTS
 * ---------------
 * The original Qdrant free cluster was paused and then DELETED by the
 * provider after inactivity (confirmed 2026-12-31: production /health
 * returned 503 `{ qdrant: false, supabase: true }`). The candidate vectors
 * are DERIVED DATA — every source of truth (resume text, parsed skills,
 * experience, education) still lives in Supabase — so the whole index can be
 * rebuilt with this script.
 *
 * SAFETY CONTRACT
 * ---------------
 *  - Supabase is READ-ONLY here: only SELECTs are issued. No candidate row is
 *    inserted, updated or deleted.
 *  - Qdrant writes are idempotent UPSERTs keyed by candidate id (the same point
 *    ids the resume worker uses). Re-running rebuilds the same points.
 *  - Default mode is DRY-RUN: it only validates env and counts candidates.
 *    Pass --apply to create the collection (if missing) and upsert vectors.
 *
 * USAGE
 * -----
 *   # 1. Preview (safe, no writes anywhere):
 *   node scripts/reindex-candidates.cjs
 *
 *   # 2. Rebuild against the cluster in backend/.env (or process env):
 *   node scripts/reindex-candidates.cjs --apply
 *
 *   # Options:
 *   #   --apply            actually create collection + upsert points
 *   #   --limit=N          only index the first N candidates (smoke test)
 *   #   --batch=N          upsert batch size (default 50)
 *
 * Required env (backend/.env or exported):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, QDRANT_URL, QDRANT_API_KEY
 * Optional:
 *   QDRANT_COLLECTION_NAME (default "candidates"), EMBEDDING_MODEL
 *   (default Xenova/all-MiniLM-L6-v2 — MUST stay 384-d to match the schema)
 */

const fs = require('fs');
const path = require('path');

// ── Load env the same way the e2e harness does (backend/.env then root) ──────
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
const QDRANT_URL = process.env.QDRANT_URL;
const QDRANT_KEY = process.env.QDRANT_API_KEY;
const COLLECTION = process.env.QDRANT_COLLECTION_NAME || 'candidates';
const MODEL = process.env.EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2';
const VECTOR_SIZE = 384;

function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

if (!SUPABASE_URL || !SUPABASE_KEY) fail('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are required.');
if (!QDRANT_URL || !QDRANT_KEY) fail('QDRANT_URL / QDRANT_API_KEY are required (point them at the NEW cluster).');

const { createClient } = require('@supabase/supabase-js');
const { QdrantClient } = require('@qdrant/js-client-rest');

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const qdrant = new QdrantClient({ url: QDRANT_URL, apiKey: QDRANT_KEY });

/** Mirror of worker.ts education parsing so payloads match the live schema. */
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

async function ensureCollection() {
  const { collections } = await qdrant.getCollections();
  const exists = collections.collections.some((c) => c.name === COLLECTION);
  if (!exists) {
    console.log(`→ Creating collection "${COLLECTION}" (${VECTOR_SIZE}d Cosine)`);
    await qdrant.createCollection(COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: 'Cosine' },
    });
  } else {
    console.log(`→ Collection "${COLLECTION}" already exists`);
  }
  for (const [field, schema] of [
    ['id', 'keyword'],
    ['experience', 'integer'],
    ['skills', 'keyword'],
    ['education_level', 'keyword'],
  ]) {
    try {
      await qdrant.createPayloadIndex(COLLECTION, { field_name: field, field_schema: schema, wait: false });
    } catch {
      // index already exists — fine
    }
  }
}

async function fetchCandidates() {
  const rows = [];
  const pageSize = 200;
  let from = 0;
  for (;;) {
    const to = from + pageSize - 1;
    const { data, error } = await supabase
      .from('candidates')
      .select(
        'id, recruiter_id, full_name, email, total_experience_years, parsed_json, raw_resume_text',
      )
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
  console.log(`HireStack Qdrant reindex — mode: ${APPLY ? 'APPLY (writes to Qdrant)' : 'DRY-RUN (no writes)'}`);
  console.log(`  Supabase : ${SUPABASE_URL}`);
  console.log(`  Qdrant   : ${QDRANT_URL}  collection=${COLLECTION}`);
  console.log(`  Model    : ${MODEL} (${VECTOR_SIZE}d)`);

  const candidates = await fetchCandidates();
  console.log(`\n→ ${candidates.length} candidate(s) read from Supabase`);
  if (candidates.length === 0) {
    console.log('Nothing to index. (The live incident left 36 candidate rows; if this is 0, check env/project.)');
    return;
  }

  const withResume = candidates.filter((c) => String(c.raw_resume_text || '').trim().length > 0 || c.parsed_json);
  console.log(`→ ${withResume.length} have parsed/resume content and will be embedded`);

  if (!APPLY) {
    console.log('\nDry run complete. Re-run with --apply to create the collection and upsert vectors.');
    return;
  }

  await ensureCollection();

  // ESM-only package loaded from CJS.
  const transformers = await import('@xenova/transformers');
  transformers.env.allowRemoteModels = true;
  transformers.env.allowLocalModels = false;
  const extractor = await transformers.pipeline('feature-extraction', MODEL, { quantized: true });

  let indexed = 0;
  for (let i = 0; i < withResume.length; i += BATCH) {
    const chunk = withResume.slice(i, i + BATCH);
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
        payload: {
          id: c.id,
          recruiter_id: c.recruiter_id || null,
          name: c.full_name || parsed.full_name || 'Unknown',
          email: c.email || parsed.email || '',
          skills,
          experience: years,
          education_level: level,
          education_field: field,
          summary: String(c.raw_resume_text || '').replace(/\s+/g, ' ').trim().slice(0, 500),
          source: 'reindex-script',
        },
      });
    }
    await qdrant.upsert(COLLECTION, { points, wait: true });
    indexed += points.length;
    process.stdout.write(`\r→ indexed ${indexed}/${withResume.length}`);
  }
  console.log('\n\n✔ Reindex complete. Semantic search is restored (keyword fallback stays as safety net).');
}

main().catch((err) => {
  console.error('\n✖ Reindex failed:', err?.message || err);
  process.exit(1);
});
