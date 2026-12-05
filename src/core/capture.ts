/**
 * 自动捕获（F2）：把对话里的"值得记住的句子"变成记忆候选。
 *
 * 设计取向与竞品的差异（见 docs/学习与优化总纲.md §2.2）：
 * - **零 LLM**：只靠规则表。代价是覆盖窄，收益是零 token、可解释、可测试；
 * - **高精度优先**：默认只认两类信号——显式记忆指令、可验证的槽位事实；
 *   宁可漏掉十条普通叙述，也不要把闲聊灌进库；
 * - **四态回报**：每条候选都要说清 `accept / merge / defer / drop`，
 *   调用方（插件收据）能据此告诉用户"这条去了哪、为什么没进"；
 * - **防回声**：本工具自己的输出、工具调用痕迹、代码块一律不入库，
 *   否则"记忆里讨论记忆"会自我强化。
 */

import { normalizeText } from "./ids.js";
import { remember, type RememberInput } from "./evolution.js";
import { assessSalience, type SalienceVerdict } from "./salience.js";
import type { NexusDatabase } from "../storage/sqlite.js";
import type { OkfNodeType } from "../types/schema.js";

export type CaptureMode = "off" | "light" | "eager";

export type CaptureCandidate = {
  statement: string;
  type: OkfNodeType;
  /** 命中哪一条规则，用于审计与调参。 */
  rule: "explicit" | "slot";
  /** 规则命中时的触发词，便于解释"为什么记这条"。 */
  trigger: string;
};

export type CaptureDisposition = "accept" | "merge" | "defer" | "drop";

export type CaptureOutcome = {
  statement: string;
  disposition: CaptureDisposition;
  rule?: CaptureCandidate["rule"];
  /** 写入或复用的节点 id（drop 时为空）。 */
  id?: string;
  /** 自动写入了 supersedes 边（说明它取代了旧事实）。 */
  superseded?: boolean;
  /** 产生了待裁决冲突提案（说明一条人话需要人类裁决）。 */
  conflict?: boolean;
  /** drop 的原因。 */
  reason?: string;
  /**
   * 建议性显著性（Step 0）：只用于收据/统计，不改变写入与丢弃行为。
   * `ephemeral` = 当前状态、环境可重读；`pointer` = 指向来源；`durable` = 值得建节点。
   */
  salience?: SalienceVerdict;
  salience_reason?: string;
};

export type CaptureResult = {
  mode: CaptureMode;
  accepted: number;
  merged: number;
  deferred: number;
  dropped: number;
  /** 抽到但因 per-call 上限未处理的条数（captureText 专属；回填应为 0）。 */
  skipped_by_limit: number;
  /** 建议性显著性分布；不影响任何写入决策。 */
  salience_counts: Record<SalienceVerdict, number>;
  outcomes: CaptureOutcome[];
};

/** 显式记忆指令：用户/模型在明确表达"这条要长期记住"。 */
const EXPLICIT_TRIGGERS = [
  "记住",
  "记一下",
  "记下",
  "以后",
  "从今以后",
  "今后",
  "往后",
  "以后都",
  "约定",
  "规定",
  "规范",
  "默认",
  "一律",
  "统一用",
  "必须",
  "禁止",
  "不要再",
  "别再用"
];

/**
 * 槽位事实：这类句子是客观可核对的（版本/IP/端口/主机名），
 * 且与冲突检测共用同一套槽位，捕获后能立刻参与取代判定。
 */
const SLOT_PATTERN =
  /(端口|port|版本|version|主机名|hostname|\bip\b|地址)\s*(?:是|为|=|:|：|已经|已|改成|改为|设为|设置为|升级到|更新到|变更为|叫)\s*[^\s，。；]{1,40}/iu;

/** 疑问/请求：不是陈述，不记。 */
const QUESTION_MARKERS = /[?？]|(吗|呢|如何|怎么|为什么|多少|是不是|能不能|可不可以|要不要)/u;

/** 工具箱痕迹：记忆工具自己的输出、MCP 调用、脱敏占位符。 */
const ECHO_MARKERS = /(nexus_[a-z_]+|mcp__[a-z_]+|tool_result|tool call|\[REDACTED:)/iu;

/** 代码/命令：除非用户明确说"记住这个命令"，否则不入库（v1 一律不入库）。 */
const CODE_MARKERS = /(```|^\s*\$|\bnpm (run|install)\b|\bgit [a-z]|\bnode -e\b)/u;

const MIN_STATEMENT = 8;
const MAX_STATEMENT = 200;

/** 把一段消息切成句子（中英文标点 + 换行）。 */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！!；;？?\n])/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** 句子里是否含有触发词；返回命中的那个（用于审计）。 */
function matchTrigger(sentence: string): string | null {
  for (const trigger of EXPLICIT_TRIGGERS) {
    if (!sentence.includes(trigger)) continue;

    // 这三个词在任务描述里极其常见（“默认开关”“必须由用户执行”“有的以后更新”），
    // 单独出现不代表记忆指令。只在明确的指令语境里承认它们。
    if (trigger === "以后") {
      const at = sentence.indexOf(trigger);
      const before = sentence.slice(0, at);
      const after = sentence.slice(at + trigger.length);
      if (at === 0 || /(从|今)$/.test(before) || /^\s*都/.test(after)) return trigger;
      continue;
    }
    if (trigger === "必须") {
      const after = sentence.slice(sentence.indexOf(trigger) + trigger.length);
      if (/^\s*(用|按|遵守|统一|保持|跑|先|把|每|要|两人|双人)/.test(after)) return trigger;
      continue;
    }
    if (trigger === "默认") {
      const after = sentence.slice(sentence.indexOf(trigger) + trigger.length);
      if (/^\s*(用|按|走|采用|开启|关闭|是|不)/.test(after)) return trigger;
      continue;
    }
    if (trigger === "禁止") {
      // “命中禁止规则”是名词；只有句首（可带 Markdown 强调符）才是指令。
      const before = sentence.slice(0, sentence.indexOf(trigger)).replace(/^[\s*#>_-]+/, "");
      if (before.length > 0) continue;
      return trigger;
    }
    if (trigger === "约定" || trigger === "规范" || trigger === "规定") {
      // 这三个词更常是名词（“代码规范”“docs/规范/”“按照国家规定”）。
      // 只有句首指令或“约定：/规范是/规定必须”这种结构才算记忆指令。
      const at = sentence.indexOf(trigger);
      const before = sentence.slice(0, at).replace(/^[\s*#>_-]+/, "");
      const after = sentence.slice(at + trigger.length);
      if (before.length === 0 && /^\s*(：|:|是|为|必须|要求|一律)/.test(after)) return trigger;
      continue;
    }
    return trigger;
  }
  return null;
}

/**
 * Markdown 结构行不是"用户说的话"：标题、表格、引用、列表项、分隔线。
 * 回填历史会话时这类行占比很高（一份规范文档会被拆成几十行），
 * 光靠触发词会把 `| 约定 | 内容 |` 这种表格头也记下来。
 */
function isStructural(line: string): boolean {
  const trimmed = line.trim();
  if (/^#{1,6}\s/.test(trimmed)) return true;          // 标题
  if (/^>/.test(trimmed)) return true;                  // 引用
  if (/^\|/.test(trimmed) || (trimmed.match(/\|/g) ?? []).length >= 2) return true; // 表格
  if (/^([-*+]|\d+[.)])\s+/.test(trimmed)) return true; // 列表项
  if (/^[-=_]{3,}$/.test(trimmed)) return true;          // 分隔线
  return false;
}

function isNoise(sentence: string): string | null {
  if (sentence.length < MIN_STATEMENT) return "too short";
  if (isStructural(sentence)) return "markdown structure, not prose";
  if (QUESTION_MARKERS.test(sentence)) return "question, not a statement";
  if (ECHO_MARKERS.test(sentence)) return "echo of a memory tool";
  if (CODE_MARKERS.test(sentence)) return "code or command";
  // 只剩标点/表情的句子：按总字数判断，不能要求连续 4 字——
  // "记住：约定一。" 这类中文短句会被冒号切断，连续判定会误伤。
  const readable = (sentence.match(/[\p{Script=Han}A-Za-z0-9]/gu) ?? []).length;
  if (readable < 4) return "no readable content";
  // 符号/空白占一半以上的行基本是排版残留，不是陈述句。
  if (readable / sentence.length < 0.5) return "mostly punctuation";
  return null;
}

/** 归一化句子用于批内去重（去空白、去尾标点）。 */
function dedupeKey(sentence: string): string {
  return normalizeText(sentence).replace(/\s+/g, "");
}

/**
 * 抽取候选（纯函数，不写库）。这就是 F2 的全部"智能"——一张规则表。
 *
 * @param text 一段用户消息
 * @param mode light 只认显式指令；eager 额外认槽位事实
 */
export function extractCandidates(text: string, mode: CaptureMode = "light"): CaptureCandidate[] {
  if (mode === "off") return [];
  const candidates: CaptureCandidate[] = [];
  const seen = new Set<string>();

  for (const sentence of splitSentences(text)) {
    const noise = isNoise(sentence);
    if (noise) continue;

    const statement = sentence.length > MAX_STATEMENT ? `${sentence.slice(0, MAX_STATEMENT - 1)}…` : sentence;
    const key = dedupeKey(statement);
    if (seen.has(key)) continue;

    const trigger = matchTrigger(sentence);
    if (trigger) {
      seen.add(key);
      candidates.push({ statement, type: "decision", rule: "explicit", trigger });
      continue;
    }

    // 槽位事实只在 eager 档捕获：它们是客观事实，但噪音率高于显式指令。
    if (mode === "eager" && SLOT_PATTERN.test(sentence)) {
      seen.add(key);
      candidates.push({ statement, type: "claim", rule: "slot", trigger: "slot" });
    }
  }
  return candidates;
}

/** 每档每轮的候选上限：宁可少记，也不要刷库。 */
export function captureLimit(mode: CaptureMode): number {
  if (mode === "eager") return 5;
  if (mode === "light") return 2;
  return 0;
}

export type CaptureOptions = {
  mode?: CaptureMode;
  session?: string;
  scope?: RememberInput["scope"];
  parentHubs?: string[];
};

/**
 * 把**已经抽好的候选**落库并回报四态。
 *
 * 与 captureText 的分工：captureText 负责"从一段话里抽"，本函数负责"把抽出来的
 * 每一条都写进去"。回填必须用本函数——否则按候选重放整段原文时，`captureText`
 * 会再次按 limit 截断，第 3 条及之后的候选永远写不进去，还会被误记成规则过滤。
 */
export function captureCandidates(
  db: NexusDatabase,
  candidates: CaptureCandidate[],
  options: CaptureOptions = {}
): CaptureResult {
  const mode = options.mode ?? "light";
  const outcomes: CaptureOutcome[] = [];

  for (const candidate of candidates) {
    // Step 0：只标注，不据此丢弃。先收集真实分布，再决定是否收紧。
    const salience = assessSalience(candidate.statement);
    try {
      const result = remember(
        {
          statement: candidate.statement,
          type: candidate.type,
          scope: options.scope,
          parent_hubs: options.parentHubs
        },
        { session: options.session ?? "auto_capture", client: "dsh-plugin" },
        db
      );

      let disposition: CaptureDisposition = "accept";
      if (result.reused) disposition = "merge";
      else if (result.conflict_proposals > 0) disposition = "defer";

      outcomes.push({
        statement: candidate.statement,
        disposition,
        rule: candidate.rule,
        id: result.id,
        superseded: result.superseded_edges > 0,
        conflict: result.conflict_proposals > 0,
        salience: salience.verdict,
        salience_reason: salience.reason
      });
    } catch (error) {
      // 单条失败不影响其余候选；原因如实回报，不静默。
      outcomes.push({
        statement: candidate.statement,
        disposition: "drop",
        rule: candidate.rule,
        reason: error instanceof Error ? error.message : String(error),
        salience: salience.verdict,
        salience_reason: salience.reason
      });
    }
  }

  return {
    mode,
    accepted: outcomes.filter((outcome) => outcome.disposition === "accept").length,
    merged: outcomes.filter((outcome) => outcome.disposition === "merge").length,
    deferred: outcomes.filter((outcome) => outcome.disposition === "defer").length,
    dropped: outcomes.filter((outcome) => outcome.disposition === "drop").length,
    skipped_by_limit: 0,
    salience_counts: {
      durable: outcomes.filter((outcome) => outcome.salience === "durable").length,
      ephemeral: outcomes.filter((outcome) => outcome.salience === "ephemeral").length,
      pointer: outcomes.filter((outcome) => outcome.salience === "pointer").length
    },
    outcomes
  };
}

/**
 * 从一段消息里抽候选并落库。
 *
 * 判定依据复用 `remember` 的返回：
 * - 节点已存在（同 id）        → `merge`（幂等复用，不新建）
 * - 自动写入了 supersedes 边    → `accept` + `superseded`
 * - 产生了待裁决冲突提案        → `defer`
 * - 其余                        → `accept`
 *
 * `skipped_by_limit` 如实报告"抽到了但因 per-call 上限没处理"的条数；回填应改用
 * `captureCandidates` 逐条落库，避免这部分被静默吞掉。
 */
export function captureText(
  db: NexusDatabase,
  text: string,
  options: CaptureOptions = {}
): CaptureResult {
  const mode = options.mode ?? "light";
  const limit = captureLimit(mode);

  if (limit === 0) {
    return {
      mode,
      accepted: 0,
      merged: 0,
      deferred: 0,
      dropped: 0,
      skipped_by_limit: 0,
      salience_counts: { durable: 0, ephemeral: 0, pointer: 0 },
      outcomes: []
    };
  }

  const all = extractCandidates(text, mode);
  const selected = all.slice(0, limit);
  const result = captureCandidates(db, selected, options);
  return { ...result, skipped_by_limit: Math.max(0, all.length - selected.length) };
}

/** 一行人类可读的收据（插件日志/面板复用）。 */
export function formatCaptureReceipt(result: CaptureResult): string {
  if (result.outcomes.length === 0) return "";
  const parts = result.outcomes.map((outcome) => {
    const label =
      outcome.disposition === "accept"
        ? outcome.superseded
          ? "写入（取代旧事实）"
          : "写入"
        : outcome.disposition === "merge"
          ? "已存在，复用"
          : outcome.disposition === "defer"
            ? "待裁决（与既有记忆冲突）"
            : `丢弃（${outcome.reason ?? "规则过滤"}）`;
    const id = outcome.id ? ` ${outcome.id}` : "";
    const salienceNote =
      outcome.disposition === "drop"
        ? ""
        : outcome.salience === "ephemeral"
          ? "（可再观察，建议只留指针）"
          : outcome.salience === "pointer"
            ? "（指向来源）"
            : "";
    return `${label}${id}${salienceNote}`;
  });
  if (result.skipped_by_limit > 0) {
    parts.push(`另有 ${result.skipped_by_limit} 条超出单轮上限，未处理`);
  }
  return parts.join("；");
}
