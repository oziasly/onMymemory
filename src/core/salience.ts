/**
 * 写入显著性（建议性，Step 0）。
 *
 * 依据 Anthropic《The components of agent memory》的判据：
 * **如果忘了它，环境下一轮会不会重新告诉我？**
 *
 * 本模块只做**标注**，不改变 capture 的任何写入/丢弃行为：
 * - `ephemeral`：当前状态，环境可低成本重读 → 建议只留指针，不要建节点；
 * - `pointer`：这条本身指向文件/文档 → 记路径与 locator 即可；
 * - `durable`：决策、约定、偏好、验证过的规则、非显然的坑 → 值得建节点。
 *
 * 先用规则跑真实会话，统计误杀率；确认后再决定是否对 ephemeral 默认 drop。
 */

export type SalienceVerdict = "durable" | "ephemeral" | "pointer";

export type SalienceAssessment = {
  verdict: SalienceVerdict;
  /** 机器可读的原因，用于统计与调参。 */
  reason: string;
  /** 命中的片段，方便人复核。 */
  sample?: string;
};

type Rule = {
  pattern: RegExp;
  reason: string;
};

/** 当前状态：下一轮屏幕/环境里就能重新读到，存下来只会制造陈旧副本。 */
const EPHEMERAL_RULES: Rule[] = [
  {
    pattern: /(当前|现在|此刻|目前)\s*(的)?\s*(分支|目录|工作区|路径|时间|日期|进程|pid|会话|终端)/iu,
    reason: "current-state-reobservable"
  },
  {
    pattern: /\b(current|currently)\s+(branch|directory|cwd|time|date|pid|session)\b/i,
    reason: "current-state-reobservable"
  },
  {
    pattern: /(今天|今日)\s*(是|为)?\s*\d{4}\s*[-/年]\s*\d{1,2}/u,
    reason: "date-reobservable"
  },
  {
    pattern: /\bpid\s*[:=]?\s*\d+/i,
    reason: "process-id-ephemeral"
  },
  {
    pattern: /(正在|currently)\s*(运行|执行|处理|进行|下载|安装|构建)/u,
    reason: "in-flight-state"
  }
];

/** 指向来源：值得记“去哪里找”，不值得把正文抄进记忆。 */
const POINTER_RULES: Rule[] = [
  {
    pattern: /^(见|参见|详见|参考|see|refer to)\s+\S+/iu,
    reason: "reference-pointer"
  },
  {
    pattern: /(文件|代码|实现|配置|脚本|文档)\s*(放在|放到|在|位于)\s*[`"'“]?[\w./-]+/u,
    reason: "file-pointer"
  },
  {
    pattern: /^[\w./-]+\.(md|ts|tsx|js|json|ya?ml|toml|py|go|rs|java|cpp|c|h)(:\d+)?$/i,
    reason: "bare-path"
  }
];

/** 明确表达“这是长期规则/决策/偏好”的信号。没有命中时默认也按 durable 处理。 */
const DURABLE_HINTS = /(决定|决策|约定|规范|必须|禁止|一律|默认|以后|从今以后|偏好|原则|教训|坑)/u;

export function assessSalience(statement: string): SalienceAssessment {
  const text = statement.trim();

  for (const rule of EPHEMERAL_RULES) {
    const match = text.match(rule.pattern);
    if (match) {
      return { verdict: "ephemeral", reason: rule.reason, sample: match[0] };
    }
  }

  for (const rule of POINTER_RULES) {
    const match = text.match(rule.pattern);
    if (match) {
      return { verdict: "pointer", reason: rule.reason, sample: match[0] };
    }
  }

  if (DURABLE_HINTS.test(text)) {
    return { verdict: "durable", reason: "policy-or-decision" };
  }
  return { verdict: "durable", reason: "default-durable" };
}
