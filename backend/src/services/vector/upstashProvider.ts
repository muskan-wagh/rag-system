/**
 * Upstash Vector implementation of the vector-store contract.
 *
 * Added after the Qdrant free cluster was deleted for inactivity. The Upstash
 * index is serverless (no idle cluster to delete) and stores the SAME metadata
 * payload the resume worker wrote to Qdrant, so normalizeCandidatePayload and
 * the ranking pipeline are unchanged.
 *
 * Filtering note: Upstash metadata filters use a different DSL than Qdrant.
 * The dataset is small, so we over-fetch top-K and apply the shared
 * candidateMatchesFilters predicate in code — guaranteeing identical filter
 * semantics across providers and the Supabase keyword fallback.
 */
import { Index } from '@upstash/vector';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { getSupabaseClient } from '@/services/supabase/client';
import { normalizeCandidatePayload } from '@/services/qdrant/normalizePayload';
import { candidateFromSupabaseRow } from './candidateMapping';
import { candidateMatchesFilters } from './candidateFilters';
import { createAvailabilityGate } from './types';
import type { Candidate, SearchFilters } from '@/types';
import type { VectorPoint, VectorSearchHit, VectorStore } from './types';

let index: Index | null = null;

function getIndex(): Index {
  if (!index) {
    index = new Index({
      url: config.vector.upstash.url,
      token: config.vector.upstash.token,
    });
  }
  return index;
}

async function healthCheck(): Promise<boolean> {
  try {
    const info = await getIndex().info();
    // A reachable index must report the 384-d cosine schema the embeddings use.
    if (typeof info.dimension === 'number' && info.dimension !== config.qdrant.vectorSize) {
      logger.error('Upstash index dimension mismatch', {
        expected: config.qdrant.vectorSize,
        actual: info.dimension,
      });
      return false;
    }
    return true;
  } catch (error) {
    logger.error('Upstash health check failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

const isAvailable = createAvailabilityGate(healthCheck);

async function searchByEmbedding(
  embedding: number[],
  limit = 20,
  filters?: SearchFilters,
  offset = 0,
): Promise<VectorSearchHit[]> {
  // Over-scan so post-filtering and offset slicing still return enough rows.
  const topK = Math.min(1000, limit + offset + 50);
  const results = await getIndex().query({
    vector: embedding,
    topK,
    includeMetadata: true,
  });

  let hits: VectorSearchHit[] = (results || []).map((hit) => ({
    candidate: hit.metadata
      ? normalizeCandidatePayload(hit.metadata as Record<string, unknown>)
      : ({ id: String(hit.id) } as Candidate),
    score: typeof hit.score === 'number' ? hit.score : 0,
  }));

  if (filters) hits = hits.filter((h) => candidateMatchesFilters(h.candidate, filters));

  return hits.slice(offset, offset + limit);
}

async function retrieveCandidateByIds(ids: string[]): Promise<Candidate[]> {
  if (ids.length === 0) return [];

  let vectorRows: Array<{ id: string; metadata?: unknown } | null> = [];
  try {
    vectorRows = (await getIndex().fetch(ids, { includeMetadata: true })) as typeof vectorRows;
  } catch (error) {
    logger.warn('Upstash fetch failed — falling back to Supabase', {
      error: error instanceof Error ? error.message : String(error),
    });
    vectorRows = [];
  }

  const fromVector = new Map<string, Candidate>();
  for (const row of vectorRows) {
    if (row && row.metadata) {
      fromVector.set(String(row.id), normalizeCandidatePayload(row.metadata as Record<string, unknown>));
    }
  }

  // Same resilience as the Qdrant provider: any id missing from the vector
  // store is read from Supabase so compare/report flows never lose candidates.
  const missing = ids.filter((id) => !fromVector.has(id));
  if (missing.length > 0) {
    const supabase = getSupabaseClient();
    const { data: records } = await supabase
      .from('candidates')
      .select('id, full_name, email, phone, total_experience_years, current_title, parsed_json, raw_resume_text')
      .in('id', missing);
    for (const r of (records || []) as Array<Record<string, unknown>>) {
      fromVector.set(String(r.id), candidateFromSupabaseRow(r));
    }
  }

  // Preserve the caller's id order.
  return ids.map((id) => fromVector.get(id)).filter((c): c is Candidate => Boolean(c));
}

async function retrieveCandidateVector(candidateId: string): Promise<number[] | null> {
  try {
    const rows = await getIndex().fetch([candidateId], { includeVectors: true });
    const vector = rows?.[0]?.vector;
    if (Array.isArray(vector) && vector.length > 0 && vector.every((n) => typeof n === 'number')) {
      return vector as number[];
    }
    return null;
  } catch (error) {
    logger.warn('Upstash vector fetch failed — caller will re-embed', {
      candidateId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function upsertCandidateVectors(points: VectorPoint[]): Promise<void> {
  if (points.length === 0) return;
  await getIndex().upsert(
    points.map((p) => ({
      id: p.id,
      vector: p.vector,
      metadata: p.payload,
    })),
  );
}

async function ensureSchema(): Promise<void> {
  // The index itself (name, 384 dims, cosine) is created in the Upstash
  // dashboard before deploy. Here we only verify reachability + dimensions.
  const ok = await healthCheck();
  if (!ok) {
    logger.warn('Upstash vector index not reachable during startup — semantic search will degrade.');
  } else {
    logger.info('Upstash vector index ready');
  }
}

export const upstashVectorStore: VectorStore = {
  name: 'upstash',
  healthCheck,
  isAvailable,
  searchByEmbedding,
  retrieveCandidateByIds,
  retrieveCandidateVector,
  upsertCandidateVectors,
  ensureSchema,
};
