export type CreateNodeOp = {
  op: 'create';
  type: string;
  name: string;
  properties?: Record<string, unknown>;
  summary?: string;
  confidence?: number;
};

export type UpdateNodeOp = {
  op: 'update';
  node_id: string;
  expected_version?: number;
  set?: Record<string, unknown>;
  unset?: string[];
  name?: string;
  summary?: string;
  confidence?: number;
};

export type DeleteNodeOp = {
  op: 'delete';
  node_id: string;
  expected_version?: number;
};

export type UnarchiveNodeOp = {
  op: 'unarchive';
  node_id: string;
  expected_version?: number;
  confidence?: number;
};

export type MutationOp = CreateNodeOp | UpdateNodeOp | DeleteNodeOp | UnarchiveNodeOp;

export type CreateLinkOp = {
  op: 'create';
  source_id: string;
  predicate: string;
  target_id: string;
  properties?: Record<string, unknown>;
  confidence?: number;
};

export type UpdateLinkOp = {
  op: 'update';
  edge_id?: string;
  source_id?: string;
  predicate?: string;
  target_id?: string;
  set?: Record<string, unknown>;
  confidence?: number;
};

export type DeleteLinkOp = {
  op: 'delete';
  edge_id?: string;
  source_id?: string;
  predicate?: string;
  target_id?: string;
};

export type LinkOp = CreateLinkOp | UpdateLinkOp | DeleteLinkOp;

export interface QueryParams {
  node_id?: string;
  node_name?: string;
  node_type?: string;
  traverse?: {
    from: string;
    predicates?: string[];
    direction: 'outgoing' | 'incoming' | 'both';
    depth: number;
  };
  include_archived?: boolean;
  limit?: number;
}

export interface MutationResult {
  op: string;
  node_id: string;
  version: number;
  /** True if a `create` was auto-converted to an update on a matching node. */
  auto_merged?: boolean;
  /** Why the dedup matched — only set when auto_merged is true. */
  matched_by?: 'exact';
  /** The name requested by the caller (differs from canonical node name when auto-merged). */
  requested_name?: string;
}

export interface MutationAttribution {
  source_agent?: string | null;
  role?: string | null;
  task_id?: string | null;
}

export type HandoffStatus = 'in_progress' | 'handoff' | 'review' | 'completed' | 'failed';

export interface TaskHandoff {
  id: string;
  task_id: string;
  namespace: string;
  from_agent: string;
  from_role: string | null;
  to_role: string | null;
  status: HandoffStatus;
  summary: string;
  artifacts: unknown[];
  open_issues: unknown[];
  created_at: string;
}

export interface LinkResult {
  op: string;
  edge_id: string;
}
