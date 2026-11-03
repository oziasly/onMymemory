import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import { currentTempRoot } from "./test-utils.js";
import "./test-utils.js";
import { readSessionLogs, readSessionLog, successfulCommandRuns } from "../src/core/session-log.js";
import { findProcedureCandidates, raiseProcedureProposals } from "../src/core/procedure-lint.js";
import { openDatabase, initDb } from "../src/storage/sqlite.js";
import { listProposals, decideProposal } from "../src/core/proposals.js";
import { readOkfNode } from "../src/core/okf.js";

function freshDb() {
  const db = openDatabase();
  initDb(db);
  return db;
}

/** 造一份"多帧 zstd + JSONL"的会话日志（DSH 每追加一个事件就是一个 frame）。 */
function writeSession(root: string, workspace: string, session: string, events: unknown[]): string {
  const dir = path.join(root, workspace, session);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.v3.jsonl.zstd");
  const frames = events.map((event) => zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)));
  fs.writeFileSync(file, Buffer.concat(frames));
  return file;
}

const sessionEvents = [
  { type: "session", seq: 0, version: 3, id: "session-test-1", cwd: "/home/user/proj", createdAt: 1 },
  { type: "session/title", seq: 1, data: { title: "重建索引" } },
  { type: "user/message", seq: 2, data: { content: [{ type: "text", text: "以后都用 pnpm 安装依赖。" }] } },
  { type: "tool/call", seq: 3, data: { callId: "c1", name: "bash", arguments: JSON.stringify({ command: "npm run build" }) } },
  { type: "tool/result", seq: 4, data: { message: { source: { callId: "c1" }, content: [{ type: "tool-result", isError: false, content: [] }] } } },
  { type: "tool/call", seq: 5, data: { callId: "c2", name: "bash", arguments: JSON.stringify({ command: "npm test" }) } },
  { type: "tool/result", seq: 6, data: { message: { source: { callId: "c2" }, content: [{ type: "tool-result", isError: false, content: [] }] } } },
  { type: "tool/call", seq: 7, data: { callId: "c3", name: "bash", arguments: JSON.stringify({ command: "npm run validate-index" }) } },
  { type: "tool/result", seq: 8, data: { message: { source: { callId: "c3" }, content: [{ type: "tool-result", isError: false, content: [] }] } } }
];

describe("session log reader", () => {
  let root: string;
  beforeEach(() => {
    root = path.join(currentTempRoot(), "sessions");
    fs.mkdirSync(root, { recursive: true });
  });

  it("能解码多帧 zstd（每追加一个事件就是一个 frame）", () => {
    const file = writeSession(root, "ws", "s1", sessionEvents);
    const log = readSessionLog(file);
    // 关键回归：Node 自带的 zstdDecompressSync 只解第一帧，会只剩 session 头
    expect(log.messages).toHaveLength(1);
    expect(log.commands).toHaveLength(3);
    expect(log.title).toBe("重建索引");
    expect(log.cwd).toBe("/home/user/proj");
  });

  it("工具失败会截断成功序列", () => {
    const events = [
      ...sessionEvents.slice(0, 6),
      { type: "tool/call", seq: 9, data: { callId: "c9", name: "bash", arguments: JSON.stringify({ command: "false" }) } },
      { type: "tool/result", seq: 10, data: { message: { source: { callId: "c9" }, content: [{ type: "tool-result", isError: true, content: [] }] } } }
    ];
    const file = writeSession(root, "ws", "s2", events);
    const log = readSessionLog(file);
    const runs = successfulCommandRuns(log, 2);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(["npm run build", "npm test"]);
  });

  it("listSessionLogs 能遍历 workspace/session 两层目录", () => {
    writeSession(root, "ws", "s1", sessionEvents);
    writeSession(root, "ws", "s2", sessionEvents);
    expect(readSessionLogs({ root })).toHaveLength(2);
  });
});

describe("procedure lint", () => {
  let root: string;
  beforeEach(() => {
    root = path.join(currentTempRoot(), "sessions");
    fs.mkdirSync(root, { recursive: true });
  });

  it("从成功序列生成 process 提议，幂等", () => {
    writeSession(root, "ws", "s1", sessionEvents);
    const db = freshDb();

    const first = raiseProcedureProposals(db, { sessionsDir: root, minSteps: 3 });
    expect(first.raised).toBe(1);
    expect(first.candidates[0]?.steps).toHaveLength(3);

    const second = raiseProcedureProposals(db, { sessionsDir: root, minSteps: 3 });
    expect(second.raised).toBe(0);
    db.close();
  });

  it("批准后落地为 procedure 节点，步骤与来源都在", () => {
    writeSession(root, "ws", "s1", sessionEvents);
    const db = freshDb();
    raiseProcedureProposals(db, { sessionsDir: root, minSteps: 3 });
    const [proposal] = listProposals("pending", db).filter((p) => p.type === "form_procedure");
    expect(proposal).toBeDefined();

    decideProposal(proposal!.id, "approve_procedure", db);

    const procedure = (db.prepare("SELECT id FROM nodes WHERE type = 'procedure'").get() as { id: string }).id;
    const node = readOkfNode(procedure);
    expect(node.metadata.steps).toEqual(["npm run build", "npm test", "npm run validate-index"]);
    expect(node.metadata.name).toContain("重建索引");
    expect(node.metadata.success_count).toBe(1);
    db.close();
  });

  it("候选数受 minSteps 约束", () => {
    writeSession(root, "ws", "s1", sessionEvents);
    const db = freshDb();
    expect(findProcedureCandidates({ sessionsDir: root, minSteps: 4 })).toHaveLength(0);
    expect(findProcedureCandidates({ sessionsDir: root, minSteps: 3 })).toHaveLength(1);
    db.close();
  });
});
