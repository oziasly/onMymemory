export type OkfNodeType =
  | "concept"
  | "claim"
  | "project"
  | "hub"
  | "file"
  | "decision"
  | "observation"
  | "procedure"
  | "asset/image";

export type RelationType =
  | "part_of"
  | "contradict"
  | "extends"
  | "supports"
  | "succeeds"
  | "illustrates"
  | "illustrated_by"
  | "derived_from"
  | "supersedes"
  | "related_to"
  | string;

export type RawSource = {
  path: string;
  sha256: string;
  locator?: string;
  excerpt_hint?: string;
};

export type OkfEvidence = {
  source: string;
  sha256?: string;
  locator?: string;
};

export type OkfDecayPolicy = {
  policy: "review_after_days" | "none" | string;
  review_after_days?: number;
};

export type OkfConnection = {
  target: string;
  relation: RelationType;
  created_at?: string;
  updated_at?: string;
  last_activated_at?: string | null;
  confidence?: number;
  weight?: number;
  evidence?: OkfEvidence[];
  decay?: OkfDecayPolicy;
};

export type OkfAsset = {
  kind: "image";
  asset_path: string;
  asset_sha256: string;
  description_model?: string;
  description_created_at?: string;
};

export type OkfMetadata = {
  type: OkfNodeType;
  id: string;
  name: string;
  aliases: string[];
  parent_hubs: string[];
  connections: OkfConnection[];
  raw_sources: RawSource[];
  asset?: OkfAsset;
  /** 0-1 node-level confidence. Omitted/undefined means unknown, treated conservatively as 0.5. */
  confidence?: number;
  /** Where this memory came from: raw | conversation | inference | human_confirmed | ... */
  source_type?: string;
  /** Who verified this memory: user | ai | none | ... */
  verified_by?: string;
  verified_at?: string;
  /**
   * 自由文本来源引用（URL、文档路径、配置项、issue 编号…）。
   * 与 `source_type`（来源类别）和 `raw_sources`（已哈希的 raw 文件）不同：
   * 它用于“这条结论从哪来”的人类可读溯源，不参与文件 hash 校验。
   */
  source?: string;
  /** 这条事实被观察到的时间（ISO 8601）；与 created_at / updated_at 区分。 */
  observed_at?: string;
  /** `config` = 长期配置/约定；`state` = 会变化的当前状态，需要频繁刷新。 */
  fact_kind?: "config" | "state";
  /**
   * 观察层（type=observation）专用：
   * - `stale_since`：出现了尚未纳入的证据，信念需要复核；
   * - `refuted_at`：人已判定这条信念不成立（证据全部保留，不删除）。
   */
  stale_since?: string;
  refuted_at?: string;
  /** 过程性记忆（type=procedure）专用。 */
  steps?: string[];
  preconditions?: string[];
  success_count?: number;
  failure_count?: number;
  created_at: string;
  updated_at: string;
};

export type OkfNode = {
  metadata: OkfMetadata;
  content: string;
  filePath?: string;
};

/** 单条检索召回的"证据"：哪一路、第几名、贡献多少分（可审计）。 */
export type SearchPath = {
  arm: "exact" | "alias" | "like" | "fts";
  rank: number;
  score: number;
};

export type SearchCandidate = {
  id: string;
  name: string;
  type: OkfNodeType;
  score: number;
  reason: string;
  /** 命中明细；旧库/旧代码路径可能没有。 */
  per_path?: SearchPath[];
  confidence?: number;
  source_type?: string;
  raw_source_count?: number;
  /** 节点内容更新时间；参与可选的时效软加权。 */
  updated_at?: string;
  /** 时效加权前的 RRF 分（仅启用衰减时出现，便于审计）。 */
  raw_score?: number;
  /** 时效权重，0.5–1（仅启用衰减时出现）。 */
  decay_weight?: number;
};

export type GraphEdge = {
  source: string;
  target: string;
  relation_type: RelationType;
  confidence: number;
  weight: number;
};

export type ContextNode = {
  id: string;
  name: string;
  type: OkfNodeType;
  content: string;
  score: number;
  reason: string;
  confidence?: number;
  source_type?: string;
  verified_by?: string;
  verified_at?: string;
  /** 人类可读的来源引用（URL / 文档路径 / 配置项）。 */
  source?: string;
  /** 事实被观察到的时间；与 created_at 区分。 */
  observed_at?: string;
  /** 配置事实 vs 当前状态。 */
  fact_kind?: "config" | "state";
  raw_source_count?: number;
  evidence_count?: number;
  /** 观察层：出现尚未纳入的证据，召回应提示复核。 */
  stale_since?: string;
  /**
   * 来源有效性（读取时校验 raw_sources 的 sha256，不写库）。
   * 只在 changed/missing/unverified 时渲染提示；ok/none 不占上下文。
   */
  source_summary?: {
    status: "ok" | "changed" | "missing" | "unverified" | "none";
    checked: number;
    changed: string[];
    missing: string[];
    unverified: string[];
  };
};

export type ActivationFeedbackResult = {
  applied: boolean;
  edges_updated: number;
  edges_strengthened: number;
  /**
   * immediate = 已当场写回并提交；queued = 已排队等后台合并（默认）；
   * none = 没有需要回写的内容。
   */
  writeback?: "immediate" | "queued" | "none";
  event_id?: number;
  commit?: { committed: boolean; hash?: string; message: string };
  error?: string;
};

export type ActivatedContext = {
  query: string;
  token_budget: number;
  estimated_tokens: number;
  candidates: SearchCandidate[];
  nodes: ContextNode[];
  edges: GraphEdge[];
  context: string;
  /** 因预算被完全丢弃的节点数。 */
  pruned_nodes: number;
  /** 降级成"索引行"塞进上下文的节点数（正文没进、id 可查）。 */
  degraded_nodes?: number;
  feedback?: ActivationFeedbackResult;
};

export type ActivationEvent = {
  id?: number;
  query: string;
  client?: string;
  session?: string;
  seed_node_ids: string[];
  activated_node_ids: string[];
  token_budget?: number;
  estimated_tokens?: number;
  created_at?: string;
};

export type ProposalStatus = "pending" | "approved" | "rejected" | "applied";

export type Proposal = {
  id: string;
  type: string;
  status: ProposalStatus;
  payload: Record<string, unknown>;
  created_at: string;
  decided_at?: string | null;
};

export type IngestJobStatus =
  | "pending"
  | "analyzing"
  | "analyzed"
  | "writing"
  | "committed"
  | "failed"
  | "needs_review"
  | "skipped";

export type IngestAnalysisNode = {
  type: OkfNodeType;
  id: string;
  name: string;
  summary: string;
  aliases?: string[];
  parent_hubs?: string[];
  connections?: OkfConnection[];
  raw_sources?: RawSource[];
  asset?: OkfAsset;
  confidence?: number;
  source_type?: string;
  verified_by?: string;
};

export type IngestAnalysis = {
  job_id: string;
  raw_file_path: string;
  raw_sha256: string;
  preview: string;
  assets: Array<{
    asset_id: string;
    asset_path: string;
    asset_sha256: string;
    locator?: string;
  }>;
  nodes: IngestAnalysisNode[];
  uncertainties: string[];
  created_at: string;
};
