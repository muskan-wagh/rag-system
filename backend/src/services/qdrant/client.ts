import { QdrantClient } from '@qdrant/js-client-rest';
import { config } from '@/config';
import { logger } from '@/utils/logger';

let client: QdrantClient | null = null;

export function getQdrantClient(): QdrantClient {
  if (!client) {
    client = new QdrantClient({
      url: config.qdrant.url,
      apiKey: config.qdrant.apiKey,
    });
    logger.info('Qdrant client initialized');
  }
  return client;
}

export async function healthCheck(): Promise<boolean> {
  try {
    const qdrant = getQdrantClient();
    const collections = await qdrant.getCollections();
    return Array.isArray(collections.collections);
  } catch (error) {
    logger.error('Qdrant health check failed', { error });
    return false;
  }
}

/**
 * Cached availability gate.
 *
 * A deleted/paused Qdrant cluster makes every request pay the connection
 * timeout before failing. Search/screening callers use this gate to skip the
 * vector path immediately when the cluster is known down, while still
 * re-probing periodically so a restored cluster (or a newly configured one)
 * is picked up without an API restart.
 */
const AVAILABILITY_TTL_MS = 30_000;
let availability: { up: boolean; checkedAt: number } | null = null;
let availabilityProbe: Promise<boolean> | null = null;

export async function isQdrantAvailable(): Promise<boolean> {
  const now = Date.now();
  if (availability && now - availability.checkedAt < AVAILABILITY_TTL_MS) {
    return availability.up;
  }
  // Single-flight: concurrent requests share one probe.
  if (!availabilityProbe) {
    availabilityProbe = healthCheck()
      .then((up) => {
        availability = { up, checkedAt: Date.now() };
        return up;
      })
      .finally(() => {
        availabilityProbe = null;
      });
  }
  return availabilityProbe;
}

/** Test/ops helper — force the next call to re-probe. */
export function resetQdrantAvailability(): void {
  availability = null;
  availabilityProbe = null;
}
