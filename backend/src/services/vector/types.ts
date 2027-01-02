import type { Candidate, SearchFilters } from '@/types';

/** A semantic search hit in the shape ranking/controllers already consume. */
export interface VectorSearchHit {
  candidate: Candidate;
  /** Similarity in 0..1 (both Qdrant Cosine and Upstash Cosine). */
  score: number;
}

/** One candidate vector + the payload/metadata stored alongside it. */
export interface VectorPoint {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

/**
 * The provider-neutral vector store contract.
 *
 * Qdrant and Upstash implement the same five operations; the barrel in
 * ./index selects the active provider from config so controllers, the worker
 * and the health route never import a vendor SDK directly.
 */
export interface VectorStore {
  readonly name: 'qdrant' | 'upstash';
  healthCheck(): Promise<boolean>;
  /** Cached, single-flight liveness check used to skip a dead store fast. */
  isAvailable(): Promise<boolean>;
  searchByEmbedding(
    embedding: number[],
    limit?: number,
    filters?: SearchFilters,
    offset?: number,
  ): Promise<VectorSearchHit[]>;
  retrieveCandidateByIds(ids: string[]): Promise<Candidate[]>;
  retrieveCandidateVector(candidateId: string): Promise<number[] | null>;
  upsertCandidateVectors(points: VectorPoint[]): Promise<void>;
  /** Create/index-check the schema. No-op for providers whose index is dashboard-created. */
  ensureSchema(): Promise<void>;
}

/**
 * Tiny TTL + single-flight availability cache shared by both providers.
 * A deleted/free-tier-paused cluster otherwise makes every request wait for
 * its connection timeout.
 */
export function createAvailabilityGate(probe: () => Promise<boolean>, ttlMs = 30_000) {
  let state: { up: boolean; at: number } | null = null;
  let pending: Promise<boolean> | null = null;

  return async function isAvailable(): Promise<boolean> {
    if (state && Date.now() - state.at < ttlMs) return state.up;
    if (!pending) {
      pending = probe()
        .then((up) => {
          state = { up, at: Date.now() };
          return up;
        })
        .catch(() => {
          state = { up: false, at: Date.now() };
          return false;
        })
        .finally(() => {
          pending = null;
        });
    }
    return pending;
  };
}
