import { listOkfFiles, normalizeConnection, readOkfNode, writeOkfNode } from "./okf.js";
import { normalizeText, nowIso } from "./ids.js";
import { nodeInScope, scopeSpecOf } from "./scope.js";
import { createProposal, hasDistinctEdge, isSuppressedPair } from "./proposals.js";
import { runTransaction, upsertNode, type NexusDatabase } from "../storage/sqlite.js";
import type { OkfNodeType } from "../types/schema.js";

/**
 * Structured inconsistency detection (PRD §3.3.3).
 *
 * Core rule: the system never decides which statement is TRUE. It only
 * decides what RELATION holds between two statements, and humans remain the
 * final arbiter for the cases that cannot be ordered mechanically:
 *
 *   1. same subject + same single-valued slot + different value
 *        The world (or the record) changed. Ordering is mechanical, so we
 *        write a `supersedes` edge and keep BOTH nodes — history is never
 *        destroyed. If ordering is unsafe (the older record is better
 *        verified), we escalate to a human instead of guessing.
 *   2. near-identical wording apart from a negation marker
 *        A genuine polarity contradiction. A human rules: keep_contradiction
 *        / supersede / dismiss_conflict.
 *   3. anything else -> silence.
 *
 * Only single-valued slots are compared (version / ip / port / hostname): a
 * subject can carry many paths or dates, but exactly one hostname and one
 * current version, so a value mismatch there is a real inconsistency.
 * Slots with more than one value on either side are skipped as ambiguous.
 *
 * This replaces the previous "any negation marker anywhere in the document"
 * heuristic, which produced many hundreds of pending false positives and no true
 * positive that survived review.
 */

const CONFLICT_PROPOSAL_TYPE = "conflict_review";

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

export type ConflictCandidate = {
  node_id: string;
  name: string;
  /** `auto_supersede` is resolved without bothering a human; `review` needs one. */
  kind: "auto_supersede" | "review";
  slot?: FactSlot;
  new_value?: string;
  existing_value?: string;
  reason: string;
};

export type ConflictSubject = {
  id: string;
  name: string;
  summary: string;
  type: OkfNodeType;
  parent_hubs?: string[];
  confidence?: number;
  source_type?: string;
  verified_by?: string;
  created_at?: string;
};

// ---------------------------------------------------------------------------
// Fact extraction
// ---------------------------------------------------------------------------

/** Chinese/English markers that flip a statement's polarity. */
const NEGATION_MARKERS = [
  "不", "没", "无", "非", "否", "禁止", "不能", "不会", "不是", "不再", "没有",
  "not", "never", "no", "without", "cannot", "can't", "doesn't", "isn't"
];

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

function normalizeValue(value: string): string {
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

  const portRe = /(?:端口|port)\s*[:：=]?\s*(\d{2,5})(?!\d)/gi;
  for (const match of text.matchAll(portRe)) {
    add("port", match[1], ownerBefore(text, match.index ?? 0, match[1]!));
  }

  return [...facts.values()];
}

/** Facts grouped by slot; only slots with exactly one value are comparable. */
function singleValuedFacts(facts: StructuredFact[]): Map<FactSlot, StructuredFact> {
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

const CANONICAL_TOKENS = new Set(SLOT_SYNONYMS.map(([, canonical]) => canonical));

/**
 * The subject a node talks about: the first ASCII identifier in its name (with
 * fact values stripped), else its primary parent hub, else null.
 *
 * Using an identifier keeps detection precise — "Dell hostname is X" and
 * "Dell hostname changed to Y" both resolve to "dell" — while unrelated nodes
 * that merely share negation characters do not.
 */
export function subjectOf(node: { name: string; parent_hubs?: string[] }, facts: StructuredFact[] = []): string | null {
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
      const bigram = segment.slice(i, i + 2);
      tokens.add(bigram);
    }
  }
  return tokens;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token)) shared += 1;
  }
  return shared / (left.size + right.size - shared);
}

function sameSubject(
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

// ---------------------------------------------------------------------------
// Provenance ordering
// ---------------------------------------------------------------------------

export function provenanceWeight(node: {
  confidence?: number;
  source_type?: string;
  verified_by?: string;
}): number {
  let weight = node.confidence ?? 0.5;
  if (node.verified_by === "user" || node.verified_by === "human_confirmed" || node.verified_by === "raw") {
    weight += 0.2;
  }
  if (node.source_type === "raw") weight += 0.1;
  if (node.source_type === "inference") weight -= 0.1;
  return Math.round(weight * 100) / 100;
}

function parseTime(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

// ---------------------------------------------------------------------------
// Negation fallback: only when the statements are otherwise near-identical
// ---------------------------------------------------------------------------

function stripNegation(text: string): string {
  let out = text;
  for (const marker of NEGATION_MARKERS) {
    if (/^[a-z']+$/i.test(marker)) {
      out = out.replace(new RegExp(`\\b${marker}\\b`, "gi"), " ");
    } else {
      out = out.split(marker).join("");
    }
  }
  return out;
}

function hasNegation(text: string): boolean {
  return NEGATION_MARKERS.some((marker) =>
    /^[a-z']+$/i.test(marker)
      ? new RegExp(`\\b${marker}\\b`, "i").test(text)
      : text.includes(marker)
  );
}

function bigramSet(text: string): Set<string> {
  const compact = text.replace(/\s+/g, "").replace(/[#*`>]/g, "");
  const grams = new Set<string>();
  for (let i = 0; i < compact.length - 1; i += 1) {
    grams.add(compact.slice(i, i + 2));
  }
  return grams;
}

/**
 * Containment (not Dice) on distinct bigrams: the shorter statement must be
 * almost entirely present in the longer one. Duplicated headings or repeated
 * summaries therefore do not dilute the score.
 */
function bigramContainment(left: string, right: string): number {
  const a = bigramSet(left);
  const b = bigramSet(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const gram of a) {
    if (b.has(gram)) shared += 1;
  }
  return shared / Math.min(a.size, b.size);
}

/**
 * True when two texts say the same thing except that one carries a negation
 * marker — the only case where negation is real evidence of contradiction.
 */
export function isNearIdenticalNegation(left: string, right: string, threshold = 0.8): boolean {
  if (hasNegation(left) === hasNegation(right)) return false;
  return bigramContainment(stripNegation(left), stripNegation(right)) >= threshold;
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

const KNOWLEDGE_TYPES: ReadonlySet<string> = new Set(["claim", "decision", "concept"]);

export function detectConflictCandidates(
  db: NexusDatabase,
  candidate: ConflictSubject
): ConflictCandidate[] {
  // Files, hubs, assets and projects are organizational nodes, not assertions.
  if (!KNOWLEDGE_TYPES.has(candidate.type)) return [];

  const scope = scopeSpecOf(candidate.id);
  const candidateBody = normalizeText(`${candidate.name} ${candidate.summary}`);
  const candidateFacts = extractFacts(`${candidate.name} ${candidate.summary}`);
  const candidateSingle = singleValuedFacts(candidateFacts);
  const candidateNode = { name: candidate.name, parent_hubs: candidate.parent_hubs, facts: candidateFacts };

  const candidateTime = parseTime(candidate.created_at ?? nowIso()) ?? Date.now();
  const candidateProv = provenanceWeight(candidate);
  const candidateNeg = hasNegation(candidateBody);

  const results: ConflictCandidate[] = [];

  for (const file of listOkfFiles()) {
    let node: ReturnType<typeof readOkfNode>;
    try {
      node = readOkfNode(file);
    } catch {
      continue;
    }
    const existing = node.metadata;
    if (existing.id === candidate.id) continue;
    if (candidate.parent_hubs?.includes(existing.id)) continue;
    if (!nodeInScope(scope, existing.id)) continue;
    if (!KNOWLEDGE_TYPES.has(existing.type)) continue;

    const existingName = normalizeText(existing.name);
    const existingBody = normalizeText(
      `${existing.name} ${existing.aliases.join(" ")} ${node.content.slice(0, 2000)}`
    );
    const existingFacts = extractFacts(
      `${existing.name} ${existing.aliases.join(" ")} ${node.content.slice(0, 2000)}`
    );
    const existingNode = { name: existing.name, parent_hubs: existing.parent_hubs, facts: existingFacts };

    if (!sameSubject(candidateNode, existingNode)) continue;

    // A human already ruled on this pair ("these are not the same thing"). The
    // judgement lives in the graph as a distinct_from edge; the SQLite table is
    // only a cache of it, so check both and honour the ruling.
    if (hasDistinctEdge(db, candidate.id, existing.id) || isSuppressedPair(db, candidate.id, existing.id)) {
      continue;
    }

    // --- Rule 1: single-valued slot mismatch ---------------------------------
    // Facts are only comparable when they belong to the same owner: "macOS
    // 15.6.1" and a project "v0.2" are different aspects, not a conflict.
    const existingSingle = singleValuedFacts(existingFacts);
    const differing: Array<[FactSlot, StructuredFact, StructuredFact]> = [];
    for (const [slot, newFact] of candidateSingle) {
      const oldFact = existingSingle.get(slot);
      if (!oldFact) continue;
      if (oldFact.value === newFact.value) continue;
      if (newFact.owner && oldFact.owner && newFact.owner !== oldFact.owner) continue;
      if (!newFact.owner !== !oldFact.owner) continue; // exactly one side has an owner
      differing.push([slot, newFact, oldFact]);
    }

    if (differing.length > 0) {
      // Prefer the slot that also appears in the node names (stronger evidence).
      const [slot, newFact, oldFact] =
        differing.find(([s]) => subjectTokens(candidate.name).has(s) && subjectTokens(existing.name).has(s)) ??
        differing[0]!;
      const ownerConfirmed = Boolean(newFact.owner && oldFact.owner && newFact.owner === oldFact.owner);

      const existingTime =
        parseTime(existing.updated_at) ?? parseTime(existing.created_at) ?? 0;
      const existingProv = provenanceWeight(existing);
      const newer = candidateTime > existingTime + 1000;
      const authoritativeEnough = candidateProv >= existingProv;
      const label = FACT_SLOT_LABELS[slot];

      // Auto-supersede only when the value's owner is explicitly confirmed on
      // both sides; an unowned guess is escalated instead of mutating data.
      if (newer && authoritativeEnough && ownerConfirmed) {
        results.push({
          node_id: existing.id,
          name: existing.name,
          kind: "auto_supersede",
          slot,
          new_value: newFact.raw,
          existing_value: oldFact.raw,
          reason:
            `Newer record changes ${newFact.owner}'s ${label} from "${oldFact.raw}" to "${newFact.raw}"; ` +
            `ordering is mechanical (timestamp + provenance), so it supersedes the older node.`
        });
        continue;
      }

      const why = !newer
        ? "the existing record is not older (same or later timestamp)"
        : !authoritativeEnough
          ? `the existing record is better verified (provenance ${existingProv} >= ${candidateProv})`
          : "the value's owner could not be confirmed";
      results.push({
        node_id: existing.id,
        name: existing.name,
        kind: "review",
        slot,
        new_value: newFact.raw,
        existing_value: oldFact.raw,
        reason:
          `Conflicting ${label}: "${oldFact.raw}" vs "${newFact.raw}", but ${why}; ` +
          `a human must decide (keep both / supersede / dismiss).`
      });
      continue;
    }

    // --- Rule 2: same statement, opposite polarity ---------------------------
    if (candidateNeg !== hasNegation(existingBody)) {
      const left = `${candidate.name} ${candidate.summary}`;
      const right = `${existing.name} ${node.content.slice(0, 1000)}`;
      if (isNearIdenticalNegation(left, right)) {
        results.push({
          node_id: existing.id,
          name: existing.name,
          kind: "review",
          reason:
            `Near-identical statements with opposite polarity to "${existing.name}"; ` +
            `negation is only treated as evidence when the wording otherwise matches.`
        });
      }
    }
  }

  // Strongest evidence first: concrete slot mismatches before polarity wording.
  return results.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "auto_supersede" ? -1 : 1));
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

function addSupersedeEdge(db: NexusDatabase, sourceId: string, targetId: string, detail: string): boolean {
  let node: ReturnType<typeof readOkfNode>;
  try {
    node = readOkfNode(sourceId);
  } catch {
    return false;
  }
  const already = node.metadata.connections.some(
    (connection) => connection.target === targetId && connection.relation === "supersedes"
  );
  if (already) return false;
  node.metadata.connections.push(
    normalizeConnection({
      target: targetId,
      relation: "supersedes",
      confidence: 1,
      weight: 1,
      evidence: [{ source: "auto_supersede", locator: detail }]
    })
  );
  node.metadata.updated_at = nowIso();
  writeOkfNode(node);
  runTransaction(db, () => upsertNode(db, node));
  return true;
}

/**
 * Apply detection results for a freshly written node.
 *
 * - `auto_supersede` outcomes write a `supersedes` edge (old node preserved).
 * - `review` outcomes raise a de-duplicated `conflict_review` proposal, at most
 *   one per existing node, so a single write can never flood the queue.
 */
export function raiseConflictProposals(
  db: NexusDatabase,
  candidate: ConflictSubject
): { proposals: number; superseded: number } {
  const matches = detectConflictCandidates(db, candidate);
  if (matches.length === 0) return { proposals: 0, superseded: 0 };

  const pending = db
    .prepare(`SELECT payload_json FROM proposals WHERE type = ? AND status = 'pending'`)
    .all(CONFLICT_PROPOSAL_TYPE) as Array<{ payload_json: string }>;
  const pendingKeys = new Set<string>();
  for (const row of pending) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload.source_id && payload.target_id) {
      pendingKeys.add(`${String(payload.source_id)}\u0000${String(payload.target_id)}`);
    }
  }

  let proposals = 0;
  let superseded = 0;
  for (const match of matches) {
    const key = `${candidate.id}\u0000${match.node_id}`;
    if (pendingKeys.has(key)) continue;

    if (match.kind === "auto_supersede") {
      if (addSupersedeEdge(db, candidate.id, match.node_id, `${match.slot}: ${match.existing_value} -> ${match.new_value}`)) {
        superseded += 1;
      }
      continue;
    }

    pendingKeys.add(key);
    createProposal(
      CONFLICT_PROPOSAL_TYPE,
      {
        source_id: candidate.id,
        target_id: match.node_id,
        source_name: candidate.name,
        target_name: match.name,
        reason: match.reason,
        slot: match.slot,
        new_value: match.new_value,
        existing_value: match.existing_value,
        source_confidence: candidate.confidence,
        source_verified_by: candidate.verified_by
      },
      db
    );
    proposals += 1;
  }

  return { proposals, superseded };
}
