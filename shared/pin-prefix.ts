export const DEFAULT_PIN_PREFIX = "[pin] ";

export interface PinPrefixSplitResult {
  hasPin: boolean;
  pinPrefix: string;
  rest: string;
}

export interface PinSyncTitleResult {
  changed: boolean;
  nextTitle: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalizes a configured pin prefix so it always contains a non-empty token
 * followed by a single space when separating from a title.
 */
export function normalizePinPrefix(raw?: string | null): string {
  if (typeof raw !== "string") return DEFAULT_PIN_PREFIX;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_PIN_PREFIX;
  return `${trimmed} `;
}

/**
 * Splits a leading `[pin] ` (or configured custom pin prefix) from a workspace title.
 * Also recognizes a leading done marker before `[pin] ` (e.g. `d [pin] Task`) so
 * toggling done or unpinning never leaves a duplicate or stranded `[pin]` token.
 */
export function splitPinPrefix(
  title: string | null | undefined,
  prefix: string = DEFAULT_PIN_PREFIX,
): PinPrefixSplitResult {
  const norm = normalizePinPrefix(prefix);
  const token = norm.trim();
  const trimmed = (title ?? "").trim();
  if (!trimmed) {
    return { hasPin: false, pinPrefix: "", rest: "" };
  }

  const escaped = escapeRegExp(token);
  const leadingRe = new RegExp(`^(${escaped})(?:\\s+(.*))?$`, "i");
  const leadingMatch = trimmed.match(leadingRe);
  if (leadingMatch) {
    return {
      hasPin: true,
      pinPrefix: `${leadingMatch[1]} `,
      rest: (leadingMatch[2] ?? "").trimStart(),
    };
  }

  const afterDoneRe = new RegExp(`^(d(?:\\s+|[-_:]\\s*))(${escaped})(?:\\s+(.*))?$`, "i");
  const afterDoneMatch = trimmed.match(afterDoneRe);
  if (afterDoneMatch) {
    const donePart = afterDoneMatch[1];
    const pinPart = afterDoneMatch[2];
    const tail = (afterDoneMatch[3] ?? "").trimStart();
    return {
      hasPin: true,
      pinPrefix: `${pinPart} `,
      rest: tail ? `${donePart}${tail}` : donePart.trim(),
    };
  }

  return {
    hasPin: false,
    pinPrefix: "",
    rest: trimmed,
  };
}

export function hasPinPrefix(
  title: string | null | undefined,
  prefix: string = DEFAULT_PIN_PREFIX,
): boolean {
  return splitPinPrefix(title, prefix).hasPin;
}

export function applyPinPrefix(
  title: string | null | undefined,
  prefix: string = DEFAULT_PIN_PREFIX,
): string {
  const norm = normalizePinPrefix(prefix);
  const trimmed = (title ?? "").trim();
  if (!trimmed || trimmed === "main") {
    return norm.trim();
  }
  const split = splitPinPrefix(trimmed, norm);
  if (split.hasPin) {
    return trimmed;
  }
  return `${norm}${trimmed}`;
}

export function removePinPrefix(
  title: string | null | undefined,
  prefix: string = DEFAULT_PIN_PREFIX,
): string | null {
  const norm = normalizePinPrefix(prefix);
  const trimmed = (title ?? "").trim();
  if (!trimmed) return null;
  const split = splitPinPrefix(trimmed, norm);
  if (!split.hasPin) {
    return trimmed;
  }
  const rest = split.rest.trim();
  return rest.length > 0 ? rest : null;
}

export interface PinTitleInvariantCheckResult {
  ok: boolean;
  reason?:
    | "missing_pin_prefix_on_pin"
    | "unexpected_pin_prefix_on_unpin"
    | "base_title_mismatch";
  previousBase: string;
  nextBase: string;
}

/**
 * Mathematical safety invariant for `[pin] ` title mutations:
 * Adding or removing the pin prefix MUST preserve the workspace's underlying base title
 * identically (aside from empty/`main` -> bare `[pin]` or bare `[pin]` -> `null`).
 * Any cross-workspace title contamination fails this check before `setTitle` is ever called.
 */
export function assertPinTitleBasePreserved(
  previousTitle: string | null | undefined,
  nextTitle: string | null | undefined,
  pinned: boolean,
  prefix: string = DEFAULT_PIN_PREFIX,
): PinTitleInvariantCheckResult {
  const norm = normalizePinPrefix(prefix);
  const prevSplit = splitPinPrefix(previousTitle, norm);
  const nextSplit = splitPinPrefix(nextTitle, norm);
  const prevRaw = prevSplit.rest.trim();
  const previousBase = prevRaw === "main" ? "" : prevRaw;
  const nextRaw = nextSplit.rest.trim();
  const nextBase = nextRaw === "main" ? "" : nextRaw;

  if (pinned) {
    if (!nextSplit.hasPin) {
      return {
        ok: false,
        reason: "missing_pin_prefix_on_pin",
        previousBase,
        nextBase,
      };
    }
    if (nextBase !== previousBase) {
      return {
        ok: false,
        reason: "base_title_mismatch",
        previousBase,
        nextBase,
      };
    }
    return { ok: true, previousBase, nextBase };
  }

  if (nextSplit.hasPin) {
    return {
      ok: false,
      reason: "unexpected_pin_prefix_on_unpin",
      previousBase,
      nextBase,
    };
  }
  if (nextBase !== previousBase) {
    return {
      ok: false,
      reason: "base_title_mismatch",
      previousBase,
      nextBase,
    };
  }
  return { ok: true, previousBase, nextBase };
}

export interface PinTitleMismatchWorkspaceInput {
  workspaceId: string;
  title: string | null | undefined;
  pinned: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
  primaryAgentTitle?: string | null;
}

export interface PinTitleMismatchCandidate {
  workspaceId: string;
  title: string;
  pinned: boolean;
  primaryAgentTitle: string | null;
  kind: "unpinned_with_pin_prefix" | "duplicate_pin_title" | "duplicate_foreign_title";
  duplicateWithWorkspaceIds: string[];
  suggestedTitle: string | null;
  reason: string;
}

function normalizeComparableTitle(raw: string | null | undefined, prefix: string): string {
  const withoutPin = splitPinPrefix(raw, prefix).rest.trim();
  return withoutPin
    .replace(/^d(?:\s+|[-_:]\s*)/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function titleMatchesPrimaryAgent(
  workspaceTitle: string,
  primaryAgentTitle: string | null | undefined,
  prefix: string,
): boolean {
  const wsNorm = normalizeComparableTitle(workspaceTitle, prefix);
  const agNorm = normalizeComparableTitle(primaryAgentTitle, prefix);
  if (!wsNorm || !agNorm) return false;
  if (wsNorm === agNorm) return true;
  if (wsNorm.length >= 6 && (agNorm.includes(wsNorm) || wsNorm.includes(agNorm))) return true;
  const wsTokens = wsNorm.split(/[\s/:_-]+/).filter((t) => t.length >= 3);
  if (wsTokens.length === 0) return false;
  let hits = 0;
  for (const tok of wsTokens) {
    if (agNorm.includes(tok)) hits += 1;
  }
  return hits / wsTokens.length >= 0.5;
}

function buildSuggestedRestoreTitle(
  primaryAgentTitle: string | null | undefined,
  pinned: boolean,
  prefix: string,
  currentTitle: string,
): string | null {
  const cleanAgent = (primaryAgentTitle ?? "").trim();
  if (!cleanAgent) {
    return pinned ? null : removePinPrefix(currentTitle, prefix);
  }
  const truncated = cleanAgent.length > 80 ? cleanAgent.slice(0, 80).trimEnd() : cleanAgent;
  if (pinned) {
    return applyPinPrefix(truncated, prefix);
  }
  return truncated;
}

/**
 * Audits active workspaces for corrupted/clobbered titles caused by cross-workspace overwrites:
 * 1. Unpinned active workspaces still carrying `[pin] ` prefix.
 * 2. Duplicate `[pin] ` titles across multiple active workspaces where a non-owner's title
 *    disagrees with its own primary agent title.
 * 3. Duplicate non-empty explicit titles across active workspaces where one workspace matches
 *    another's title while contradicting its own primary agent title.
 */
export function detectPinTitleMismatches(
  workspaces: PinTitleMismatchWorkspaceInput[],
  prefix: string = DEFAULT_PIN_PREFIX,
): PinTitleMismatchCandidate[] {
  const norm = normalizePinPrefix(prefix);
  const results: PinTitleMismatchCandidate[] = [];
  const seenWs = new Set<string>();

  const byExactTitle = new Map<string, PinTitleMismatchWorkspaceInput[]>();
  for (const ws of workspaces) {
    const t = (ws.title ?? "").trim();
    if (!t || t.length <= 3) continue;
    const arr = byExactTitle.get(t);
    if (arr) arr.push(ws);
    else byExactTitle.set(t, [ws]);
  }

  for (const ws of workspaces) {
    const t = (ws.title ?? "").trim();
    if (!t) continue;
    if (!ws.pinned && hasPinPrefix(t, norm)) {
      const peers = (byExactTitle.get(t) ?? [])
        .map((p) => p.workspaceId)
        .filter((id) => id !== ws.workspaceId);
      const matchesOwn = titleMatchesPrimaryAgent(t, ws.primaryAgentTitle, norm);
      const suggestedTitle = matchesOwn
        ? removePinPrefix(t, norm)
        : buildSuggestedRestoreTitle(ws.primaryAgentTitle, false, norm, t);
      seenWs.add(ws.workspaceId);
      results.push({
        workspaceId: ws.workspaceId,
        title: t,
        pinned: false,
        primaryAgentTitle: ws.primaryAgentTitle?.trim() || null,
        kind: "unpinned_with_pin_prefix",
        duplicateWithWorkspaceIds: peers,
        suggestedTitle,
        reason: peers.length > 0
          ? `Unpinned workspace carries foreign "${norm.trim()}" title duplicated from ${peers[0]}`
          : `Unpinned workspace still carries "${norm.trim()}" prefix`,
      });
    }
  }

  for (const [title, group] of byExactTitle.entries()) {
    if (group.length < 2) continue;
    const isPinGroup = hasPinPrefix(title, norm);
    // Identify likely owner(s):
    // 1. Workspaces whose primary agent title matches the explicit title.
    // 2. For `[pin]` duplicates, pinned workspaces always outrank unpinned victims.
    // 3. Earliest created workspace breaks remaining ties.
    const sorted = [...group].sort((a, b) => {
      if (isPinGroup && a.pinned !== b.pinned) {
        return a.pinned ? -1 : 1;
      }
      return String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? ""));
    });
    const matchingOwners = sorted.filter((w) =>
      titleMatchesPrimaryAgent(title, w.primaryAgentTitle, norm),
    );
    const ownerPool = matchingOwners.length > 0 ? matchingOwners : [sorted[0]];
    const ownerIds = new Set<string>(ownerPool.map((w) => w.workspaceId));
    const ownerAgentNorms = new Set<string>(
      ownerPool
        .map((w) => normalizeComparableTitle(w.primaryAgentTitle, norm))
        .filter((s) => s.length > 0),
    );

    for (const ws of sorted) {
      if (seenWs.has(ws.workspaceId) || ownerIds.has(ws.workspaceId)) continue;
      const agTitle = ws.primaryAgentTitle?.trim() || null;
      const agNorm = normalizeComparableTitle(agTitle, norm);
      // If a sibling workspace has the exact same primary agent prompt as the owner
      // (e.g. multiple sessions started from the same Chinese prompt with identical English auto-title),
      // it is a legitimate repeated topic rather than a cross-workspace overwrite.
      if (agNorm && ownerAgentNorms.has(agNorm)) continue;

      const matchesOwn = titleMatchesPrimaryAgent(title, agTitle, norm);
      // For non-pin duplicates, only flag when the workspace has a distinct primary agent title that disagrees
      if (!isPinGroup && (!agTitle || matchesOwn)) continue;
      // For pin duplicates, flag if it doesn't match own primary agent title (or has no agent match while owner does)
      if (isPinGroup && matchesOwn) continue;

      const ownerList = [...ownerIds];
      seenWs.add(ws.workspaceId);
      results.push({
        workspaceId: ws.workspaceId,
        title,
        pinned: ws.pinned,
        primaryAgentTitle: agTitle,
        kind: isPinGroup ? "duplicate_pin_title" : "duplicate_foreign_title",
        duplicateWithWorkspaceIds: ownerList,
        suggestedTitle: buildSuggestedRestoreTitle(agTitle, ws.pinned, norm, title),
        reason: `Title duplicates ${ownerList[0]} but disagrees with primary agent "${(agTitle ?? "unknown").slice(0, 48)}"`,
      });
    }
  }

  return results;
}

export function computePinSyncedTitle(
  currentTitle: string | null | undefined,
  pinned: boolean,
  prefix: string = DEFAULT_PIN_PREFIX,
): PinSyncTitleResult {
  const norm = normalizePinPrefix(prefix);
  const raw = (currentTitle ?? "").trim();
  if (pinned) {
    if (hasPinPrefix(raw, norm)) {
      return { changed: false, nextTitle: raw || null };
    }
    const nextTitle = applyPinPrefix(raw, norm);
    return {
      changed: nextTitle !== raw,
      nextTitle,
    };
  }
  if (!hasPinPrefix(raw, norm)) {
    return { changed: false, nextTitle: raw || null };
  }
  return {
    changed: true,
    nextTitle: removePinPrefix(raw, norm),
  };
}
