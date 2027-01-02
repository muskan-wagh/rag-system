import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import multer from 'multer';
import fs from 'fs';
import { config } from '@/config';
import { logger } from '@/utils/logger';
import { requestLogger } from '@/middleware/logger';
import { errorHandler } from '@/middleware/errorHandler';
import { ErrorCodes } from '@/middleware/errorCodes';
import { apiNotFoundHandler, notFoundHandler } from '@/middleware/notFound';
import { ensureVectorSchema, vectorHealthCheck, vectorProviderName } from '@/services/vector';
import { ensureResumeBucket } from '@/services/supabase/storage';
import { authMiddleware } from '@/middleware/auth';
import { rateLimiter } from '@/middleware/rateLimit';
import { initWebSocketServer } from '@/services/websocket';
import { getSupabaseClient } from '@/services/supabase/client';
import { ensureRedisConnected, setRedisClientOrigin } from '@/services/redis/manager';
import routes from '@/routes';

// Ensure logs directory exists
if (config.nodeEnv === 'production') {
  fs.mkdirSync('logs', { recursive: true });
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection', { reason: reason instanceof Error ? reason.message : reason });
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception', { error: error.message, stack: error.stack });
  process.exit(1);
});

const app = express();

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || config.allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 204,
  maxAge: 86400,
}));

app.use(express.json({ limit: '1mb' }));
app.use(requestLogger);

// Public routes — must be registered before rateLimiter/auth so that
// Render health checks and browser probes never require a token.
app.get('/', (_req, res) => {
  res.json({ service: 'RAG System API', status: 'running', endpoints: { health: '/health', api: '/api' } });
});

app.get('/health', async (_req, res) => {
  const vectorProvider = vectorProviderName();
  const checks = {
    vector: await vectorHealthCheck(),
    supabase: false,
  };

  try {
    const sb = getSupabaseClient();
    const { data } = await sb.from('upload_sessions').select('id').limit(1);
    checks.supabase = Array.isArray(data);
  } catch {
    checks.supabase = false;
  }

  // Supabase is the system of record — without it the API cannot serve core
  // traffic (jobs, pipeline, assessments, invites). The vector store only
  // powers semantic candidate search; that path degrades to keyword search, so
  // a dead vector cluster must NOT turn the whole service 503 (which also made
  // Render deploy health checks fail after the free Qdrant cluster was deleted
  // for inactivity). The body still reports vector:false / status:'degraded'.
  const coreHealthy = checks.supabase;
  const status = !checks.supabase
    ? 'unhealthy'
    : checks.vector
      ? 'ok'
      : 'degraded';
  res.status(coreHealthy ? 200 : 503).json({
    status,
    vectorProvider,
    checks,
    timestamp: new Date().toISOString(),
  });
});

// Protected API — everything under /api requires Clerk auth (except
// explicitly public paths handled inside authMiddleware).
app.use(rateLimiter);
app.use(authMiddleware);
app.use('/api', routes);

// Error handlers run BEFORE the 404 catch-alls so a failure raised inside
// routing is classified correctly instead of being swallowed as "not found".
app.use((err: Error, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(400).json({ success: false, code: ErrorCodes.VALIDATION_ERROR, error: 'File too large. Maximum size is 5MB.' });
      return;
    }
    res.status(400).json({ success: false, code: ErrorCodes.VALIDATION_ERROR, error: err.message });
    return;
  }
  if (err.message?.includes('Only PDF and DOCX files are allowed')) {
    res.status(400).json({ success: false, code: ErrorCodes.VALIDATION_ERROR, error: err.message });
    return;
  }
  if (err.message === 'Not allowed by CORS') {
    res.status(403).json({ success: false, code: ErrorCodes.VALIDATION_ERROR, error: 'Origin not allowed by CORS' });
    return;
  }
  next(err);
});

app.use(errorHandler);

// JSON 404s — never HTML. See `middleware/notFound` for why this exists: an
// HTML "Cannot GET /api/…" page makes a client throw
// `Unexpected token '<', "<!DOCTYPE "... is not valid JSON` and leaves the UI
// stuck, instead of returning a diagnosable API error.
app.use('/api', apiNotFoundHandler);
app.use(notFoundHandler);

const server = app.listen(config.port, () => {
  logger.info(`Server running on port ${config.port} in ${config.nodeEnv} mode`);
  initWebSocketServer(server);
});

server.timeout = 120000;
server.headersTimeout = 125000;
server.requestTimeout = 120000;

server.on('connection', (socket) => {
  socket.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ECONNRESET') {
      logger.warn('Socket ECONNRESET - proxy likely closed connection', {
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
      });
    } else {
      logger.warn('Socket error', { code: err.code, message: err.message });
    }
  });

  socket.on('close', (hadError: boolean) => {
    if (hadError) {
      logger.warn('Socket closed with error', {
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
      });
    }
  });
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    logger.error(`Port ${config.port} is already in use`);
  } else {
    logger.error('Server error', { error: error.message });
  }
  process.exit(1);
});

async function start(): Promise<void> {
  // Connect Redis at API boot so dashboard/RATE-limit cache actually hits.
  // Best-effort: API must stay up even if Redis is unreachable.
  setRedisClientOrigin('api-server');
  try {
    await ensureRedisConnected();
    logger.info('Redis ready (api-server)');
  } catch (error) {
    logger.warn('Redis unavailable at startup — caching disabled until reconnect', { error });
  }

  try {
    await ensureVectorSchema();
    logger.info('Vector store schema ready');
  } catch (error) {
    logger.error('Failed to initialize vector store schema', { error });
  }

  try {
    await ensureResumeBucket();
    logger.info('Supabase storage ready');
  } catch (error) {
    logger.error('Failed to initialize Supabase storage', { error });
  }
}

start();

export default app;
