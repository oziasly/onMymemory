/**
 * NexusMemory 的浏览器半：DSH 侧边栏入口 + 可操作的裁决面板，外加插件页上的一段摘要。
 *
 * 依据官方文档与同款第三方插件（dsh-mcp-connector）的写法：
 * - `ctx.slots.register({ name: "main", key }, Page)` 提供面板页；
 * - `ctx.slots.register({ name: "sidebar.panellist", id, order, label }, Icon)`
 *   提供侧边栏入口，id 与 main 的 key 相同才会被选中；
 * - `plugins.detail.section` 给插件详情页贡献一段摘要（Cookbook §4）。
 * - 组件拿不到 ctx：数据走 `inject` factory 或组件自己 fetch。
 *
 * 裁决走服务端路由（不经过模型）：
 *   GET  /nexus/api/proposals   待裁决队列
 *   POST /nexus/api/decide      { id, action }  ← 人点按钮
 *
 * 这个文件是 DSH 客户端模块系统的 lazy-CJS 工厂格式，宿主直接注入页面。
 */

window.__ModuleLoader__.load({
  id: "nexusmemory-dsh",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    let react = null;
    try {
      react = require("react");
    } catch (error) {
      console.error("[nexusmemory] react 不可用，面板不会渲染", error);
    }

    const inject = ["slots"];
    const PACKAGE_NAME = "nexusmemory-dsh";
    const PANEL_ID = "nexusmemory";
    const API = { proposals: "/nexus/api/proposals", decide: "/nexus/api/decide", stats: "/nexus/stats" };
    const TOKEN_KEY = "nexusmemory.reportToken";

    /** 每种提议类型对应的人可点的动作。服务端用 decideProposal / dismissProposal 执行。 */
    const ACTIONS = {
      form_procedure: [
        { action: "approve_procedure", label: "批准为过程", primary: true },
        { action: "dismiss_procedure", label: "忽略" }
      ],
      form_observation: [
        { action: "approve_observation", label: "批准为信念", primary: true },
        { action: "dismiss_observation", label: "忽略" }
      ],
      refine_observation: [
        { action: "approve_observation", label: "更新信念", primary: true },
        { action: "refute_observation", label: "判为不成立" },
        { action: "dismiss_observation", label: "忽略" }
      ],
      merge_nodes: [
        { action: "approve_merge", label: "合并", primary: true },
        { action: "alias_absorb", label: "并作别名" },
        { action: "keep_independent", label: "保持独立" }
      ],
      conflict_review: [
        { action: "keep_contradiction", label: "判为矛盾", primary: true },
        { action: "supersede", label: "后者取代前者" },
        { action: "dismiss_conflict", label: "不是一回事" }
      ],
      suggest_anchor: [
        { action: "approve_anchor", label: "建成锚点", primary: true },
        { action: "dismiss_anchor", label: "忽略" }
      ],
      decay_review: [
        { action: "accept_relation", label: "确认关系", primary: true },
        { action: "downgrade_relation", label: "降权" },
        { action: "delete_relation", label: "删边" },
        { action: "dismiss", label: "暂不处理" }
      ],
      relation_review: [
        { action: "accept_relation", label: "确认关系", primary: true },
        { action: "downgrade_relation", label: "降权" },
        { action: "delete_relation", label: "删边" },
        { action: "dismiss", label: "暂不处理" }
      ]
    };

    const TYPE_LABELS = {
      form_procedure: "过程提炼",
      form_observation: "信念成型",
      refine_observation: "信念更新",
      merge_nodes: "重复合并",
      conflict_review: "冲突裁决",
      suggest_anchor: "锚点建议",
      decay_review: "关系衰减",
      relation_review: "关系复核"
    };

    function readStoredToken() {
      try {
        return window.localStorage.getItem(TOKEN_KEY) || "";
      } catch {
        return "";
      }
    }

    function storeToken(token) {
      try {
        if (token) window.localStorage.setItem(TOKEN_KEY, token);
        else window.localStorage.removeItem(TOKEN_KEY);
      } catch {
        // 隐私模式下 localStorage 可能不可用；本次会话仍用内存值。
      }
    }

    function tokenFromUrl() {
      try {
        return new URLSearchParams(window.location.search).get("token") || "";
      } catch {
        return "";
      }
    }

    let panelToken = tokenFromUrl() || readStoredToken();
    if (tokenFromUrl()) storeToken(panelToken);

    const s = {
      page: {
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        padding: "18px 20px",
        height: "100%",
        overflowY: "auto",
        boxSizing: "border-box"
      },
      head: { display: "flex", flexDirection: "column", gap: "6px" },
      title: { fontSize: "16px", fontWeight: 600 },
      muted: { fontSize: "12.5px", opacity: 0.65, lineHeight: 1.6 },
      stats: { display: "flex", gap: "18px", flexWrap: "wrap", fontSize: "13px", fontVariantNumeric: "tabular-nums" },
      card: {
        border: "1px solid rgba(128,128,128,.35)",
        borderRadius: "10px",
        padding: "12px 14px",
        display: "flex",
        flexDirection: "column",
        gap: "8px"
      },
      cardHead: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" },
      badge: { fontSize: "11.5px", padding: "1px 8px", borderRadius: "999px", border: "1px solid rgba(128,128,128,.45)" },
      subject: { fontSize: "13.5px", fontWeight: 550, wordBreak: "break-word" },
      reason: { fontSize: "12.5px", opacity: 0.7, lineHeight: 1.6, wordBreak: "break-word" },
      row: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" },
      btn: {
        font: "inherit",
        fontSize: "12.5px",
        padding: "4px 12px",
        borderRadius: "7px",
        border: "1px solid rgba(128,128,128,.45)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer"
      },
      btnPrimary: {
        font: "inherit",
        fontSize: "12.5px",
        padding: "4px 12px",
        borderRadius: "7px",
        border: "1px solid rgba(80,140,255,.65)",
        background: "rgba(80,140,255,.12)",
        color: "inherit",
        cursor: "pointer"
      },
      error: { fontSize: "12.5px", color: "#e5534b" },
      empty: { fontSize: "13px", opacity: 0.6 },
      detail: { fontSize: "12.5px", opacity: 0.82, lineHeight: 1.55, wordBreak: "break-word" },
      input: {
        font: "inherit",
        fontSize: "12.5px",
        padding: "4px 10px",
        borderRadius: "7px",
        border: "1px solid rgba(128,128,128,.45)",
        background: "transparent",
        color: "inherit",
        minWidth: "180px"
      }
    };

    function request(url, init) {
      const options = Object.assign({ credentials: "same-origin" }, init || {});
      options.headers = Object.assign({}, (init && init.headers) || {});
      if (panelToken) options.headers["x-nexus-token"] = panelToken;
      return fetch(url, options).then(async (response) => {
        const text = await response.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          throw new Error(`服务端返回了非 JSON（HTTP ${String(response.status)}${panelToken ? "" : "；若已暴露到公网，请配置 reportToken"}）`);
        }
        if (!response.ok) {
          const message = data && data.error ? data.error : `HTTP ${String(response.status)}`;
          const hint = data && data.hint ? `（${data.hint}）` : "";
          const error = new Error(`${message}${hint}`);
          error.status = response.status;
          error.hint = data && data.hint ? data.hint : "";
          throw error;
        }
        return data;
      });
    }

    /** 把服务端裁剪后的 detail 渲染成人类可读的几行，避免"只看类型猜内容"。 */
    function detailLines(item) {
      const d = item.detail;
      if (!d) return [];
      if (d.kind === "merge") {
        const score = typeof d.score === "number" ? ` · 相似度 ${d.score.toFixed(2)}` : "";
        return [`${String(d.new_name || "新节点")} → ${String(d.existing_name || "既有节点")}${score}`];
      }
      if (d.kind === "conflict") {
        return [
          `节点：${String(d.source_name || "?")} ↔ ${String(d.target_name || "?")}`,
          `槽位：${String(d.slot || "?")}`,
          `新值：${String(d.new_value || "—")}`,
          `旧值：${String(d.existing_value || "—")}`
        ];
      }
      if (d.kind === "anchor") {
        const ids = Array.isArray(d.node_ids) ? d.node_ids.map(String) : [];
        return [
          `共现 ${String(d.cooccurrence_count ?? "?")} 次：${ids.join("、") || "（无节点）"}`,
          `建议名称：${String(d.suggested_anchor_name || "?")}`
        ];
      }
      if (d.kind === "decay") {
        return [
          `${String(d.source || "?")} —${String(d.relation_type || "?")}→ ${String(d.target || "?")}`,
          `置信 ${String(d.confidence ?? "?")} · 权重 ${String(d.weight ?? "?")}${d.suggestion ? ` · ${String(d.suggestion)}` : ""}`
        ];
      }
      if (d.kind === "observation") {
        const lines = [String(d.statement || "")];
        if (d.existing_observation_id) lines.push(`更新既有观察：${String(d.existing_observation_id)}`);
        if (d.evidence_count) lines.push(`证据 ${String(d.evidence_count)} 条`);
        return lines.filter(Boolean);
      }
      if (d.kind === "procedure") {
        return [`会话：${String(d.session_id || "?")}`, `标题：${String(d.title || "?")}`];
      }
      return [];
    }

    function MemoryPanel() {
      const [stats, setStats] = react.useState(null);
      const [pending, setPending] = react.useState(null);
      const [error, setError] = react.useState(null);
      const [busyId, setBusyId] = react.useState(null);
      const [tokenDraft, setTokenDraft] = react.useState(panelToken);
      const [needsToken, setNeedsToken] = react.useState(false);

      const load = react.useCallback(() => {
        let alive = true;
        Promise.all([request(API.stats).catch(() => null), request(API.proposals)])
          .then(([statsData, proposals]) => {
            if (!alive) return;
            setStats(statsData);
            setPending(proposals.pending || []);
            setError(null);
          })
          .catch((e) => {
            if (!alive) return;
            if (e && e.status === 403) setNeedsToken(true);
            setError(`读取失败：${String(e && e.message ? e.message : e)}`);
          });
        return () => {
          alive = false;
        };
      }, []);

      react.useEffect(load, [load]);

      const decide = (id, action) => {
        setBusyId(id);
        request(API.decide, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: id, action: action })
        })
          .then(() => {
            setPending((current) => (current || []).filter((item) => item.id !== id));
            setError(null);
            request(API.stats).then(setStats).catch(() => {});
          })
          .catch((e) => {
            if (e && e.status === 403) setNeedsToken(true);
            setError(`裁决失败：${String(e && e.message ? e.message : e)}`);
          })
          .finally(() => setBusyId(null));
      };

      const saveToken = () => {
        panelToken = tokenDraft.trim();
        storeToken(panelToken);
        setNeedsToken(false);
        load();
      };

      const snapshotUrl = () => {
        const base = (stats && stats.panel) || "/nexus/report";
        return panelToken ? `${base}?token=${encodeURIComponent(panelToken)}` : base;
      };

      const cards = (pending || []).map((item) => {
        const actions = ACTIONS[item.type] || [{ action: "dismiss", label: "忽略" }];
        return react.createElement(
          "div",
          { key: item.id, style: s.card },
          react.createElement(
            "div",
            { style: s.cardHead },
            react.createElement("span", { style: s.badge }, TYPE_LABELS[item.type] || item.type),
            item.steps ? react.createElement("span", { style: s.muted }, `${String(item.steps)} 步`) : null,
            item.proof_count ? react.createElement("span", { style: s.muted }, `证据 ${String(item.proof_count)} 条`) : null
          ),
          react.createElement("div", { style: s.subject }, item.subject || item.id),
          item.reason ? react.createElement("div", { style: s.reason }, item.reason) : null,
          detailLines(item).map((line, index) =>
            react.createElement("div", { key: `detail-${String(index)}`, style: s.detail }, line)
          ),
          react.createElement(
            "div",
            { style: s.row },
            actions.map((action) =>
              react.createElement(
                "button",
                {
                  key: action.action,
                  type: "button",
                  style: action.primary ? s.btnPrimary : s.btn,
                  disabled: busyId === item.id,
                  onClick: () => decide(item.id, action.action)
                },
                busyId === item.id ? "处理中…" : action.label
              )
            )
          )
        );
      });

      return react.createElement(
        "div",
        { style: s.page },
        react.createElement(
          "div",
          { style: s.head },
          react.createElement("div", { style: s.title }, "NexusMemory"),
          react.createElement(
            "div",
            { style: s.muted },
            "每轮按当前工作区注入相关记忆；你说过的约定会被自动捕获；新证据会让旧信念变『待复核』。下面这些需要你点头。"
          )
        ),
        stats
          ? react.createElement(
              "div",
              { style: s.stats },
              react.createElement("span", null, `记忆 ${String(stats.nodes)}`),
              react.createElement("span", null, `信念 ${String(stats.observations)}`),
              react.createElement("span", null, `做法 ${String(stats.procedures)}`),
              react.createElement("span", null, `待裁决 ${String(stats.pending)}`)
            )
          : null,
        react.createElement(
          "div",
          { style: s.row },
          react.createElement("button", { type: "button", style: s.btn, onClick: load }, "刷新"),
          react.createElement(
            "button",
            { type: "button", style: s.btn, onClick: () => window.open(snapshotUrl(), "_blank", "noopener") },
            "打开完整快照"
          )
        ),
        needsToken
          ? react.createElement(
              "div",
              { style: s.row },
              react.createElement("input", {
                type: "password",
                style: s.input,
                placeholder: "面板令牌（reportToken）",
                value: tokenDraft,
                onChange: (event) => setTokenDraft(event.target.value)
              }),
              react.createElement("button", { type: "button", style: s.btn, onClick: saveToken }, "保存令牌")
            )
          : null,
        error ? react.createElement("div", { style: s.error }, error) : null,
        pending === null
          ? react.createElement("div", { style: s.empty }, "读取中…")
          : cards.length === 0
            ? react.createElement("div", { style: s.empty }, "队列是空的：没有需要裁决的东西。")
            : react.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } }, cards)
      );
    }

    function MemoryIcon() {
      return react.createElement(
        "span",
        { style: { display: "inline-flex", alignItems: "center", justifyContent: "center" }, "aria-hidden": "true" },
        react.createElement(
          "svg",
          {
            width: 18,
            height: 18,
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            strokeWidth: 1.8,
            strokeLinecap: "round",
            strokeLinejoin: "round"
          },
          react.createElement("path", { d: "M4 6.5A2.5 2.5 0 0 1 6.5 4H19v13H6.5A2.5 2.5 0 0 0 4 19.5z" }),
          react.createElement("path", { d: "M8 8.5h7M8 12h5" })
        )
      );
    }

    /** 插件详情页里的摘要段：只认自己这个包。 */
    function isOwnSubject(subject) {
      if (!subject || typeof subject !== "object") return false;
      const candidates = [subject.pkg && subject.pkg.name, subject.row && subject.row.pkg && subject.row.pkg.name];
      return candidates.some((name) => typeof name === "string" && name === PACKAGE_NAME);
    }

    function MemorySection({ subject }) {
      const mine = isOwnSubject(subject);
      const [state, setState] = react.useState({ status: "idle" });

      react.useEffect(() => {
        if (!mine) {
          setState({ status: "idle" });
          return undefined;
        }
        let alive = true;
        request(API.stats)
          .then((data) => {
            if (alive) setState({ status: "ready", data: data });
          })
          .catch((error) => {
            if (alive) setState({ status: "error", error: String(error && error.message ? error.message : error) });
          });
        return () => {
          alive = false;
        };
      }, [mine]);

      if (!mine) return null;

      const summary =
        state.status === "ready"
          ? `记忆 ${String(state.data.nodes)} · 信念 ${String(state.data.observations)} · 做法 ${String(state.data.procedures)} · 待裁决 ${String(state.data.pending)}`
          : state.status === "error"
            ? `统计读取失败：${state.error}`
            : "读取中…";

      return react.createElement(
        "section",
        { style: { ...s.card, marginTop: "12px" } },
        react.createElement("div", { style: { fontSize: "14px", fontWeight: 600 } }, "NexusMemory 记忆库"),
        react.createElement("div", { style: s.muted }, "侧边栏「记忆」里有可操作的裁决面板；这里只显示统计。"),
        react.createElement("div", { style: s.stats }, react.createElement("span", null, summary)),
        state.status === "ready"
          ? react.createElement("div", { style: s.muted }, `存储：${String(state.data.root)}`)
          : null
      );
    }

    function apply(ctx) {
      try {
        if (!react) return;
        if (!ctx || typeof ctx.slots?.inject !== "function") {
          console.warn("[nexusmemory] 宿主没有 slots 服务，面板未注册");
          return;
        }
        const layout = () => {
          try {
            return typeof ctx.get === "function" ? ctx.get("layout") : ctx.layout;
          } catch {
            return undefined;
          }
        };

        // main 必须先就绪，否则宿主会拒绝选中缺页面的侧边栏行。
        ctx.slots.inject("main", () =>
          ctx.slots.register(
            {
              name: "main",
              key: PANEL_ID,
              inject: () => ({
                presentation: "panel",
                closePanel: () => {
                  const service = layout();
                  if (service && typeof service.selectPanel === "function") service.selectPanel(null);
                }
              })
            },
            MemoryPanel
          )
        );

        ctx.slots.inject("sidebar.panellist", () =>
          ctx.slots.register(
            { name: "sidebar.panellist", id: PANEL_ID, order: 45, label: () => "记忆" },
            MemoryIcon
          )
        );

        ctx.slots.inject("plugins.detail.section", () =>
          ctx.slots.register(
            { name: "plugins.detail.section", id: PANEL_ID, order: 60 },
            MemorySection
          )
        );
      } catch (error) {
        console.error("[nexusmemory] 客户端注册失败（不影响服务端记忆功能）", error);
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
