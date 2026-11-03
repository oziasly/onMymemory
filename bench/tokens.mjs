/**
 * token 估算基准：`estimateTokens` 对不同文字类型的估算是否合理、以及它与
 * 旧的 `length / 4` 规则差多少。
 *
 * 没有真的 tokenizer 可用，所以断言的是**口径区间**而不是精确值：
 * 中文约 1.6 字符/token（即 0.6 token/字），英文约 4 字符/token。
 *
 * 用法：node bench/tokens.mjs
 */

import { report, requireBuilt } from "./common.mjs";

requireBuilt();
const { estimateTokens } = await import("../dist/src/core/context-activation.js");
const { buildMemoryBlock, redactSecrets } = await import("../dist/src/core/injection.js");

const cases = [
  {
    label: "中文短句",
    text: "黄灯是红灯前的过渡信号，车辆应减速准备停止。"
  },
  {
    label: "中文长文",
    text: "DSH 的沙箱在 workspace-write 模式下会拦截进程检查，读裸盘会返回 Permission denied。".repeat(4)
  },
  {
    label: "英文",
    text: "Yellow is the transition signal before red. Vehicles should slow down and prepare to stop.".repeat(3)
  },
  {
    label: "混合（中英代码）",
    text: "执行 npm run build 之后重启 dsh web，然后检查 <nexus_memory_context> 块是否出现在系统提示词里。"
  },
  {
    label: "代码块",
    text: "const x = estimateTokens(text);\nif (x > budget) { trim(); }\n".repeat(5)
  }
];

const rows = cases.map((entry) => {
  const chars = entry.text.length;
  const cjk = (entry.text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const oldRule = Math.ceil(chars / 4);
  const now = estimateTokens(entry.text);
  return {
    label: entry.label,
    chars: String(chars),
    cjk: String(cjk),
    old: String(oldRule),
    now: String(now),
    ratio: (now / Math.max(1, chars)).toFixed(3),
    change: oldRule === 0 ? "—" : `${(((now - oldRule) / oldRule) * 100).toFixed(0)}%`
  };
});

// 中文口径：0.6 token/字 ≈ 1.6 字符/token
const chinese = rows[0];
const chineseRatio = Number(chinese.ratio);
const english = rows[2];
const englishRatio = Number(english.ratio);

report("tokens", rows, [
  { key: "label", label: "样本" },
  { key: "chars", label: "字符" },
  { key: "cjk", label: "汉字" },
  { key: "old", label: "旧口径(length/4)" },
  { key: "now", label: "现口径" },
  { key: "ratio", label: "token/字符" },
  { key: "change", label: "相对旧口径" }
], {
  chinese_tokens_per_char: chineseRatio,
  english_tokens_per_char: englishRatio,
  expectation: { chinese: "0.50–0.85", english: "0.22–0.32" }
});

if (chineseRatio < 0.5 || chineseRatio > 0.85) {
  console.error(`中文口径异常：${chineseRatio} token/字符（期望 0.50–0.85）`);
  process.exit(1);
}
if (englishRatio < 0.22 || englishRatio > 0.32) {
  console.error(`英文口径异常：${englishRatio} token/字符（期望 0.22–0.32）`);
  process.exit(1);
}

// 脱敏回归：注入块里不该出现明文凭据
const leaked = redactSecrets("key sk-abcdefgh12345678 phone 13800138000");
if (leaked.includes("sk-abcdefgh") || leaked.includes("13800138000")) {
  console.error("脱敏回归：注入出口仍包含明文凭据");
  process.exit(1);
}
void buildMemoryBlock;
process.exit(0);
