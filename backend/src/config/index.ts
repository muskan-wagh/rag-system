import dotenv from "dotenv";

if (process.env.NODE_ENV !== "production") {
  dotenv.config();
}

const REQUIRED_VARS = ["REDIS_URL", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "QWEN_API_KEY", "CLERK_SECRET_KEY"];
for (const v of REQUIRED_VARS) {
  console.log(`[startup] ${v}: ${process.env[v] ? "present" : "MISSING"}`);
}
console.log(
  `[startup] VECTOR_PROVIDER: ${process.env.VECTOR_PROVIDER ?? "(auto)"} → ${
    process.env.VECTOR_PROVIDER ||
    (process.env.UPSTASH_VECTOR_REST_URL && process.env.UPSTASH_VECTOR_REST_TOKEN ? "upstash" : "qdrant")
  }`,
);
console.log(`[startup] NODE_ENV: ${process.env.NODE_ENV ?? "MISSING"}`);
console.log(`[startup] CWD: ${process.cwd()}`);

type Service = "api" | "worker" | "both";

const SERVICE_TIPS: Record<string, { service: Service; hint: string }> = {
  SUPABASE_URL: {
    service: "both",
    hint: "Find at Supabase Dashboard → Project Settings → API → Project URL",
  },
  SUPABASE_SERVICE_ROLE_KEY: {
    service: "both",
    hint: "Find at Supabase Dashboard → Project Settings → API → service_role key",
  },
  QWEN_API_KEY: {
    service: "both",
    hint: "Your OpenRouter API key for LLM calls",
  },
  QDRANT_URL: {
    service: "both",
    hint: "Find at Qdrant Cloud → Clusters → Cluster URL",
  },
  QDRANT_API_KEY: {
    service: "both",
    hint: "Find at Qdrant Cloud → Clusters → API Key",
  },
  REDIS_URL: {
    service: "both",
    hint: "Redis connection string (Upstash or similar). Required for BullMQ queue + rate limiting.",
  },
};

function required(key: string): string {
  const value = process.env[key];
  if (!value) {
    const tip = SERVICE_TIPS[key];
    const lines = [`Missing required environment variable: ${key}`];
    if (tip) {
      lines.push(`  Required by: ${tip.service === "both" ? "API + Worker" : tip.service} service`);
      lines.push(`  Hint: ${tip.hint}`);
    }
    lines.push(`  Set this in your Render dashboard: Dashboard → your-service → Environment → add ${key}`);
    lines.push(`  Or create a .env file for local development (see .env.example)`);
    throw new Error(lines.join("\n"));
  }
  return value;
}

function optional(key: string, defaultValue: string): string {
  return process.env[key] ?? defaultValue;
}

export const config = Object.freeze({
  port: parseInt(optional("PORT", "5000"), 10),
  nodeEnv: optional("NODE_ENV", "development"),
  clientUrl: optional("CLIENT_URL", "http://localhost:3000"),
  clerkSecretKey: required("CLERK_SECRET_KEY"),
  allowedOrigins: (() => {
    const parseList = (raw: string): string[] =>
      raw
        .split(',')
        .map((s) => s.trim().replace(/\/+$/, ''))
        .filter(Boolean);
    const origins = new Set<string>();
    // Env-based configuration takes precedence and is merged with defaults
    // so CLIENT_URL is never silently dropped when CORS_ORIGINS is set.
    for (const o of parseList(optional('CORS_ORIGINS', ''))) origins.add(o);
    const clientUrl = optional('CLIENT_URL', '').trim().replace(/\/+$/, '');
    if (clientUrl) origins.add(clientUrl);
    if (optional('NODE_ENV', 'development') === 'development') {
      origins.add('http://localhost:3000');
      origins.add('http://localhost:3001');
    }
    if (optional('NODE_ENV', 'development') === 'production') {
      origins.add('https://hirestack-vert.vercel.app');
    }
    return [...origins];
  })(),

  supabase: {
    url: required("SUPABASE_URL"),
    serviceRoleKey: required("SUPABASE_SERVICE_ROLE_KEY"),
  },

  openai: {
    apiKey: required("QWEN_API_KEY"),
    model: optional("QWEN_MODEL", "qwen/qwen-2.5-7b-instruct"),
    premiumModel: optional("QWEN_PREMIUM_MODEL", "qwen/qwen3-next-80b-a3b-instruct"),
    baseUrl: "https://openrouter.ai/api/v1",
  },

  embedding: {
    model: optional("EMBEDDING_MODEL", "Xenova/all-MiniLM-L6-v2"),
    vectorSize: 384,
    distance: "Cosine" as const,
    // 'local' (default, Xenova MiniLM 384-d) or 'hosted' (Hugging Face
    // Inference API for sentence-transformers/all-MiniLM-L6-v2 — same
    // model, same 384-d vectors, no Qdrant migration). Hosted failures
    // fall back to local; see services/embedding.ts. Never auto-migrated.
    provider: optional("EMBEDDING_PROVIDER", "local"),
    apiUrl: optional("EMBEDDING_API_URL", "https://router.huggingface.co/hf-inference/models"),
    apiKey: optional("EMBEDDING_API_KEY", ""),
    hostedModel: optional("EMBEDDING_HOSTED_MODEL", "sentence-transformers/all-MiniLM-L6-v2"),
  },

  resend: {
    apiKey: optional("RESEND_API_KEY", ""),
    fromEmail: optional("RESEND_FROM_EMAIL", "onboarding@resend.dev"),
  },

  google: {
    clientId: optional("GOOGLE_CLIENT_ID", ""),
    clientSecret: optional("GOOGLE_CLIENT_SECRET", ""),
    redirectUri: optional("GOOGLE_REDIRECT_URI", ""),
  },

  gmailTokenEncryptionKey: optional("GMAIL_TOKEN_ENCRYPTION_KEY", ""),

  judge0: {
    baseUrl: optional("JUDGE0_BASE_URL", ""),
    apiKey: optional("JUDGE0_API_KEY", ""),
    timeoutMs: parseInt(optional("JUDGE0_TIMEOUT_MS", "10000"), 10),
  },

  // LiveKit powers in-app video/audio for technical interviews only (video
  // layer only — live coding stays on the existing WebSocket system).
  // Optional: when unset, interviews fall back to the external meeting link
  // and the token endpoints report videoEnabled:false instead of failing.
  // Secrets never leave the server (tokens are minted here, never stored).
  livekit: {
    url: optional("LIVEKIT_URL", ""),
    apiKey: optional("LIVEKIT_API_KEY", ""),
    apiSecret: optional("LIVEKIT_API_SECRET", ""),
  },

  redis: {
    url: required("REDIS_URL"),
  },

  // Vector search provider.
  //
  // The app ships two interchangeable stores behind services/vector:
  //   - "qdrant"  : self-hosted/Qdrant Cloud collection (original provider)
  //   - "upstash" : Upstash Vector serverless index (added after the Qdrant
  //                 free cluster was deleted for inactivity)
  //
  // Resolution: explicit VECTOR_PROVIDER wins. Otherwise Upstash is selected
  // automatically when both UPSTASH_VECTOR_REST_URL and TOKEN are present,
  // preserving zero-config deploys that only add the Upstash env vars.
  vector: (() => {
    const upstashUrl = optional("UPSTASH_VECTOR_REST_URL", "");
    const upstashToken = optional("UPSTASH_VECTOR_REST_TOKEN", "");
    const explicit = optional("VECTOR_PROVIDER", "").toLowerCase();
    const provider =
      explicit === "upstash" || explicit === "qdrant"
        ? explicit
        : upstashUrl && upstashToken
          ? "upstash"
          : "qdrant";
    return {
      provider: provider as "qdrant" | "upstash",
      upstash: { url: upstashUrl, token: upstashToken },
    };
  })(),

  // Qdrant credentials are only required when VECTOR_PROVIDER=qdrant. They
  // default to empty so an Upstash-only deployment (and the offline test env,
  // which forces qdrant anyway with dummy values) can boot.
  qdrant: {
    url: optional("QDRANT_URL", ""),
    apiKey: optional("QDRANT_API_KEY", ""),
    collectionName: optional("QDRANT_COLLECTION_NAME", "candidates"),
    vectorSize: 384,
    distance: "Cosine" as const,
  },
});

/** Fail fast on an invalid vector configuration rather than at first query. */
if (config.vector.provider === "upstash" && (!config.vector.upstash.url || !config.vector.upstash.token)) {
  throw new Error("VECTOR_PROVIDER=upstash requires UPSTASH_VECTOR_REST_URL and UPSTASH_VECTOR_REST_TOKEN.");
}
if (config.vector.provider === "qdrant" && (!config.qdrant.url || !config.qdrant.apiKey)) {
  throw new Error("VECTOR_PROVIDER=qdrant requires QDRANT_URL and QDRANT_API_KEY.");
}
