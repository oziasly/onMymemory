import crypto from "node:crypto";

export function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeText(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[\s_-]+/g, " ")
    .replace(/[^\p{L}\p{N} ]/gu, "");
}

export function shortHash(value: string, length = 10): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function safeSlug(value: string): string {
  const normalized = value
    .trim()
    .normalize("NFKC")
    .replace(/[\s/\\]+/g, "_")
    .replace(/[^\p{L}\p{N}_-]/gu, "")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || shortHash(value);
}

export function safeNodeIdFromName(name: string, prefix: string): string {
  return `${prefix}/${safeSlug(name).toLowerCase()}_${shortHash(name, 8)}`;
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}
