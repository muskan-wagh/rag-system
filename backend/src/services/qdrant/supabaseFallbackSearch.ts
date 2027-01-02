/**
 * Supabase keyword/skill fallback for candidate search.
 *
 * The semantic path lives in Qdrant. When the vector cluster is unavailable
 * (the free cluster was deleted after inactivity in the 2026-12 incident),
 * candidate search must not 500: the source-of-truth `candidates` table still
 * holds every resume, skill and experience record. This performs a
 * recruiter-scoped, filter-aware lookup there and returns the same
 * `{ candidate, score }` shape the Qdrant path produces.
 *
 * The score is a transparent lexical/skill overlap in [0,1], NOT a semantic
 * similarity — callers should mark the response degraded so the UI can say
 * "keyword results (semantic search offline)".
 */
import { getSupabaseClient } from '@/services/supabase/client';
import { logger } from '@/utils/logger';
import type { Candidate, SearchFilters } from '@/types';
import { candidateFromSupabaseRow } from './retrieveCandidates';

export interface FallbackSearchResult {
  candidate: Candidate;
  score: number;
}

interface FallbackInput {
  recruiterId: string;
  filters?: SearchFilters;
  limit?: number;
  offset?: number;
}

/** Tokenize for a small, dependency-free keyword overlap score. */
function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9+.#\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 1),
  );
}

function lexicalScore(candidate: Candidate, filters?: SearchFilters): number {
  const wantedSkills = (filters?.skills ?? []).map((s) => s.toLowerCase());
  const candidateSkills = candidate.skills.map((s) => s.toLowerCase());

  // Skill overlap dominates: this is what recruiters filter on.
  let skillScore = 0.5; // neutral baseline when no skill filter
  if (wantedSkills.length > 0) {
    const hits = wantedSkills.filter((s) =>
      candidateSkills.some((cs) => cs === s || cs.includes(s) || s.includes(cs)),
    ).length;
    skillScore = hits / wantedSkills.length;
  }

  // Light lexical signal from the resume summary/name.
  const haystack = tokens(`${candidate.name} ${candidate.summary} ${candidateSkills.join(' ')}`);
  let lexical = 0;
  if (wantedSkills.length > 0) {
    const wanted = wantedSkills.flatMap((s) => s.split(/[^a-z0-9+#]+/)).filter(Boolean);
    const matched = wanted.filter((w) => haystack.has(w)).length;
    lexical = wanted.length ? matched / wanted.length : 0;
  }

  return Math.max(0, Math.min(1, skillScore * 0.8 + lexical * 0.2));
}

export async function searchCandidatesFromSupabase(
  input: FallbackInput,
): Promise<FallbackSearchResult[]> {
  const { recruiterId, filters, limit = 20, offset = 0 } = input;
  const supabase = getSupabaseClient();

  // Tenant scope is mandatory: the Qdrant collection is global, but the
  // fallback reads the tenant-owned table and must never cross recruiters.
  const query = supabase
    .from('candidates')
    .select(
      'id, full_name, email, phone, total_experience_years, current_title, parsed_json, raw_resume_text',
    )
    .eq('recruiter_id', recruiterId)
    .order('created_at', { ascending: false })
    .limit(1000);

  const { data, error } = await query;
  if (error) {
    logger.error('Supabase fallback candidate search failed', { error: error.message });
    throw new Error(`Candidate search unavailable: ${error.message}`);
  }

  let rows = (data ?? []) as Array<Record<string, unknown>>;

  // Filters (mirror the Qdrant filter semantics in searchCandidates.ts).
  if (filters?.minExperience !== undefined) {
    rows = rows.filter((r) => Number(r.total_experience_years ?? 0) >= Number(filters.minExperience));
  }
  if (filters?.maxExperience !== undefined) {
    rows = rows.filter((r) => Number(r.total_experience_years ?? 0) <= Number(filters.maxExperience));
  }
  if (filters?.skills && filters.skills.length > 0) {
    const wanted = filters.skills.map((s) => s.toLowerCase());
    rows = rows.filter((r) => {
      const parsed = (r.parsed_json ?? {}) as { skills?: string[] };
      const skills = (parsed.skills ?? []).map((s) => s.toLowerCase());
      return wanted.some((w) => skills.some((s) => s === w || s.includes(w) || w.includes(s)));
    });
  }
  if (filters?.educationLevel) {
    const wantedEdu = String(filters.educationLevel).toLowerCase();
    rows = rows.filter((r) => {
      const parsed = (r.parsed_json ?? {}) as { education?: string; education_level?: string };
      const edu = String(parsed.education_level ?? parsed.education ?? '').toLowerCase();
      return edu.includes(wantedEdu);
    });
  }

  const scored = rows
    .map((r) => {
      const candidate = candidateFromSupabaseRow(r);
      return { candidate, score: lexicalScore(candidate, filters) };
    })
    .sort((a, b) => b.score - a.score);

  return scored.slice(offset, offset + limit);
}
