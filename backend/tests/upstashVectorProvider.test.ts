import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Unit tests for the Upstash Vector provider. The official SDK is replaced
 * with an in-memory fake so request shaping and response → Candidate mapping
 * are verified without network access.
 */

const sdk = vi.hoisted(() => {
  const query = vi.fn();
  const upsert = vi.fn();
  const fetch = vi.fn();
  const info = vi.fn();
  // A real (constructable) fake Index; instances share the same spies.
  class FakeIndex {
    query = query;
    upsert = upsert;
    fetch = fetch;
    info = info;
  }
  return { query, upsert, fetch, info, FakeIndex };
});

vi.mock('@upstash/vector', () => ({
  Index: sdk.FakeIndex,
}));

// The retrieve fallback touches Supabase only for ids missing from the index.
// Default: no rows, so the vector path is what gets asserted.
vi.mock('@/services/supabase/client', () => ({
  getSupabaseClient: () => ({
    from: () => ({
      select: () => ({
        in: () => Promise.resolve({ data: [], error: null }),
      }),
    }),
  }),
}));

import { upstashVectorStore } from '@/services/vector/upstashProvider';

const metadata = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  skills: ['Node', 'SQL'],
  experience: 4,
  education_level: 'Master',
  education_field: 'Computer Science',
  summary: 'Backend engineer',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  sdk.upsert.mockResolvedValue('OK');
  sdk.info.mockResolvedValue({ dimension: 384, similarityFunction: 'COSINE', vectorCount: 1 });
});

describe('Upstash provider — search mapping, filters and pagination', () => {
  it('maps query hits to Candidate + 0..1 score and asks for metadata', async () => {
    sdk.query.mockResolvedValue([
      { id: 'c1', score: 0.91, metadata: metadata() },
      { id: 'c2', score: 0.4, metadata: metadata({ id: 'c2', name: 'Bob', skills: ['Go'], experience: 1 }) },
    ]);

    const hits = await upstashVectorStore.searchByEmbedding(new Array(384).fill(0), 10);

    expect(sdk.query).toHaveBeenCalledWith(
      expect.objectContaining({ includeMetadata: true, topK: 60 }),
    );
    expect(hits).toHaveLength(2);
    expect(hits[0].candidate.id).toBe('c1');
    expect(hits[0].candidate.name).toBe('Ada Lovelace');
    expect(hits[0].candidate.skills).toEqual(['Node', 'SQL']);
    expect(hits[0].candidate.education.level).toBe('Master');
    expect(hits[0].score).toBeCloseTo(0.91);
  });

  it('applies skill filters in code after the over-scan', async () => {
    sdk.query.mockResolvedValue([
      { id: 'c1', score: 0.9, metadata: metadata() },
      { id: 'c2', score: 0.8, metadata: metadata({ id: 'c2', skills: ['Go'] }) },
    ]);

    const hits = await upstashVectorStore.searchByEmbedding(
      [0.1],
      10,
      { skills: ['Node'] },
    );
    expect(hits.map((h) => h.candidate.id)).toEqual(['c1']);
  });

  it('applies experience range filters', async () => {
    sdk.query.mockResolvedValue([
      { id: 'c1', score: 0.9, metadata: metadata({ experience: 4 }) },
      { id: 'c2', score: 0.8, metadata: metadata({ id: 'c2', experience: 12 }) },
    ]);

    const junior = await upstashVectorStore.searchByEmbedding([0], 10, { maxExperience: 5 });
    expect(junior.map((h) => h.candidate.id)).toEqual(['c1']);

    const senior = await upstashVectorStore.searchByEmbedding([0], 10, { minExperience: 10 });
    expect(senior.map((h) => h.candidate.id)).toEqual(['c2']);
  });

  it('honours offset + limit slicing after filtering', async () => {
    sdk.query.mockResolvedValue([
      { id: 'c1', score: 0.9, metadata: metadata({ id: 'c1' }) },
      { id: 'c2', score: 0.8, metadata: metadata({ id: 'c2' }) },
      { id: 'c3', score: 0.7, metadata: metadata({ id: 'c3' }) },
    ]);

    const page = await upstashVectorStore.searchByEmbedding([0], 2, undefined, 1);
    expect(page.map((h) => h.candidate.id)).toEqual(['c2', 'c3']);
  });
});

describe('Upstash provider — writes and reads by id', () => {
  it('upserts points in the SDK {id, vector, metadata} shape', async () => {
    await upstashVectorStore.upsertCandidateVectors([
      { id: 'c1', vector: [0.1, 0.2], payload: { name: 'Ada' } },
      { id: 'c2', vector: [0.3, 0.4], payload: { name: 'Bob' } },
    ]);

    expect(sdk.upsert).toHaveBeenCalledTimes(1);
    const points = sdk.upsert.mock.calls[0][0];
    expect(points).toHaveLength(2);
    expect(points[0]).toEqual({ id: 'c1', vector: [0.1, 0.2], metadata: { name: 'Ada' } });
  });

  it('skips an empty upsert without calling the SDK', async () => {
    await upstashVectorStore.upsertCandidateVectors([]);
    expect(sdk.upsert).not.toHaveBeenCalled();
  });

  it('fetches candidates by id and preserves the requested order', async () => {
    sdk.fetch.mockResolvedValue([
      { id: 'c2', metadata: metadata({ id: 'c2', name: 'Second' }) },
      { id: 'c1', metadata: metadata({ id: 'c1', name: 'First' }) },
    ]);

    const candidates = await upstashVectorStore.retrieveCandidateByIds(['c1', 'c2']);
    expect(sdk.fetch).toHaveBeenCalledWith(['c1', 'c2'], { includeMetadata: true });
    expect(candidates.map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(candidates[0].name).toBe('First');
  });

  it('returns a stored vector, or null when absent / on error', async () => {
    sdk.fetch.mockResolvedValue([{ id: 'c1', vector: [1, 2, 3] }]);
    await expect(upstashVectorStore.retrieveCandidateVector('c1')).resolves.toEqual([1, 2, 3]);

    sdk.fetch.mockResolvedValue([{ id: 'c1' }]);
    await expect(upstashVectorStore.retrieveCandidateVector('c1')).resolves.toBeNull();

    sdk.fetch.mockRejectedValue(new Error('network down'));
    await expect(upstashVectorStore.retrieveCandidateVector('c1')).resolves.toBeNull();
  });
});

describe('Upstash provider — health', () => {
  it('is healthy when the index reports the 384-d cosine schema', async () => {
    sdk.info.mockResolvedValue({ dimension: 384, similarityFunction: 'COSINE' });
    await expect(upstashVectorStore.healthCheck()).resolves.toBe(true);
  });

  it('is unhealthy on a dimension mismatch', async () => {
    sdk.info.mockResolvedValue({ dimension: 1536, similarityFunction: 'COSINE' });
    await expect(upstashVectorStore.healthCheck()).resolves.toBe(false);
  });

  it('is unhealthy when info() throws', async () => {
    sdk.info.mockRejectedValue(new Error('401 unauthorized'));
    await expect(upstashVectorStore.healthCheck()).resolves.toBe(false);
  });
});
