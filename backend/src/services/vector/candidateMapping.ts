import type { Candidate } from '@/types';

/**
 * Map a `candidates` table row (with parsed_json) to the Candidate shape the
 * ranking/search services consume. Shared by the Qdrant/Upstash retrieve
 * fallbacks and the Supabase keyword search so the paths cannot drift.
 */
export function candidateFromSupabaseRow(r: Record<string, unknown>): Candidate {
  const parsed = (r.parsed_json ?? null) as Record<string, unknown> | null;
  return {
    id: String(r.id),
    name: String(r.full_name || r.current_title || 'Unknown'),
    email: (r.email as string | null) || undefined,
    phone: (r.phone as string | null) || undefined,
    skills: (parsed?.skills as string[]) || [],
    experience: Number(r.total_experience_years) || 0,
    education: {
      level:
        (parsed && ((parsed.education_level as string) || (parsed.education as string))) || '',
      field: (parsed && (parsed.education_field as string)) || '',
    },
    summary: (parsed?.summary as string) || String(r.raw_resume_text || '').slice(0, 500),
  };
}
