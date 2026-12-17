/**
 * `finder.manage_child_sessions`: real Paseo archive for the sessions a session started
 * (sidebar sub-sessions, colleagues, race contenders). The soft "clear from sidebar" lives in
 * `shared/sidebar-child-sessions.ts` (client-side only); this RPC is the explicit archive.
 *
 * Safety contract (enforced in `server/child-session-actions-handlers.ts`, pinned by
 * `test/child-session-actions.test.ts`):
 * - A child in its parent's workspace is archived as an agent only. The parent workspace is
 *   never archived by this RPC.
 * - A child alone in its own workspace archives that workspace; one sharing it with other live
 *   sessions archives only the agent.
 * - A workspace is archived only with positive proof it was made for that child: its
 *   `parentWorkspaceId` is the parent's workspace, the child is a race contender, or the workspace
 *   was created within 2 minutes of the child. An unknown workspace (no record, unreadable
 *   `workspaces.json`), one shared with any other live session (internal ones included), or one
 *   that predates the child is never archived; the agent alone is (`modeReason` says why).
 * - Running, waiting-on-permission and already-archived children are skipped. Batch mode also
 *   skips unread errors and unread finished results, `paseo-team-manager` pool members, pinned and
 *   Paseo-worktree workspaces unless opted in.
 * - Batch scope is the named parent(s), or every live parent with `allParents: true`; with
 *   `targetAgentIds` only those ids are evaluated, each checked to be a child in that scope.
 * - `dryRun` never writes and returns the exact plan.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ChildSessionActionSchema = z.enum(["archive_one", "archive_finished", "inspect_children"]);
export type ChildSessionAction = z.infer<typeof ChildSessionActionSchema>;

/** `agent` = `agents.ref(id).archive()`; `workspace` = `workspaces.ref(id).archive()`. */
export const ChildArchiveModeSchema = z.enum(["agent", "workspace"]);
export type ChildArchiveMode = z.infer<typeof ChildArchiveModeSchema>;

export const ChildSkipReasonSchema = z.enum([
  "running",
  "needs_input",
  "error_unread",
  "finished_unread",
  "already_archived",
  "team_member_protected",
  "pinned_protected",
  "worktree_protected",
  "colleague_excluded",
  "race_contender_excluded",
  "not_a_child",
  "is_parent",
  "not_found",
]);
export type ChildSkipReason = z.infer<typeof ChildSkipReasonSchema>;

/**
 * Why an archive takes the mode it does. `workspace` modes: `owned_workspace`. Everything else is
 * agent-only: the session closes, its workspace (and terminals) stay.
 */
export const ChildArchiveModeReasonSchema = z.enum([
  "no_workspace",
  "same_workspace_as_parent",
  "workspace_unknown",
  "worktree_kept",
  "workspace_shared",
  "workspace_not_owned",
  "owned_workspace",
]);
export type ChildArchiveModeReason = z.infer<typeof ChildArchiveModeReasonSchema>;

export const ChildLinkViaSchema = z.enum(["parent-label", "colleague-of", "race-parent"]);

export const ArchivedChildRecordSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  mode: ChildArchiveModeSchema,
  modeReason: ChildArchiveModeReasonSchema.optional(),
  via: ChildLinkViaSchema.nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  /** From the archive call; null in dry run. */
  archivedAt: z.string().nullable(),
  /** Independent read-back of the daemon's records saw it archived (false in dry run). */
  verified: z.boolean(),
});
export type ArchivedChildRecord = z.infer<typeof ArchivedChildRecordSchema>;

export const SkippedChildRecordSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  reason: ChildSkipReasonSchema,
});
export type SkippedChildRecord = z.infer<typeof SkippedChildRecordSchema>;

export const ChildSessionInfoSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  title: z.string(),
  via: ChildLinkViaSchema,
  state: z.enum(["running", "needs_input", "error", "finished", "archived"]),
  sameWorkspaceAsParent: z.boolean(),
  isTeamMember: z.boolean(),
  isRaceContender: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
});
export type ChildSessionInfo = z.infer<typeof ChildSessionInfoSchema>;

export const ManageChildSessionsInputSchema = z.object({
  action: ChildSessionActionSchema,
  parentAgentId: z.string().optional(),
  parentWorkspaceId: z.string().optional(),
  targetAgentId: z.string().optional(),
  targetWorkspaceId: z.string().optional(),
  /**
   * `archive_finished` / `inspect_children` only: evaluate exactly these agent ids (full ids, no
   * prefixes). Each must be a child of the parent scope; others come back as `not_a_child`,
   * `is_parent` or `not_found`. Siblings not listed are never touched.
   */
  targetAgentIds: z.array(z.string()).optional(),
  /**
   * `archive_finished` / `inspect_children` only: scope = every live session's children, for a
   * global (Settings) sweep. Without a parent and without this flag the call is refused.
   */
  allParents: z.boolean().optional(),
  /** Default false for `archive_finished`, true for an explicit `archive_one`. */
  includeTeamMembers: z.boolean().optional(),
  /**
   * A finished result the user has not opened (`requiresAttention` + `attentionReason: finished`).
   * Default false for `archive_finished` (skipped as `finished_unread`), true for `archive_one`.
   */
  includeUnreadFinished: z.boolean().optional(),
  includeColleagues: z.boolean().optional(),
  includeRaceContenders: z.boolean().optional(),
  includePinned: z.boolean().optional(),
  includeWorktrees: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});
export type ManageChildSessionsInput = z.infer<typeof ManageChildSessionsInputSchema>;

export const ManageChildSessionsOutputSchema = z.object({
  ok: z.boolean(),
  action: z.string(),
  dryRun: z.boolean(),
  parentAgentIds: z.array(z.string()),
  parentWorkspaceId: z.string().nullable(),
  archived: z.array(ArchivedChildRecordSchema),
  skipped: z.array(SkippedChildRecordSchema),
  errors: z.array(
    z.object({
      agentId: z.string().optional(),
      workspaceId: z.string().optional(),
      message: z.string(),
    }),
  ),
  /** Every direct child found (filled for all actions; the main payload of `inspect_children`). */
  children: z.array(ChildSessionInfoSchema),
  summary: z.string(),
});
export type ManageChildSessionsOutput = z.infer<typeof ManageChildSessionsOutputSchema>;

export const manageChildSessionsRpc = defineRpc({
  name: "finder.manage_child_sessions",
  input: ManageChildSessionsInputSchema,
  output: ManageChildSessionsOutputSchema,
});
