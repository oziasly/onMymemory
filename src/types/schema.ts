export type OkfNodeType =
  | "concept"
  | "claim"
  | "project"
  | "hub"
  | "file"
  | "decision"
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
  created_at: string;
  updated_at: string;
};

export type OkfNode = {
  metadata: OkfMetadata;
  content: string;
  filePath?: string;
};

export type SearchCandidate = {
  id: string;
  name: string;
  type: OkfNodeType;
  score: number;
  reason: string;
  confidence?: number;
  source_type?: string;
  raw_source_count?: number;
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
  raw_source_count?: number;
  evidence_count?: number;
};

export type ActivationFeedbackResult = {
  applied: boolean;
  edges_updated: number;
  edges_strengthened: number;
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
  pruned_nodes: number;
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
