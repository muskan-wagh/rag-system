/**
 * Provider-neutral vector store entry point.
 *
 * Controllers, the resume worker and the health route import from here; the
 * active vendor is selected by config.vector.provider (VECTOR_PROVIDER, or
 * auto-detected from UPSTASH_VECTOR_REST_URL/TOKEN).
 *
 * The Qdrant functions are re-exported through wrappers rather than direct
 * `export ... from` so test doubles that vi.mock the qdrant/* modules keep
 * intercepting calls made through this barrel.
 */
import { config } from '@/config';
import { logger } from '@/utils/logger';
import {
  searchByEmbedding as qdrantSearchByEmbedding,
  type SearchResult as QdrantSearchResult,
} from '@/services/qdrant/searchCandidates';
import {
  retrieveCandidateByIds as qdrantRetrieveByIds,
  retrieveCandidateVector as qdrantRetrieveVector,
} from '@/services/qdrant/retrieveCandidates';
import {
  getQdrantClient,
  healthCheck as qdrantHealthCheck,
  isQdrantAvailable,
} from '@/services/qdrant/client';
import { createCollection } from '@/services/qdrant/createCollection';
import { upstashVectorStore } from './upstashProvider';
import type { Candidate, SearchFilters } from '@/types';
import type { VectorPoint, VectorSearchHit } from './types';

const provider = config.vector.provider;

logger.info('Vector store provider selected', { provider });

export function vectorProviderName(): 'qdrant' | 'upstash' {
  return provider;
}

export async function searchByEmbedding(
  embedding: number[],
  limit?: number,
  filters?: SearchFilters,
  offset?: number,
): Promise<VectorSearchHit[]> {
  if (provider === 'upstash') {
    return upstashVectorStore.searchByEmbedding(embedding, limit, filters, offset);
  }
  const results: QdrantSearchResult[] = await qdrantSearchByEmbedding(embedding, limit, filters, offset);
  return results.map((r) => ({ candidate: r.candidate, score: r.score }));
}

export async function retrieveCandidateByIds(ids: string[]): Promise<Candidate[]> {
  if (provider === 'upstash') return upstashVectorStore.retrieveCandidateByIds(ids);
  return qdrantRetrieveByIds(ids);
}

export async function retrieveCandidateVector(candidateId: string): Promise<number[] | null> {
  if (provider === 'upstash') return upstashVectorStore.retrieveCandidateVector(candidateId);
  return qdrantRetrieveVector(candidateId);
}

export async function upsertCandidateVectors(points: VectorPoint[]): Promise<void> {
  if (provider === 'upstash') return upstashVectorStore.upsertCandidateVectors(points);
  if (points.length === 0) return;
  await getQdrantClient().upsert(config.qdrant.collectionName, {
    points: points.map((p) => ({ id: p.id, vector: p.vector, payload: p.payload })),
  });
}

export async function vectorHealthCheck(): Promise<boolean> {
  if (provider === 'upstash') return upstashVectorStore.healthCheck();
  return qdrantHealthCheck();
}

export async function isVectorStoreAvailable(): Promise<boolean> {
  if (provider === 'upstash') return upstashVectorStore.isAvailable();
  return isQdrantAvailable();
}

export async function ensureVectorSchema(): Promise<void> {
  if (provider === 'upstash') return upstashVectorStore.ensureSchema();
  return createCollection();
}

export type { VectorPoint, VectorSearchHit } from './types';
