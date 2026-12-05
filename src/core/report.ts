/**
 * 可见性面板（核心）：把库里"有什么、被用过几次、卡在哪"渲染成自包含 HTML。
 *
 * 为什么不是 Web 服务：这个项目坚持零外部服务、零端口。一个静态文件可以被
 * 浏览器直接打开、被 git 记录、被发给人看，也不需要维护进程生命周期。
 * 需要的是"看得见"，不是"又一个服务"。
 *
 * 写给谁看：默认读者是不了解这套系统的自己人（或未来的自己）。所以：
 * - 先回答问题（要你点头的事、值得留意的事），再给数据（统计口径收在最后）；
 * - 不裸露内部 id、英文类型名与置信度小数——需要时挂在 tooltip 里；
 * - 每节标题下有一句"这节是什么意思"，空状态说"没什么要看的"，而不是"（空）"。
 */

import { execFileSync } from "node:child_process";
import { ensureStorageDirs } from "../config.js";
import { nowIso } from "../core/ids.js";
import { listProposals } from "../core/proposals.js";
import { openDatabase, type NexusDatabase } from "../storage/sqlite.js";

type Row = Record<string, unknown>;

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 人类可读的类型名；英文代码只放在 title 里给机器/调试用。 */
const TYPE_LABELS: Record<string, string> = {
  claim: "事实",
  decision: "决定",
  concept: "概念",
  hub: "主题",
  observation: "信念",
  procedure: "做法"
};

const TYPE_HINTS: Record<string, string> = {
  claim: "一条确认过的话：端口、IP、配置值、当前状态这类。",
  decision: "做过的选择，连同当时的理由。",
  concept: "定义、原理、设计说明——解释“这系统怎么运作”。",
  hub: "把相关记忆归到一起的文件夹式节点，本身不装内容。",
  observation: "从多条记忆里归纳出来的结论，会随新证据更新或失效。",
  procedure: "可重复执行的步骤，比如“这样修 nginx 是有效的”。"
};

const PLANE_LABELS: Record<string, string> = { user: "个人", projects: "项目", legacy: "旧数据" };

const PLANE_HINTS: Record<string, string> = {
  user: "跨项目通用的记忆：偏好、习惯、通用知识。",
  projects: "只在某个项目的工作区里出现的记忆。",
  legacy: "还没归类到个人或项目的早期记录。"
};

const RELATION_LABELS: Record<string, string> = {
  part_of: "归属",
  supports: "支持",
  supersedes: "取代",
  contradict: "矛盾",
  contradicts: "矛盾",
  related_to: "相关",
  distinct_from: "区分",
  succeeds: "接替"
};

const RELATION_HINTS: Record<string, string> = {
  part_of: "这条记忆属于某个主题/项目。",
  supports: "一条记忆为另一条提供证据。",
  supersedes: "新记录让旧记录过时：旧的保留，但不再当结论用。",
  contradict: "两条说法对不上：两条都保留，检索时会提醒；哪条作废由人裁决。",
  contradicts: "两条说法对不上：两条都保留，检索时会提醒；哪条作废由人裁决。",
  related_to: "彼此有关，但没有对错之分。",
  distinct_from: "长得像，但确实是两件事。",
  succeeds: "新旧版本前后接替。"
};

const PROPOSAL_LABELS: Record<string, string> = {
  form_procedure: "提炼做法",
  form_observation: "形成信念",
  refine_observation: "更新信念",
  merge_nodes: "合并重复",
  conflict_review: "冲突复核",
  suggest_anchor: "建议主题",
  decay_review: "关系衰减",
  relation_review: "关系复核"
};

const STATUS_LABELS: Record<string, string> = {
  pending: "待裁决",
  applied: "已采纳",
  rejected: "已忽略",
  dismissed: "已忽略"
};

function typeLabel(type: unknown): string {
  const key = String(type);
  return TYPE_LABELS[key] ?? key;
}

function relationLabel(relation: unknown): string {
  const key = String(relation);
  return RELATION_LABELS[key] ?? key;
}

function proposalLabel(type: unknown): string {
  const key = String(type);
  return PROPOSAL_LABELS[key] ?? key;
}

function statusLabel(status: unknown): string {
  const key = String(status);
  return STATUS_LABELS[key] ?? key;
}

/** 从节点 id 反推它属于哪：个人 / 某个项目 / 观察层 / 其他。 */
function scopeLabel(id: unknown): string {
  const value = String(id ?? "");
  const project = /^projects\/([^/]+)\//.exec(value);
  if (project) return `项目·${project[1]}`;
  if (value.startsWith("user/")) return "个人";
  if (value.startsWith("observations/")) return "观察";
  return "其他";
}

function shortTime(iso: unknown): string {
  const value = String(iso ?? "");
  const at = Date.parse(value);
  if (Number.isNaN(at)) return value;
  const minutes = Math.floor((Date.now() - at) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

function timeCell(iso: unknown): string {
  const raw = String(iso ?? "");
  return `<span title="${esc(raw)}">${esc(shortTime(raw))}</span>`;
}

/** 个别历史节点的 name 被写成了 id（早期捕获 bug 的遗留）；标题位显示成"未命名"。 */
function displayName(name: unknown, id: unknown): string {
  const value = String(name ?? "");
  if (!value || value === String(id ?? "") || /^(?:projects|user|observations)\//.test(value)) return "（未命名节点）";
  return value;
}

function confidence(meta: string): string | null {
  try {
    const parsed = JSON.parse(meta) as { confidence?: number };
    if (parsed.confidence === undefined) return null;
    return `${Math.round(parsed.confidence * 100)}%`;
  } catch {
    return null;
  }
}

type TableOptions = {
  /** 参与搜索的纯文本（通常是名称 + id），小写。 */
  searchable?: (rowIndex: number) => string;
  /** 行级过滤用标签，如类型、平面。 */
  tag?: (rowIndex: number) => string;
  /** 是否参与全局搜索/过滤（默认参与）。 */
  filterable?: boolean;
};

function table(headers: string[], rows: string[][], empty = "（空）", options: TableOptions = {}): string {
  if (rows.length === 0) return `<p class="empty">${empty}</p>`;
  const head = headers
    .map((header, index) => `<th data-sort="${index === 0 ? "text" : "text"}">${esc(header)}</th>`)
    .join("");
  const body = rows
    .map((row, rowIndex) => {
      const search = esc((options.searchable?.(rowIndex) ?? "").toLowerCase());
      const tag = esc(options.tag?.(rowIndex) ?? "");
      return `<tr data-search="${search}" data-tag="${tag}">${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
    })
    .join("\n");
  const attrs = options.filterable === false ? "" : ' data-filterable="1"';
  return `<table${attrs}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/** 统计小节里的"类型 + 一句解释"表：解释放在次要文本里。 */
function legendTable(
  rows: Array<{ key: string; label: string; hint?: string; count: number }>,
  empty: string
): string {
  if (rows.length === 0) return `<p class="empty">${empty}</p>`;
  return table(
    ["名称", "是什么意思", "数量"],
    rows.map((row) => [
      `<span title="${esc(row.key)}">${esc(row.label)}</span>`,
      `<span class="hint">${esc(row.hint ?? "")}</span>`,
      String(row.count)
    ]),
    empty,
    { filterable: false }
  );
}

export function buildReport(db: NexusDatabase): { html: string; counts: Record<string, number> } {
  const counts: Record<string, number> = {};

  const byType = db.prepare("SELECT type, COUNT(*) c FROM nodes GROUP BY type ORDER BY c DESC").all() as Row[];
  const byPlane = db
    .prepare(
      `SELECT CASE
                WHEN id LIKE 'user/%' THEN 'user'
                WHEN id LIKE 'projects/%' THEN 'projects'
                ELSE 'legacy'
              END AS plane, COUNT(*) c
       FROM nodes GROUP BY plane ORDER BY c DESC`
    )
    .all() as Row[];
  const edges = db.prepare("SELECT relation_type, COUNT(*) c FROM edges GROUP BY relation_type ORDER BY c DESC").all() as Row[];
  const proposals = db.prepare("SELECT type, status, COUNT(*) c FROM proposals GROUP BY type, status ORDER BY c DESC").all() as Row[];
  const activations = db.prepare("SELECT COUNT(*) c FROM activation_events").get() as Row;
  const observations = db
    .prepare(
      `SELECT n.id, n.name, n.yaml_metadata AS yaml
       FROM nodes n WHERE n.type = 'observation' ORDER BY n.updated_at DESC`
    )
    .all() as Row[];
  const hot = db
    .prepare(
      `SELECT n.id, n.name, n.type, MAX(e.last_activated_at) AS last_at
       FROM edges e JOIN nodes n ON n.id = e.source
       WHERE e.last_activated_at IS NOT NULL
       GROUP BY n.id ORDER BY MAX(e.last_activated_at) DESC LIMIT 15`
    )
    .all() as Row[];
  const recentNodes = db
    .prepare(
      `SELECT id, name, type, yaml_metadata AS yaml, updated_at FROM nodes
       ORDER BY updated_at DESC LIMIT 20`
    )
    .all() as Row[];
  const conflicts = db
    .prepare(
      `SELECT n.name AS source_name, e.relation_type, t.name AS target_name, e.updated_at AS changed_at
       FROM edges e JOIN nodes n ON n.id = e.source JOIN nodes t ON t.id = e.target
       WHERE e.relation_type IN ('contradicts', 'contradict', 'distinct_from', 'supersedes')
       ORDER BY e.updated_at DESC LIMIT 15`
    )
    .all() as Row[];
  const pending = listProposals("pending", db).slice(0, 20);
  const recentCommits = (() => {
    try {
      const indexDir = ensureStorageDirs().indexDir;
      return execFileSync("git", ["log", "--oneline", "-10"], { cwd: indexDir, encoding: "utf8" })
        .trim()
        .split("\n")
        .filter(Boolean);
    } catch {
      return [];
    }
  })();

  const nodeTotal = (db.prepare("SELECT COUNT(*) c FROM nodes").get() as Row).c as number;
  counts.nodes = nodeTotal;
  counts.observations = observations.length;
  counts.pending = pending.length;
  counts.activations = Number((activations.c as number) ?? 0);

  const observationRows = observations.map((row) => {
    const meta = JSON.parse(String(row.yaml)) as { connections?: Array<{ relation: string }>; stale_since?: string; refuted_at?: string };
    const supports = (meta.connections ?? []).filter((connection) => connection.relation === "supports").length;
    const state = meta.refuted_at ? "已否定" : meta.stale_since ? "待复核" : "成立";
    const stateTitle = meta.stale_since ? `自 ${meta.stale_since.slice(0, 10)} 起有新证据，可能不再成立` : "";
    return [
      `<span title="${esc(row.id)}">${esc(displayName(row.name, row.id))}</span>`,
      String(supports),
      `<span${stateTitle ? ` title="${esc(stateTitle)}"` : ""}>${esc(state)}</span>`
    ];
  });

  const staleCount = observations.filter((row) => {
    try {
      const meta = JSON.parse(String(row.yaml)) as { stale_since?: string; refuted_at?: string };
      return Boolean(meta.stale_since) && !meta.refuted_at;
    } catch {
      return false;
    }
  }).length;
  const needsAttention = conflicts.length + staleCount;

  const typeCount = new Map(byType.map((row) => [String(row.type), Number(row.c)]));
  const summaryParts = Object.keys(TYPE_LABELS)
    .filter((type) => (typeCount.get(type) ?? 0) > 0)
    .map((type) => `${TYPE_LABELS[type]} ${typeCount.get(type)}`);
  const planeCount = new Map(byPlane.map((row) => [String(row.plane), Number(row.c)]));

  const summary = `共 ${nodeTotal} 条记忆（${summaryParts.join("、") || "暂无"}）` +
    (byPlane.length
      ? `，按作用域分：${byPlane.map((row) => `${PLANE_LABELS[String(row.plane)] ?? String(row.plane)} ${row.c}`).join("、")}。`
      : "。");

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NexusMemory 面板 · ${esc(nowIso().slice(0, 19))}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.65 ui-sans-serif, system-ui, "Segoe UI", sans-serif; margin: 0 auto; max-width: 1100px; padding: 28px 24px 56px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 30px 0 4px; border-bottom: 1px solid currentColor; padding-bottom: 4px; opacity: .92; }
  h2 + .hint, .hint { opacity: .62; font-size: 12.5px; line-height: 1.7; margin: 0 0 10px; display: block; }
  .sub { opacity: .6; font-size: 12px; margin-bottom: 18px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; margin: 18px 0 4px; }
  .card { border: 1px solid #8884; border-radius: 8px; padding: 10px 16px; min-width: 130px; }
  .card b { display: block; font-size: 22px; }
  .card .hint { margin: 0; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #8882; vertical-align: top; }
  th { font-weight: 600; opacity: .75; white-space: nowrap; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; opacity: .8; }
  .empty { opacity: .55; font-style: normal; }
  .toolbar { display: flex; gap: 8px; align-items: center; margin: 18px 0 6px; }
  .toolbar input, .toolbar select { font: inherit; padding: 5px 8px; border: 1px solid #8886; border-radius: 6px; background: transparent; color: inherit; }
  .toolbar input { flex: 1; min-width: 200px; }
  th[data-sort] { cursor: pointer; user-select: none; }
  th[data-sort]:hover { opacity: 1; }
  tr.hidden { display: none; }
  details { margin-top: 8px; }
  summary { cursor: pointer; opacity: .8; }
  pre { overflow: auto; }
  .foot { opacity: .55; font-size: 12px; margin-top: 34px; }
</style></head><body>
<h1>NexusMemory 面板</h1>
<div class="sub">生成于 ${esc(nowIso())} · 只读快照 · 重新生成：<span class="mono">npm run report</span></div>

<p>${esc(summary)}</p>

<div class="toolbar">
  <input id="q" type="search" placeholder="搜索记忆标题（实时过滤）" autocomplete="off">
  <select id="type-filter"><option value="">全部类型</option></select>
  <span id="filter-count" class="sub"></span>
</div>

<div class="cards">
  <div class="card"><b>${nodeTotal}</b>记忆<div class="hint">库里一共存了多少条</div></div>
  <div class="card"><b>${observations.length}</b>信念<div class="hint">从多次对话归纳出的结论</div></div>
  <div class="card"><b>${needsAttention}</b>值得留意<div class="hint">有新旧更替或对不上</div></div>
  <div class="card"><b>${pending.length}</b>待你点头<div class="hint">系统拿不准，等你拍板</div></div>
</div>

<h2>需要你点头：待裁决提议</h2>
<p class="hint">系统自己拿不准的事不会擅自改，先放这里等你拍板：合并两条重复的记忆、判断两条说法是否矛盾、一条信念保留还是作废。下面每张卡片都有按钮，点一下就行。</p>
${table(
  ["类型", "对象", "理由"],
  pending.map((proposal) => [
    `<span title="${esc(proposal.type)}">${esc(proposalLabel(proposal.type))}</span>`,
    esc(proposal.payload.source_name ?? proposal.payload.subject ?? proposal.payload.source_id ?? "—"),
    `<span class="hint">${esc(String(proposal.payload.reason ?? "").slice(0, 120))}</span>`
  ]),
  "队列是空的：现在没有需要你拍板的事。"
)}

<h2>值得留意：新说法取代旧说法、对不上的矛盾</h2>
<p class="hint">「取代」= 后来确认新记录更准，旧的保留但不再当结论用；「矛盾」= 两条记录对不上：两条都保留着，检索时会提醒，哪条作废由人裁决；「区分」= 看着像，其实是两回事。这一节列的是已经登记在案的关系，不是待办——需要你处理的都在上一节。</p>
${table(
  ["新的说法", "关系", "旧的说法", "时间"],
  conflicts.map((row) => [
    esc(row.source_name),
    relationLabel(row.relation_type),
    esc(row.target_name),
    timeCell(row.changed_at)
  ]),
  "没有冲突或取代：目前新旧记录彼此一致。"
)}

<h2>观察（信念与证据数）</h2>
<p class="hint">从多次对话里归纳出来的结论。证据数 = 支撑它的记忆条数，越多越可信；状态「待复核」= 最近出现了新证据，可能不再成立。</p>
${table(
  ["信念", "证据", "状态"],
  observationRows,
  "还没有观察层节点"
)}

<h2>最近写入的节点</h2>
<p class="hint">按时间从新到旧。范围（个人 / 项目名）决定这条记忆会在哪个工作区里被检索到。</p>
${table(
  ["记忆", "类型", "范围", "时间"],
  recentNodes.map((row) => [
    `<span title="${esc(row.id)}">${esc(displayName(row.name, row.id))}</span>${confidence(String(row.yaml)) ? `<span class="mono" title="置信度">可信度 ${esc(confidence(String(row.yaml)))}</span>` : ""}`,
    typeLabel(row.type),
    scopeLabel(row.id),
    timeCell(row.updated_at)
  ]),
  "还没有节点",
  {
    searchable: (index) => `${recentNodes[index]?.name ?? ""} ${recentNodes[index]?.id ?? ""}`,
    tag: (index) => typeLabel(recentNodes[index]?.type)
  }
)}

<h2>最近被激活的节点</h2>
<p class="hint">「被激活」= 最近被检索出来、送进对话上下文。用得越多越靠前；长期用不到的，会被建议清理。</p>
${table(
  ["记忆", "类型", "最后被用到"],
  hot.map((row) => [esc(row.name), typeLabel(row.type), timeCell(row.last_at)]),
  "还没有激活记录"
)}

<h2>节点类型</h2>
${legendTable(
  byType.map((row) => ({ key: String(row.type), label: typeLabel(row.type), hint: TYPE_HINTS[String(row.type)] ?? "", count: Number(row.c) })),
  "库里还没有节点"
)}

<h2>作用域</h2>
${legendTable(
  byPlane.map((row) => ({ key: String(row.plane), label: PLANE_LABELS[String(row.plane)] ?? String(row.plane), hint: PLANE_HINTS[String(row.plane)] ?? "", count: Number(row.c) })),
  "（空）"
)}

<h2>关系类型</h2>
${legendTable(
  edges.map((row) => ({ key: String(row.relation_type), label: relationLabel(row.relation_type), hint: RELATION_HINTS[String(row.relation_type)] ?? "", count: Number(row.c) })),
  "还没有连线"
)}

<h2>提议总览</h2>
<p class="hint">系统总共提过哪些建议、最后采纳与否。数量大不代表好：被忽略多，通常说明检测器在某段时间比较吵。</p>
${table(
  ["类型", "状态", "数量"],
  proposals.map((row) => [
    `<span title="${esc(String(row.type))}">${esc(proposalLabel(row.type))}</span>`,
    statusLabel(row.status),
    String(row.c)
  ]),
  "还没有提议"
)}

<details>
  <summary>维护信息：索引仓库最近提交</summary>
  ${recentCommits.length ? `<pre class="mono">${recentCommits.map(esc).join("\n")}</pre>` : '<p class="empty">（读不到 git 历史）</p>'}
</details>

<p class="foot">这一页是只读快照，给不了裁决按钮；要操作（点头 / 忽略 / 查全文）请到侧边栏的 NexusMemory 面板。生成时间 ${esc(nowIso())}。</p>

<script>
(function () {
  var query = document.getElementById("q");
  var typeSelect = document.getElementById("type-filter");
  var counter = document.getElementById("filter-count");
  var tables = Array.prototype.slice.call(document.querySelectorAll("table[data-filterable]"));

  // 用表格里出现过的 data-tag 填类型下拉（标签格式：类型|范围）
  var tags = {};
  tables.forEach(function (table) {
    Array.prototype.forEach.call(table.querySelectorAll("tbody tr"), function (row) {
      var tag = row.getAttribute("data-tag") || "";
      tag.split("|").forEach(function (part) { if (part) tags[part] = true; });
    });
  });
  Object.keys(tags).sort().forEach(function (tag) {
    var option = document.createElement("option");
    option.value = tag;
    option.textContent = tag;
    typeSelect.appendChild(option);
  });

  function apply() {
    var needle = (query.value || "").trim().toLowerCase();
    var tag = typeSelect.value;
    var shown = 0;
    var total = 0;
    tables.forEach(function (table) {
      Array.prototype.forEach.call(table.querySelectorAll("tbody tr"), function (row) {
        total += 1;
        var haystack = row.getAttribute("data-search") || "";
        var rowTags = row.getAttribute("data-tag") || "";
        var hit = (!needle || haystack.indexOf(needle) !== -1) &&
                  (!tag || rowTags.split("|").indexOf(tag) !== -1);
        row.classList.toggle("hidden", !hit);
        if (hit) shown += 1;
      });
    });
    counter.textContent = needle || tag ? "显示 " + shown + " / " + total + " 条" : "共 " + total + " 条";
  }

  query.addEventListener("input", apply);
  typeSelect.addEventListener("change", apply);

  // 点击表头排序（数值优先，其次按文本）
  document.querySelectorAll("table[data-filterable]").forEach(function (table) {
    Array.prototype.forEach.call(table.querySelectorAll("th"), function (th, columnIndex) {
      th.addEventListener("click", function () {
        var body = table.tBodies[0];
        var rows = Array.prototype.slice.call(body.rows);
        var asc = th.getAttribute("data-asc") !== "true";
        rows.sort(function (a, b) {
          var left = a.cells[columnIndex] ? a.cells[columnIndex].textContent.trim() : "";
          var right = b.cells[columnIndex] ? b.cells[columnIndex].textContent.trim() : "";
          var leftNumber = parseFloat(left.replace(/[^0-9.\\-]/g, ""));
          var rightNumber = parseFloat(right.replace(/[^0-9.\\-]/g, ""));
          var result;
          if (!isNaN(leftNumber) && !isNaN(rightNumber)) result = leftNumber - rightNumber;
          else result = left.localeCompare(right, "zh-Hans-CN");
          return asc ? result : -result;
        });
        th.setAttribute("data-asc", String(asc));
        rows.forEach(function (row) { body.appendChild(row); });
      });
    });
  });

  apply();
})();
</script>
</body></html>`;

  return { html, counts };
}
