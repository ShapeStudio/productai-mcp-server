import { config } from "./config.js";
import { query } from "./db.js";
import { log, captureError } from "./observability.js";

// Image models — POST /api/generate
export const MODELS = [
  "gpt-2.6",
  "gpt-2.6-precise",
  "gpt-2.5",
  "gpt-2.5-precise",
  "gpt-2",
  "gpt-1.5",
  "gpt-low",
  "gpt-medium",
  "gpt-high",
  "kontext-pro",
  "kontext-max",
  "nanobananapro",
  "nanobanana",
  "nanobanana2",
  "nanobanana2.1",
  "seedream",
  "seedream-5-lite",
  "seedream-5-pro",
] as const;

export type Model = (typeof MODELS)[number];

// Output sizes for stills. Only these models take one (the API ignores it, or
// the upstream rejects it, for the rest); 4K costs twice the credits.
export const IMAGE_RESOLUTIONS = ["1K", "2K", "4K"] as const;
export type ImageResolution = (typeof IMAGE_RESOLUTIONS)[number];
export const RESOLUTION_MODELS: readonly Model[] = ["nanobananapro", "nanobanana2", "nanobanana2.1"];

/** Why this model cannot take this resolution, or null when it can. */
export function resolutionProblem(model: Model, resolution: ImageResolution | undefined): string | null {
  if (!resolution || RESOLUTION_MODELS.includes(model)) return null;
  return `\`resolution\` only works with ${RESOLUTION_MODELS.join(", ")}, not ${model}. Nothing was generated.`;
}

// Video generation — POST /api/generate-video
// - seedance     (Seedance 2.0): text-to-video or reference-to-video, billed by resolution × duration
// - gemini-omni  (Gemini Omni Flash): reference-to-video only, billed by duration
export const VIDEO_MODELS = ["seedance", "gemini-omni"] as const;
export type VideoModel = (typeof VIDEO_MODELS)[number];
export const VIDEO_MODEL = "seedance" as const; // default
export const VIDEO_RESOLUTIONS = ["480p", "720p", "1080p", "4k"] as const;
export const VIDEO_ASPECT_RATIOS = ["auto", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

// Gemini Omni Flash constraints (reference-to-video only).
export const GEMINI_OMNI_ASPECT_RATIOS = ["16:9", "9:16"] as const;
export const GEMINI_OMNI_MIN_DURATION = 3;
export const GEMINI_OMNI_MAX_DURATION = 10;
export const GEMINI_OMNI_DEFAULT_DURATION = 8;

const API_KEY_NAME = (userId: string) => `Claude MCP (#${userId})`;
const API_KEY_LEN = 32;
const KEY_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const apiKeyCache = new Map<string, { key: string; expiresAt: number }>();
const CACHE_TTL_MS = 60_000;

function randomKey(): string {
  let s = "";
  const bytes = crypto.getRandomValues(new Uint8Array(API_KEY_LEN));
  for (let i = 0; i < API_KEY_LEN; i++) {
    s += KEY_ALPHABET[bytes[i]! % KEY_ALPHABET.length];
  }
  return s;
}

/**
 * Return an active relum API key for the given relum users.id, minting one
 * automatically if the user doesn't have one yet. This is what lets users
 * "just connect" from Claude without ever opening the ProductAI dashboard.
 */
export async function ensureApiKey(userId: string): Promise<string> {
  const cached = apiKeyCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.key;

  const existing = await query<{ key: string }>(
    `select "key" from "ApiKeys"
     where "userId" = $1 and status = 'ACTIVE'
     order by "createdAt" desc nulls last, "id" desc
     limit 1`,
    [Number(userId)]
  );
  if (existing.rows[0]?.key) {
    apiKeyCache.set(userId, { key: existing.rows[0].key, expiresAt: Date.now() + CACHE_TTL_MS });
    return existing.rows[0].key;
  }

  let lastError: unknown;
  // Mint a new key matching the relum-api format. Retry on the rare
  // collision against the global UNIQUE constraint.
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = randomKey();
    const last4 = key.slice(-4);
    const name = API_KEY_NAME(userId);
    try {
      await query(
        `insert into "ApiKeys" ("userId", name, "key", last4, status, "createdAt", "updatedAt")
         values ($1, $2, $3, $4, 'ACTIVE', now(), now())`,
        [Number(userId), name, key, last4]
      );
      const verify = await query<{ key: string }>(
        `select "key" from "ApiKeys"
         where "userId" = $1 and status = 'ACTIVE'
         order by "createdAt" desc nulls last, "id" desc
         limit 1`,
        [Number(userId)]
      );
      if (verify.rows[0]?.key) {
        apiKeyCache.set(userId, { key: verify.rows[0].key, expiresAt: Date.now() + CACHE_TTL_MS });
        return verify.rows[0].key;
      }
    } catch (err) {
      // "ApiKeys"."key" is UNIQUE, so a random-key collision lands here; retry
      // with a fresh key. Anything else is a real failure: log it.
      lastError = err;
      log.warn({ err, userId }, "api key insert failed");
      continue;
    }
  }
  captureError(lastError ?? new Error("api key provisioning failed"), { userId });
  throw new Error("Could not provision a ProductAI API key for this account. Please try again or contact support.");
}

export async function productaiRequest(
  userId: string,
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<unknown> {
  const apiKey = await ensureApiKey(userId);
  const url = `${config.productaiApiBase}${path}`;
  const headers: Record<string, string> = { "x-api-key": apiKey };
  let payload: string | undefined;
  if (body) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(url, { method, headers, body: payload });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`ProductAI API error (${response.status}): ${text}`);
  }
  return response.json();
}

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const UPLOAD_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
};

/**
 * Upload raw image bytes to /api/upload-asset (multipart/form-data) and return
 * the hosted-URL response. Content-Type is intentionally left unset so fetch
 * adds the multipart boundary itself.
 */
export async function productaiUpload(
  userId: string,
  bytes: Uint8Array,
  mimeType: string,
  filename: string
): Promise<unknown> {
  const apiKey = await ensureApiKey(userId);
  const url = `${config.productaiApiBase}/api/upload-asset`;
  const form = new FormData();
  form.append("file", new Blob([bytes as unknown as BlobPart], { type: mimeType }), filename);
  const response = await fetch(url, {
    method: "POST",
    headers: { "x-api-key": apiKey },
    body: form,
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`ProductAI API error (${response.status}): ${text}`);
  }
  return response.json();
}
