/**
 * NexusMemory 的浏览器半：在 DSH 设置 →「插件」里放一张卡片。
 *
 * 为什么需要它：服务端插件只能在进程里干活，看不到也点不到；面板要么是一个
 * 服务器上的文件（远端浏览器打不开），要么挂到宿主自己的 web 服务器上（我们做了
 * /nexus/report），但用户得先知道这个 URL。这张卡片就是那个入口。
 *
 * 这个文件是 DSH 的客户端 bundle 格式（`window.__ModuleLoader__.load`），
 * 由宿主直接注入页面，不经打包步骤，所以只用 `require("react")` 里的东西。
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
      console.error("[nexusmemory] react 不可用，卡片不会渲染", error);
    }

    const inject = ["slots"];
    const PANEL_PATH = "/nexus/report";
    const STATS_PATH = "/nexus/stats";

    const style = {
      card: { display: "flex", flexDirection: "column", gap: "8px", padding: "12px 14px" },
      title: { fontSize: "14px", fontWeight: 600 },
      desc: { fontSize: "12px", lineHeight: 1.6, opacity: 0.7 },
      stats: { fontSize: "13px", fontVariantNumeric: "tabular-nums" },
      row: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" },
      button: {
        font: "inherit",
        fontSize: "13px",
        padding: "4px 12px",
        borderRadius: "6px",
        border: "1px solid rgba(128,128,128,.45)",
        background: "transparent",
        color: "inherit",
        cursor: "pointer"
      },
      hint: { fontSize: "12px", opacity: 0.6 }
    };

    function useStats() {
      const [state, setState] = react.useState({ status: "loading" });
      react.useEffect(() => {
        let alive = true;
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
      }, []);
      return state;
    }

    function MemoryCard() {
      const state = useStats();
      const openPanel = () => window.open(PANEL_PATH, "_blank", "noopener");

      const summary =
        state.status === "ready"
          ? `节点 ${String(state.data.nodes)} · 观察 ${String(state.data.observations)} · 待裁决 ${String(state.data.pending)}`
          : state.status === "error"
            ? `统计读取失败：${state.error}`
            : "读取中…";

      return react.createElement(
        "div",
        { style: style.card },
        react.createElement("div", { style: style.title }, "NexusMemory 记忆库"),
        react.createElement(
          "div",
          { style: style.desc },
          "本地优先的长期记忆：每轮按当前工作区注入相关记忆，你说过的约定会被自动捕获，冲突与新证据交给人裁决。"
        ),
        react.createElement("div", { style: style.stats }, summary),
        react.createElement(
          "div",
          { style: style.row },
          react.createElement("button", { type: "button", style: style.button, onClick: openPanel }, "打开面板"),
          state.status === "ready"
            ? react.createElement(
                "span",
                { style: style.hint },
                `存储：${String(state.data.root)}`
              )
            : null
        )
      );
    }

    function apply(ctx) {
      try {
        if (!react) return;
        if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") {
          console.warn("[nexusmemory] 宿主没有 slots 服务，设置卡片未注册");
          return;
        }
        ctx.slots.inject("settings.plugin.item", () =>
          ctx.slots.register(
            {
              name: "settings.plugin.item",
              key: "nexusmemory",
              order: 60,
              inject: () => ({})
            },
            MemoryCard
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
