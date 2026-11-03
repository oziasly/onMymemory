/**
 * 工作区 → 项目 id 的推导（纯函数，无 I/O）。
 *
 * 为什么要这一层：DSH 会话头里有 `cwd`（例如
 * `/home/oziasly/Documents/my-new-project`），而记忆里的项目平面是
 * `projects/<pid>/`。多数情况下把目录名规范化就是 id；少数情况目录名与既有
 * 项目 id 不一致（本仓库目录叫 `onMymemory`，平面却是 `nexusmemory`），
 * 这时用一张显式映射表兜住，而不是让系统去猜。
 */

import { canonicalProjectId } from "./scope.js";

/** 取路径最后一段；容忍 Windows 分隔符与结尾斜杠。 */
export function workspaceBasename(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/);
  const last = parts[parts.length - 1];
  return last && last.length > 0 ? last : null;
}

/**
 * 推导项目 id。
 *
 * @param cwd 会话的工作目录
 * @param map 可选的 `目录名 → 项目 id` 覆盖表（大小写不敏感）
 */
export function deriveProjectId(
  cwd: string | null | undefined,
  map?: Record<string, string>
): string | null {
  const base = workspaceBasename(cwd);
  if (!base) return null;
  if (map) {
    const key = base.toLowerCase();
    for (const [pattern, pid] of Object.entries(map)) {
      if (pattern.toLowerCase() === key) return canonicalProjectId(pid);
    }
  }
  return canonicalProjectId(base);
}
