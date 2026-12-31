import type { TaskBrief } from "./taskBrief";

export type RoadmapStatus = "draft" | "proposed" | "active" | "completed" | "archived";

type RoadmapMetadataValue = string | number | boolean | null;
export type RoadmapMetadata = Record<string, RoadmapMetadataValue>;

interface RoadmapProgress {
  done: number;
  total: number;
  skipped: number;
  ratio: number;
}

type RoadmapStepState =
  | "not_started"
  | "in_progress"
  | "blocked"
  | "done"
  | "skipped";

type RoadmapStepStateOverride = "done" | "skipped";

interface RoadmapProvenance {
  origin: "manual" | "ai_proposal" | "import";
  actor_type: "user" | "agent";
  actor_id: string;
  agent_id: string | null;
  machine_id: string | null;
  at: string;
}

export interface RoadmapDocumentTask extends TaskBrief {
  hydration_key: string;
  title: string;
  description: string | null;
}

export interface RoadmapDocumentStep {
  key: string;
  title: string;
  objective: string | null;
  context: string | null;
  instructions: string | null;
  acceptance_criteria: string[];
  notes: string | null;
  metadata: RoadmapMetadata;
  depends_on: string[];
  tasks: RoadmapDocumentTask[];
}

export interface RoadmapDocumentPhase {
  key: string;
  title: string;
  objective: string | null;
  steps: RoadmapDocumentStep[];
}

export interface RoadmapDocument {
  format: "studio.roadmap/v1";
  title: string;
  objective: string | null;
  context: string | null;
  metadata: RoadmapMetadata;
  phases: RoadmapDocumentPhase[];
  exported_at: string | null;
  revision_no: number | null;
}

export interface RoadmapLinkedTask {
  task_id: string;
  hydration_key: string;
  origin?: string | null;
  /** Titre et statut vivants de la tâche, ajoutés à l'affichage seulement. */
  title?: string;
  status?: string;
}

interface RoadmapTaskProgress {
  completed: number;
  total: number;
}

export interface RoadmapStep extends RoadmapDocumentStep {
  id?: string;
  roadmap_id?: string;
  phase_id?: string;
  position?: number;
  created_at?: string;
  updated_at?: string | null;
  version?: number;
  criteria_checked?: number[];
  linked_tasks?: RoadmapLinkedTask[];
  state_override?: RoadmapStepStateOverride | null;
  state_override_reason?: string | null;
  state?: RoadmapStepState;
  available?: boolean;
  waiting_on?: string[];
  task_progress?: RoadmapTaskProgress;
  provenance?: RoadmapProvenance;
}

export interface RoadmapPhase extends Omit<RoadmapDocumentPhase, "steps"> {
  id?: string;
  roadmap_id?: string;
  position?: number;
  created_at?: string;
  updated_at?: string | null;
  version?: number;
  progress?: RoadmapProgress;
  steps?: RoadmapStep[];
}

export interface Roadmap {
  id: string;
  project_id: string;
  title: string;
  objective: string | null;
  status: RoadmapStatus;
  revision_no: number;
  approved_revision_no: number | null;
  context: string | null;
  metadata: RoadmapMetadata;
  /** Optional user the plan is attributed to; opens and closes no right. */
  assignee_user_id?: string | null;
  created_at?: string;
  updated_at?: string | null;
  version?: number;
  progress?: RoadmapProgress;
  current_step_key?: string | null;
  provenance?: RoadmapProvenance;
  phases?: RoadmapPhase[];
}

export type RoadmapReviewDecision = "approve" | "request_changes" | "reject";

/** Lifecycle transitions outside the review flow; `reopen` requires a comment. */
export type RoadmapLifecycleTransition = "activate" | "complete" | "reopen" | "archive";

type RoadmapRevisionKind = "proposal" | "snapshot" | "review";
type RoadmapRevisionStatus =
  | "pending"
  | "approved"
  | "changes_requested"
  | "rejected"
  | "superseded";

export interface RoadmapRevision {
  id: string;
  roadmap_id: string;
  revision_no: number;
  kind: RoadmapRevisionKind;
  status: RoadmapRevisionStatus | null;
  base_revision_no: number | null;
  summary: string | null;
  provenance: RoadmapProvenance;
  reviewed_by_user_id?: string | null;
  reviewed_at?: string | null;
  review_comment?: string | null;
}

export type RoadmapDiffChange = "added" | "removed" | "changed";
type RoadmapDiffScope = "roadmap" | "phase" | "step" | "dependency" | "task_plan";

export interface RoadmapDiffEntry {
  scope: RoadmapDiffScope;
  key: string | null;
  change: RoadmapDiffChange;
  fields: string[];
}

export interface RoadmapDiff {
  base_revision_no: number | null;
  proposal_revision_no: number;
  entries: RoadmapDiffEntry[];
}

/** A pending revision proposal against an active roadmap (Roadmaps P8). */
export interface RoadmapPendingProposal {
  roadmapId: string;
  roadmapVersion: number;
  revision: RoadmapRevision;
  diff: RoadmapDiff;
}

export interface RoadmapListItem {
  id: string;
  title: string;
  status: RoadmapStatus;
  progress?: RoadmapProgress;
  assignee_user_id?: string | null;
}

export interface RoadmapMember {
  id: string;
  name: string;
}

export interface RoadmapDataSource {
  /** Session-local fixture sources set this; the canonical API source leaves it unset. */
  demo?: boolean;
  /** `roadmapId` targets one roadmap of the project (e.g. a proposed one); omitted = the active one. */
  load(projectId: string, roadmapId?: string): Promise<Roadmap | null>;
  /** Every roadmap of the project, for the switcher; absent on single-roadmap sources. */
  listRoadmaps?(projectId: string): Promise<RoadmapListItem[]>;
  replaceDocument(projectId: string, document: RoadmapDocument): Promise<Roadmap>;
  reviewProposal(
    projectId: string,
    decision: RoadmapReviewDecision,
    comment?: string,
    roadmapId?: string,
  ): Promise<Roadmap | null>;
  /** Pending revision proposal on `roadmapId` (default: the active roadmap) when that roadmap is active (P8). */
  loadPendingProposal(projectId: string, roadmapId?: string): Promise<RoadmapPendingProposal | null>;
  reviewProposalRevision(
    projectId: string,
    revisionNo: number,
    decision: RoadmapReviewDecision,
    comment?: string,
    roadmapId?: string,
  ): Promise<Roadmap | null>;
  /** Attribute the plan, or clear it with `null`; guarded by `roadmap.version`. */
  assignRoadmap?(roadmap: Roadmap, userId: string | null): Promise<Roadmap>;
  /** Replace the checked criteria of one step; guarded by the step version. */
  setStepCriteria?(roadmap: Roadmap, step: RoadmapStep, checked: number[]): Promise<Roadmap>;
  /** Apply a lifecycle transition guarded by `roadmap.version` (409 version_conflict when stale). */
  transitionRoadmap(
    roadmap: Roadmap,
    transition: RoadmapLifecycleTransition,
    comment?: string,
  ): Promise<Roadmap>;
}
