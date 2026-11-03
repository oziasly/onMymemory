/**
 * 可见性面板（核心）：把库里"有什么、被用过几次、卡在哪"渲染成自包含 HTML。
 *
 * 为什么不是 Web 服务：这个项目坚持零外部服务、零端口。一个静态文件可以被
 * 浏览器直接打开、被 git 记录、被发给人看，也不需要维护进程生命周期。
 * 需要的是"看得见"，不是"又一个服务"。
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
      `SELECT n.name AS source_name, e.relation_type, t.name AS target_name
       FROM edges e JOIN nodes n ON n.id = e.source JOIN nodes t ON t.id = e.target
       WHERE e.relation_type IN ('contradict','distinct_from','supersedes')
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
    const state = meta.refuted_at ? "已否定" : meta.stale_since ? `待复核（${meta.stale_since.slice(0, 10)}）` : "成立";
    return [`<span class="mono">${esc(row.id)}</span>`, esc(row.name), String(supports), esc(state)];
  });

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NexusMemory 面板 · ${esc(nowIso().slice(0, 19))}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.6 ui-sans-serif, system-ui, "Segoe UI", sans-serif; margin: 0 auto; max-width: 1100px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 28px 0 8px; border-bottom: 1px solid currentColor; padding-bottom: 4px; opacity: .9; }
  .sub { opacity: .6; font-size: 12px; margin-bottom: 20px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; }
  .card { border: 1px solid #8884; border-radius: 8px; padding: 10px 16px; min-width: 120px; }
  .card b { display: block; font-size: 22px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #8882; vertical-align: top; }
  th { font-weight: 600; opacity: .75; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; opacity: .8; }
  .empty { opacity: .5; font-style: italic; }
  .toolbar { display: flex; gap: 8px; align-items: center; margin: 12px 0 16px; }
  .toolbar input, .toolbar select { font: inherit; padding: 5px 8px; border: 1px solid #8886; border-radius: 6px; background: transparent; color: inherit; }
  .toolbar input { flex: 1; min-width: 200px; }
  th[data-sort] { cursor: pointer; user-select: none; }
  th[data-sort]:hover { opacity: 1; }
  tr.hidden { display: none; }
</style></head><body>
<h1>NexusMemory 面板</h1>
<div class="sub">生成于 ${esc(nowIso())} · 只读快照（重新运行 <span class="mono">npm run report</span> 刷新）</div>

<div class="toolbar">
  <input id="q" type="search" placeholder="搜索名称 / id（实时过滤）" autocomplete="off">
  <select id="type-filter"><option value="">全部类型</option></select>
  <span id="filter-count" class="sub"></span>
</div>

<div class="cards">
  <div class="card"><b>${nodeTotal}</b>节点</div>
  <div class="card"><b>${observations.length}</b>观察（信念）</div>
  <div class="card"><b>${pending.length}</b>待裁决</div>
  <div class="card"><b>${Number((activations.c as number) ?? 0)}</b>激活事件</div>
</div>

<h2>节点类型</h2>
${table(["类型", "数量"], byType.map((row) => [esc(row.type), String(row.c)]))}

<h2>作用域</h2>
${table(["平面", "数量"], byPlane.map((row) => [esc(row.plane), String(row.c)]))}

<h2>关系类型</h2>
${table(["关系", "数量"], edges.map((row) => [esc(row.relation_type), String(row.c)]))}

<h2>观察（信念与证据数）</h2>
${table(["id", "信念", "证据", "状态"], observationRows, "还没有观察层节点")}

<h2>最近写入的节点</h2>
${table(
  ["节点", "类型", "置信度", "更新时间"],
  recentNodes.map((row) => [
    `${esc(row.name)}<div class="mono">${esc(row.id)}</div>`,
    esc(row.type),
    (() => {
      try {
        const meta = JSON.parse(String(row.yaml)) as { confidence?: number };
        return meta.confidence === undefined ? "—" : meta.confidence.toFixed(2);
      } catch {
        return "—";
      }
    })(),
    esc(String(row.updated_at).slice(0, 19))
  ]),
  "还没有节点",
  {
    searchable: (index) => `${recentNodes[index]?.name ?? ""} ${recentNodes[index]?.id ?? ""}`,
    tag: (index) => String(recentNodes[index]?.type ?? "")
  }
)}

<h2>最近被激活的节点</h2>
${table(["节点", "类型", "最后激活"], hot.map((row) => [esc(row.name), esc(row.type), esc(String(row.last_at).slice(0, 19))]), "还没有激活记录")}

<h2>冲突 / 取代</h2>
${table(["源", "关系", "目标"], conflicts.map((row) => [esc(row.source_name), esc(row.relation_type), esc(row.target_name)]), "没有冲突或取代边")}

<h2>待裁决提议</h2>
${table(
  ["类型", "对象", "理由"],
  pending.map((proposal) => [
    esc(proposal.type),
    esc(proposal.payload.source_name ?? proposal.payload.subject ?? proposal.payload.source_id ?? "—"),
    esc(String(proposal.payload.reason ?? "").slice(0, 120))
  ]),
  "队列是空的"
)}

<h2>提议总览</h2>
${table(["类型", "状态", "数量"], proposals.map((row) => [esc(row.type), esc(row.status), String(row.c)]))}

<h2>索引仓库最近提交</h2>
${recentCommits.length ? `<pre class="mono">${recentCommits.map(esc).join("\n")}</pre>` : '<p class="empty">（读不到 git 历史）</p>'}
<script>
(function () {
  var query = document.getElementById("q");
  var typeSelect = document.getElementById("type-filter");
  var counter = document.getElementById("filter-count");
  var tables = Array.prototype.slice.call(document.querySelectorAll("table[data-filterable]"));

  // 用表格里出现过的 data-tag 填类型下拉（标签格式：type|plane）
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
    counter.textContent = needle || tag ? "显示 " + shown + " / " + total + " 行" : "共 " + total + " 行";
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
          var leftNumber = parseFloat(left.replace(/[^0-9.\-]/g, ""));
          var rightNumber = parseFloat(right.replace(/[^0-9.\-]/g, ""));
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
