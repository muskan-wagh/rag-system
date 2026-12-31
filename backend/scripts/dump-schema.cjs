/**
 * READ-ONLY schema dump via the PostgREST OpenAPI description.
 * GET only. Never mutates.
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env'), quiet: true });

const base = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
const only = process.argv[2];

(async () => {
  const res = await fetch(`${base}/rest/v1/`, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: 'application/openapi+json' },
  });
  const spec = await res.json();
  const defs = spec.definitions || spec.components?.schemas || {};
  const names = Object.keys(defs).filter((n) => !only || n.includes(only));
  for (const n of names.sort()) {
    const d = defs[n];
    const props = d.properties || {};
    console.log(`\n### ${n}`);
    for (const [c, p] of Object.entries(props)) {
      const req = (d.required || []).includes(c) ? ' NOT NULL' : '';
      console.log(`  ${c}: ${(p.type || p.$ref || JSON.stringify(p)).toString().replace(/.*\//, '')}${req}`);
    }
  }
  process.exit(0);
})();
