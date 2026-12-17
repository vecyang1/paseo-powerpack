/**
 * Agent-tool front door for `manage_session_lineage` (T-156): which session to inspect, and how
 * much of the answer an agent needs. Pure, so the two rules below are tested without a daemon.
 */

export interface LineageToolInput {
  agentId?: string;
  workspaceId?: string;
}

export interface LineageCaller {
  id: string;
  workspaceId?: string | null;
}

/**
 * The target the handler resolves. An explicit `agentId` is looked up on its own: filling in the
 * caller's workspace made every session in another workspace fail the handler's workspace match,
 * so the tool silently answered about the caller instead (measured 2026-11-18).
 */
export function lineageToolTarget(input: LineageToolInput, caller: LineageCaller): { agentId: string; workspaceId?: string } {
  const agentId = input.agentId?.trim();
  const workspaceId = input.workspaceId?.trim() || undefined;
  if (agentId) return workspaceId ? { agentId, workspaceId } : { agentId };
  const fallbackWs = workspaceId ?? (caller.workspaceId ? String(caller.workspaceId) : undefined);
  return fallbackWs ? { agentId: caller.id, workspaceId: fallbackWs } : { agentId: caller.id };
}

/**
 * `directory` holds up to 260 sessions for the lineage bar's mention picker; an agent asking
 * "who started me, whom did I start" needs parent, children, siblings and colleagues. Dropping
 * it took one answer from 187 KB to a few KB. The count stays so nothing looks missing.
 */
export function compactLineageForAgent<T extends Record<string, unknown>>(result: T): Omit<T, "directory"> & { directoryCount: number } {
  const { directory, ...rest } = result as T & { directory?: unknown };
  return { ...rest, directoryCount: Array.isArray(directory) ? directory.length : 0 } as Omit<T, "directory"> & {
    directoryCount: number;
  };
}
