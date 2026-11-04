/**
 * DSH 会话日志读取器（历史回填与过程提炼共用）。
 *
 * 日志在 `~/.dsh/sessions/<workspace>/<session>/session.v3.jsonl.zstd`
 * （也有 v4），zstd 压缩的 JSONL；Node 22.15+ 自带 `zlib.zstdDecompressSync`，
 * 所以这里零第三方依赖。
 *
 * 只抽取两类东西：
 * - `user/message` 的纯文本 —— 历史回填的输入；
 * - `tool/call` 的命令 + 对应 `tool/result` 的 isError —— 过程提炼的证据。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

export type LoggedCommand = {
  name: string;
  command: string;
  ok: boolean;
  turn?: number;
  step?: number;
};

export type LoggedMessage = {
  text: string;
  turn?: number;
  step?: number;
};

export type SessionLog = {
  path: string;
  id: string;
  cwd: string | null;
  title: string | null;
  version: number;
  createdAt: number | null;
  messages: LoggedMessage[];
  commands: LoggedCommand[];
};

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Node <22.15 没有 zlib zstd API；这里在入口给出可执行的错误，
 * 而不是让 `readSessionLogs` 的 per-file catch 静默返回空数组。
 */
export function assertZstdSupport(): void {
  if (typeof zlib.zstdDecompressSync !== "function" || typeof zlib.createZstdDecompress !== "function") {
    throw new Error(
      `NexusMemory 的会话日志需要 Node.js >=22.15（zlib zstd），当前是 ${process.version}；请升级 Node 或改用回填以外的方式。`
    );
  }
}

/**
 * 解压"追加写"的 zstd 文件。
 *
 * DSH 每追加一个事件就写一个独立 zstd frame，而 Node 的
 * `zstdDecompressSync` / 流式解码**只解第一帧**——一份 5MB 的会话日志因此只
 * 剩下一条 session 头（实测：1 行 vs 14738 行）。这里按 magic 切分逐帧解，
 * 万一 magic 恰好出现在压缩数据里，用"从该偏移解到文件末尾、流式只取一帧"
 * 兜底，保证不丢事件。
 */
export function decompressAllFrames(buffer: Buffer): string {
  assertZstdSupport();
  const starts: number[] = [];
  for (let i = 0; i <= buffer.length - 4; i += 1) {
    if (
      buffer[i] === ZSTD_MAGIC[0] &&
      buffer[i + 1] === ZSTD_MAGIC[1] &&
      buffer[i + 2] === ZSTD_MAGIC[2] &&
      buffer[i + 3] === ZSTD_MAGIC[3]
    ) {
      starts.push(i);
    }
  }
  if (starts.length === 0) return zlib.zstdDecompressSync(buffer).toString("utf8");
  if (starts[0] !== 0) starts.unshift(0);

  const parts: string[] = [];
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]!;
    const slice = starts[index + 1] !== undefined ? buffer.subarray(start, starts[index + 1]) : buffer.subarray(start);
    try {
      parts.push(zlib.zstdDecompressSync(slice).toString("utf8"));
    } catch {
      // 兜底：从该偏移解码（流式只取一帧并结束），至少保住这一帧。
      try {
        const decompressor = zlib.createZstdDecompress();
        const chunks: Buffer[] = [];
        decompressor.on("data", (chunk: Buffer) => chunks.push(chunk));
        decompressor.end(buffer.subarray(start));
        parts.push(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // 彻底坏的帧跳过。
      }
    }
  }
  return parts.join("");
}

/** 会话日志根目录；测试与非默认部署可用 `NEXUS_SESSIONS_ROOT` 覆盖。 */
export function sessionsRoot(): string {
  return process.env.NEXUS_SESSIONS_ROOT ?? path.join(os.homedir(), ".dsh", "sessions");
}

/** 列出全部会话日志文件（递归两层：<workspace>/<session>/<file>）。 */
export function listSessionLogs(root = sessionsRoot()): string[] {
  const found: string[] = [];
  let workspaces: string[];
  try {
    workspaces = fs.readdirSync(root);
  } catch {
    return found;
  }
  for (const workspace of workspaces) {
    const workspacePath = path.join(root, workspace);
    try {
      if (!fs.statSync(workspacePath).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const session of fs.readdirSync(workspacePath)) {
      const sessionPath = path.join(workspacePath, session);
      try {
        if (!fs.statSync(sessionPath).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const file of fs.readdirSync(sessionPath)) {
        if (file.endsWith(".zstd")) found.push(path.join(sessionPath, file));
      }
    }
  }
  return found.sort();
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type?: string; text?: string } => Boolean(part) && typeof part === "object")
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
}

/** `tool/result` 里的 isError 藏在 tool-result 分部上，层级可能不同，逐层找。 */
function findToolError(node: unknown): boolean | null {
  if (!node || typeof node !== "object") return null;
  const record = node as Record<string, unknown>;
  if (typeof record.isError === "boolean") return record.isError;
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const nested = findToolError(item);
        if (nested !== null) return nested;
      }
    } else if (value && typeof value === "object") {
      const nested = findToolError(value);
      if (nested !== null) return nested;
    }
  }
  return null;
}

/** 解析一份会话日志。任何单行损坏都跳过，不让整份日志失败。 */
export function readSessionLog(filePath: string): SessionLog {
  const raw = decompressAllFrames(fs.readFileSync(filePath));
  const log: SessionLog = {
    path: filePath,
    id: path.basename(path.dirname(filePath)),
    cwd: null,
    title: null,
    version: 0,
    createdAt: null,
    messages: [],
    commands: []
  };

  const callInfo = new Map<string, { name: string; command: string; turn?: number; step?: number }>();
  const errors = new Map<string, boolean>();

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(event.type ?? "");
    const data = (event.data ?? {}) as Record<string, unknown>;

    if (type === "session") {
      log.version = Number(event.version ?? data.version ?? 0) || 0;
      log.id = String(event.id ?? data.id ?? log.id);
      log.cwd = typeof event.cwd === "string" ? event.cwd : typeof data.cwd === "string" ? data.cwd : null;
      log.createdAt = Number(event.createdAt ?? data.createdAt ?? 0) || null;
      continue;
    }
    if (type === "session/title") {
      const title = data.title ?? (data as { text?: string }).text;
      if (typeof title === "string") log.title = title;
      continue;
    }
    if (type === "user/message") {
      const text = extractText(data.content ?? data.message);
      if (text) {
        log.messages.push({
          text,
          turn: typeof data.turn === "number" ? data.turn : undefined,
          step: typeof data.step === "number" ? data.step : undefined
        });
      }
      continue;
    }
    if (type === "tool/call") {
      const callId = String(data.callId ?? "");
      const name = String(data.name ?? "");
      let args: Record<string, unknown> = {};
      try {
        args = typeof data.arguments === "string" ? (JSON.parse(data.arguments) as Record<string, unknown>) : ((data.arguments ?? {}) as Record<string, unknown>);
      } catch {
        args = {};
      }
      const command = typeof args.command === "string" ? args.command : "";
      if (callId && command) {
        callInfo.set(callId, {
          name,
          command,
          turn: typeof data.turn === "number" ? data.turn : undefined,
          step: typeof data.step === "number" ? data.step : undefined
        });
      }
      continue;
    }
    if (type === "tool/result") {
      const message = (data.message ?? {}) as Record<string, unknown>;
      const source = (message.source ?? {}) as Record<string, unknown>;
      const callId = String(source.callId ?? data.callId ?? "");
      const isError = findToolError(message);
      if (callId && isError !== null) errors.set(callId, isError);
    }
  }

  for (const [callId, info] of callInfo) {
    log.commands.push({ ...info, ok: !(errors.get(callId) ?? false) });
  }

  return log;
}

/** 读取全部日志；`limit` 限制份数（按文件修改时间从新到旧）。 */
export function readSessionLogs(options: { root?: string; limit?: number } = {}): SessionLog[] {
  assertZstdSupport();
  const files = listSessionLogs(options.root);
  const withTime = files.map((file) => {
    let mtime = 0;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      mtime = 0;
    }
    return { file, mtime };
  });
  withMtimeSorted(withTime);
  const selected = options.limit ? withTime.slice(0, options.limit) : withTime;
  const logs: SessionLog[] = [];
  for (const entry of selected) {
    try {
      logs.push(readSessionLog(entry.file));
    } catch {
      // 损坏或版本不兼容：跳过这一份，不阻塞其余。
    }
  }
  return logs;
}

function withMtimeSorted(entries: Array<{ file: string; mtime: number }>): void {
  entries.sort((a, b) => b.mtime - a.mtime);
}

/** 从一份日志里挑出"可固化的成功命令序列"（连续、无失败、至少 minSteps 条）。 */
export function successfulCommandRuns(log: SessionLog, minSteps = 3): string[][] {
  const runs: string[][] = [];
  let current: string[] = [];
  for (const command of log.commands) {
    if (command.ok) {
      const normalized = command.command.replace(/\s+/g, " ").trim();
      if (normalized) current.push(normalized);
    } else {
      if (current.length >= minSteps) runs.push(current);
      current = [];
    }
  }
  if (current.length >= minSteps) runs.push(current);
  // 只保留去重后仍有 minSteps 条的序列
  return runs
    .map((run) => [...new Set(run)])
    .filter((run) => run.length >= minSteps)
    .map((run) => run.slice(0, 8));
}
