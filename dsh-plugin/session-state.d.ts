export const DEFAULT_MAX_HISTORY_MESSAGES: number;
export const DEFAULT_MAX_QUERY_CHARS: number;
export const DEFAULT_MAX_SESSIONS: number;

export type SessionScope = {
  scope?: string;
  projectId?: string;
};

export type MemoryBlock = {
  text: string;
  hash: string;
  tokens: number;
  nodeIds?: string[];
  omitted?: number;
};

export type SessionMessage = {
  role: "user" | "assistant";
  text: string;
  at: number;
};

export type SessionEntry = {
  history: SessionMessage[];
  block: MemoryBlock;
  scope?: SessionScope;
  busy: boolean;
  queued: string | null;
};

export class SessionState {
  constructor(options?: {
    maxSessions?: number;
    maxHistoryMessages?: number;
    maxQueryChars?: number;
  });
  ensure(key: string): SessionEntry;
  has(key: string): boolean;
  appendMessage(key: string, role: "user" | "assistant", text: unknown): void;
  buildQuery(key: string, currentText: unknown): string;
  getScope(key: string): SessionScope | undefined;
  setScope(key: string, scope: SessionScope | undefined): void;
  getBlock(key: string): MemoryBlock;
  getText(key: string): string;
  setBlock(key: string, block: MemoryBlock | undefined): void;
  clearHistory(key: string): void;
  remove(key: string): void;
  clear(): void;
  size(): number;
  prune(): void;
}

export function attachAgentMemorySection(
  agent: {
    id?: unknown;
    ctx?: { systemPrompt?: { section?: (section: any) => any } };
  },
  getText: (agentId: string) => string,
  options?: { name?: string; order?: number }
): (() => void) | null;

export function sessionIdOf(session: unknown): string;
