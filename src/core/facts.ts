/**
 * 结构化事实与主体识别（纯函数，无 I/O）。
 *
 * 职责只有两件：从自由文本里抽出单值槽位事实（版本/IP/端口/主机名），以及判断
 * 两段文字说的是不是同一个主体。冲突检测（conflicts.ts）与写入侧索引
 * （storage/sqlite.ts）共用这一套实现——抽出来是为了让 SQLite 层能在写入时把
 * 事实落表，检测时**不必再遍历全库解析 YAML**（见总纲 §3.1）。
 */

/** Slots where a subject can only hold one value at a time. */
export type FactSlot = "version" | "ip" | "port" | "hostname";

export const FACT_SLOT_LABELS: Record<FactSlot, string> = {
  version: "版本",
  ip: "IP 地址",
  port: "端口",
  hostname: "主机名"
};

export type StructuredFact = {
  slot: FactSlot;
  /** Normalized value used for equality checks. */
  value: string;
  /** Value as it appeared in the text. */
  raw: string;
  /**
   * Who the value belongs to ("macos 15.6.1" vs "dsh 0.2.1"): the nearest
   * identifier before the slot keyword. Two facts are only comparable when
   * their owners are known and equal — otherwise "macOS 15.6.1" and a project
   * "v0.2" would look like a version conflict.
   */
  owner: string | null;
};

/**
 * Slot synonyms are canonicalized before comparison, so "版本" and "升级" count
 * as the same aspect of a subject.
 */
const SLOT_SYNONYMS: Array<[RegExp, string]> = [
  [/版本|升级|升到|更新到|version|upgrade/giu, "ver"],
  [/主机名|hostname/giu, "host"],
  [/端口|\bport\b/giu, "port"],
  [/\bip\b|地址/giu, "ip"]
];

export function normalizeValue(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^v(?=\d)/, "")
    .replace(/[.,;:，。；：)）\]】]+$/, "");
}

function isIpv4(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function looksLikeVersion(token: string, context: string): boolean {
  if (isIpv4(token)) return false;
  if (/^v/i.test(token)) return true;
  if (/-[0-9a-z]/i.test(token)) return true; // 0.2.1-rc.5
  if ((token.match(/\./g) ?? []).length >= 2) return true; // 1.2.3
  return /(?:版本|version|升级|升到|更新到|release)/iu.test(context);
}

const LOOPBACK_IPS = new Set(["127.0.0.1", "0.0.0.0", "255.255.255.255"]);

/**
 * Nearest identifier before an occurrence, used as the fact's owner.
 * Slot keywords are removed first so "DSH 版本是 1.0" resolves to "dsh".
 */
function ownerBefore(text: string, start: number, value: string, windowSize = 40): string | null {
  const windowStart = Math.max(0, start - windowSize);
  let window = text.slice(windowStart, start);
  // If the window starts mid-token, drop the truncated leading fragment.
  if (windowStart > 0) window = window.replace(/^[A-Za-z0-9._-]+/, " ");
  const cleaned = window.replace(
    /版本|升级|升到|更新到|最新|当前|已经|已|version|upgrade|hostname|主机名|port|端口|地址|ip/giu,
    " "
  );
  const words = (cleaned.match(/[A-Za-z][A-Za-z0-9._-]{1,}/g) ?? []).map((w) => w.toLowerCase());
  // The matched value itself is not an owner (repeated statements echo it).
  const target = normalizeValue(value);
  while (words.length > 0 && words[words.length - 1] === target) words.pop();
  const last = words[words.length - 1];
  if (!last) return null;
  return last.length >= 2 ? last : null;
}

/** Extract single-valued facts from free text (name + summary + body). */
export function extractFacts(text: string): StructuredFact[] {
  const facts = new Map<string, StructuredFact>();
  const seen = new Set<string>();
  const add = (slot: FactSlot, raw: string, owner: string | null): void => {
    const value = normalizeValue(raw);
    if (!value) return;
    const key = `${slot}\u0000${owner ?? ""}\u0000${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    facts.set(key, { slot, value, raw: raw.trim(), owner });
  };

  const ipv4Re = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
  for (const match of text.matchAll(ipv4Re)) {
    const token = match[0];
    if (!isIpv4(token)) continue;
    if (LOOPBACK_IPS.has(token) || token.startsWith("127.")) continue;
    add("ip", token, ownerBefore(text, match.index ?? 0, token));
  }

  const versionRe = /(?<![\w.])v?\d+\.\d+(?:\.\d+)?(?:[-+][0-9a-z.]+)?(?![\w.])/gi;
  for (const match of text.matchAll(versionRe)) {
    const token = match[0];
    const start = match.index ?? 0;
    const context = text.slice(Math.max(0, start - 14), start);
    if (!looksLikeVersion(token, context)) continue;
    add("version", token, ownerBefore(text, start, token));
  }

  // "主机名由 A 改为 B" -> the current value is B.
  const hostnameRewriteRe =
    /(?:主机名|hostname)\s*(?:已经|已)?\s*(?:由|从)\s*([A-Za-z0-9][\w.-]*)\s*(?:改|变更|换)(?:为|成)\s*([A-Za-z0-9][\w.-]*)/gi;
  for (const match of text.matchAll(hostnameRewriteRe)) {
    if (match[2]) add("hostname", match[2], ownerBefore(text, match.index ?? 0, match[2]));
  }

  // "主机名是 X" / "主机名已改为 X" / "hostname: X"
  const hostnameRe =
    /(?:主机名|hostname)\s*(?:已经|已)?\s*(?:改为|改成了|变更为了|变更为|变更到|改成|设为|设置为|是|为|叫)?\s*[:：=]?\s*([A-Za-z0-9][\w.-]*)/gi;
  for (const match of text.matchAll(hostnameRe)) {
    const captured = match[1];
    if (captured && /[A-Za-z]/.test(captured) && captured.length >= 2) {
      add("hostname", captured, ownerBefore(text, match.index ?? 0, captured));
    }
  }

  // "端口 3080" / "端口是 3080" / "端口已改为 3080" / "port: 3080"
  const portRe =
    /(?:端口|port)\s*(?:是|为|已经|已|改成|改为|设为|设置为|变更到|变更为了)?\s*[:：=]?\s*(\d{2,5})(?!\d)/gi;
  for (const match of text.matchAll(portRe)) {
    add("port", match[1]!, ownerBefore(text, match.index ?? 0, match[1]!));
  }

  return [...facts.values()];
}

/** Facts grouped by slot; only slots with exactly one value are comparable. */
export function singleValuedFacts(facts: StructuredFact[]): Map<FactSlot, StructuredFact> {
  const grouped = new Map<FactSlot, StructuredFact[]>();
  for (const fact of facts) {
    const bucket = grouped.get(fact.slot) ?? [];
    bucket.push(fact);
    grouped.set(fact.slot, bucket);
  }
  const result = new Map<FactSlot, StructuredFact>();
  for (const [slot, bucket] of grouped) {
    if (bucket.length === 1) result.set(slot, bucket[0]!);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Subject identity
// ---------------------------------------------------------------------------

/**
 * The subject a node talks about: the first ASCII identifier in its name (with
 * fact values stripped), else its primary parent hub, else null.
 *
 * Using an identifier keeps detection precise — "Dell hostname is X" and
 * "Dell hostname changed to Y" both resolve to "dell" — while unrelated nodes
 * that merely share negation characters do not.
 */
export function subjectOf(
  node: { name: string; parent_hubs?: string[] },
  facts: StructuredFact[] = []
): string | null {
  let cleaned = node.name;
  for (const fact of facts) {
    cleaned = cleaned.split(fact.raw).join(" ");
  }
  const latin = cleaned.match(/[A-Za-z][A-Za-z0-9._-]{2,}/);
  if (latin) return latin[0].toLowerCase();
  const hub = node.parent_hubs?.[0];
  if (hub) return hub.toLowerCase();
  return null;
}

/** Canonicalized name tokens: Latin words, Han bigrams, and slot synonyms. */
export function subjectTokens(name: string): Set<string> {
  const tokens = new Set<string>();
  for (const [pattern, canonical] of SLOT_SYNONYMS) {
    if (pattern.test(name)) tokens.add(canonical);
    pattern.lastIndex = 0;
  }
  for (const word of name.match(/[A-Za-z][A-Za-z0-9._-]{2,}/g) ?? []) {
    tokens.add(word.toLowerCase());
  }
  for (const segment of name.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.add(segment.slice(i, i + 2));
    }
  }
  return tokens;
}

export function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

export function sameSubject(
  left: { name: string; parent_hubs?: string[]; facts: StructuredFact[] },
  right: { name: string; parent_hubs?: string[]; facts: StructuredFact[] }
): boolean {
  const leftSubject = subjectOf(left, left.facts);
  const rightSubject = subjectOf(right, right.facts);
  if (leftSubject && rightSubject) {
    return (
      leftSubject === rightSubject ||
      leftSubject.includes(rightSubject) ||
      rightSubject.includes(leftSubject)
    );
  }
  // No stable identifier on at least one side: fall back to wording overlap.
  return jaccard(subjectTokens(left.name), subjectTokens(right.name)) >= 0.45;
}
