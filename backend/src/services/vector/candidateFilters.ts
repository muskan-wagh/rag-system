/**
 * Provider-neutral candidate filtering for vector search results.
 *
 * Qdrant applies these as part of its query DSL; Upstash metadata filters use a
 * different syntax and the dataset here is small (tens to low thousands of
 * candidates), so both providers fetch an over-scanned top-K and apply the
 * SAME predicate in code. Keeping one implementation means the two providers
 * and the Supabase keyword fallback cannot drift in filter semantics.
 */
import type { Candidate, SearchFilters } from '@/types';

export function candidateMatchesFilters(candidate: Candidate, filters?: SearchFilters): boolean {
  if (!filters) return true;

  if (filters.minExperience !== undefined && candidate.experience < Number(filters.minExperience)) {
    return false;
  }
  if (filters.maxExperience !== undefined && candidate.experience > Number(filters.maxExperience)) {
    return false;
  }
  if (filters.skills && filters.skills.length > 0) {
    const wanted = filters.skills.map((s) => s.toLowerCase());
    const have = candidate.skills.map((s) => s.toLowerCase());
    const hit = wanted.some((w) => have.some((s) => s === w || s.includes(w) || w.includes(s)));
    if (!hit) return false;
  }
  if (filters.educationLevel) {
    const wantedEdu = String(filters.educationLevel).toLowerCase();
    const edu = String(candidate.education?.level ?? '').toLowerCase();
    if (!edu.includes(wantedEdu)) return false;
  }
  return true;
}
