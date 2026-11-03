/**
 * NexusMemory 的浏览器半：在 DSH「插件」页里为本插件那一条加一段内容。
 *
 * 依据官方文档（不是猜的）：
 * - `docs/cookbook/adding-a-settings-card.md` §4：插件对某个 bundle / row 有话要说时，
 *   注册进 `plugins.detail.actions` / `plugins.detail.badge` / `plugins.detail.section`，
 *   每个 entry 都用页面自己的 subject 渲染：`{ kind: 'bundle', pkg }` /
 *   `{ kind: 'row', pkg, row }` / `{ kind: 'item', id }`；与自己无关时返回 null。
 * - `reference/subsystems/slots.md`：`ctx.slots.inject(key, cb)` + `ctx.slots.register()`；
 *   组件**拿不到 ctx**，运行时数据走注册项的 `inject` factory 或组件自己取。
 *
 * 为什么不用 `settings.plugin.item`：那是配置表单槽，要求 Host 半先用
 * `ctx.settings.installSection()` 注册命名空间，两半按命名空间配对；而且本宿主
 * 版本里根本没有这个槽（实测 0 处声明）。注册到未声明的槽会让插件激活失败。
 *
 * 这个文件是 DSH 客户端模块系统的 lazy-CJS 工厂格式，宿主直接注入页面，
 * 不经打包步骤，所以只能用 `require()` 拿到 react。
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
      console.error("[nexusmemory] react 不可用，插件页内容不会渲染", error);
    }

    const inject = ["slots"];
    const PACKAGE_NAME = "nexusmemory-dsh";
    const STATS_PATH = "/nexus/stats";
    const PANEL_PATH = "/nexus/report";

    const styles = {
      section: {
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "14px 16px",
        marginTop: "12px",
        border: "1px solid rgba(128,128,128,.35)",
        borderRadius: "10px"
      },
      title: { fontSize: "14px", fontWeight: 600 },
      desc: { fontSize: "12.5px", lineHeight: 1.65, opacity: 0.72 },
      stats: { fontSize: "13px", fontVariantNumeric: "tabular-nums" },
      row: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" },
      button: {
        font: "inherit",
        fontSize: "13px",
        padding: "5px 14px",
        borderRadius: "7px",
        border: "1px solid rgba(128,128,128,.45)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer"
      },
      hint: { fontSize: "12px", opacity: 0.6 }
    };

    /** 只认自己这一个包：subject 可能是 bundle / row / item 三种形状。 */
    function isOwnSubject(subject) {
      if (!subject || typeof subject !== "object") return false;
      const candidates = [subject.pkg?.name, subject.row?.pkg?.name, subject.row?.pkg];
      return candidates.some((name) => typeof name === "string" && name === PACKAGE_NAME);
    }

    function MemorySection({ subject }) {
      const mine = isOwnSubject(subject);
      // hooks 必须无条件调用，所以先取数据、再决定是否渲染。
      const [state, setState] = react.useState({ status: "idle" });

      react.useEffect(() => {
        if (!mine) {
          setState({ status: "idle" });
          return undefined;
        }
        let alive = true;
        setState({ status: "loading" });
        fetch(STATS_PATH, { headers: { accept: "application/json" } })
          .then((response) => {
            if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
            return response.json();
          })
          .then((data) => {
            if (alive) setState({ status: "ready", data });
          })
          .catch((error) => {
            if (alive) setState({ status: "error", error: String(error?.message ?? error) });
          });
        return () => {
          alive = false;
        };
      }, [mine]);

      if (!mine) return null;

      const summary =
        state.status === "ready"
          ? `节点 ${String(state.data.nodes)} · 观察 ${String(state.data.observations)} · 过程 ${String(state.data.procedures)} · 待裁决 ${String(state.data.pending)}`
          : state.status === "error"
            ? `统计读取失败：${state.error}`
            : "读取中…";

      const openPanel = () => window.open(PANEL_PATH, "_blank", "noopener");

      return react.createElement(
        "section",
        { style: styles.section },
        react.createElement("div", { style: styles.title }, "NexusMemory 记忆库"),
        react.createElement(
          "div",
          { style: styles.desc },
          "本地优先：每轮按当前工作区注入相关记忆；你说过的约定会被自动捕获；新证据会让旧信念变『待复核』，冲突交给人裁决。"
        ),
        react.createElement("div", { style: styles.stats }, summary),
        react.createElement(
          "div",
          { style: styles.row },
          react.createElement("button", { type: "button", style: styles.button, onClick: openPanel }, "打开面板"),
          state.status === "ready"
            ? react.createElement("span", { style: styles.hint }, `存储：${String(state.data.root)}`)
            : null
        )
      );
    }

    function apply(ctx) {
      try {
        if (!react) return;
        if (!ctx || typeof ctx.slots?.inject !== "function") {
          console.warn("[nexusmemory] 宿主没有 slots 服务，插件页内容未注册");
          return;
        }
        // inject 会等槽位出现（插件页由 plugin-manager 拥有），槽位折叠时自动移除。
        ctx.slots.inject("plugins.detail.section", () =>
          ctx.slots.register(
            {
              name: "plugins.detail.section",
              id: "nexusmemory",
              order: 60
            },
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
