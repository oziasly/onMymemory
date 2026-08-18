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

/**
 * CJK character bigrams of a text. FTS5's unicode61 tokenizer treats a run of
 * Han characters as ONE token, so prefix matching against it fails for queries
 * that are not a prefix of the whole run ("黄灯策略" can't prefix-match the
 * token "黄灯运行策略"). Indexing the 2-grams and querying them restores
 * recall. Non-CJK text yields no bigrams.
 */
export function cjkBigrams(text: string): string[] {
  const segments = text.match(/[\p{Script=Han}]+/gu) ?? [];
  const bigrams = new Set<string>();
  for (const segment of segments) {
    if (segment.length < 2) continue;
    for (let i = 0; i < segment.length - 1; i += 1) {
      bigrams.add(segment.slice(i, i + 2));
    }
  }
  return [...bigrams];
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}
