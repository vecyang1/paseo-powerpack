import {
  WORKSPACE_PIN_HEADER_BUTTON_MODES,
  type WorkspacePinHeaderButtonMode,
} from "./contracts";
import { PASEO_COMPACT_VIEWPORT_MAX_WIDTH } from "./workspace-labels";

export {
  PASEO_COMPACT_VIEWPORT_MAX_WIDTH,
  WORKSPACE_PIN_HEADER_BUTTON_MODES,
  type WorkspacePinHeaderButtonMode,
};

export function isWorkspacePinHeaderButtonMode(
  value: unknown,
): value is WorkspacePinHeaderButtonMode {
  return (
    value === "mobile_compact" ||
    value === "all_platforms" ||
    value === "off"
  );
}

export function shouldShowWorkspacePinHeaderButton(input: {
  mode: WorkspacePinHeaderButtonMode;
  platformOS: string;
  viewportWidth?: number | null;
}): boolean {
  if (input.mode === "off") return false;
  if (input.mode === "all_platforms") return true;
  if (input.platformOS !== "web") return true;
  return (
    typeof input.viewportWidth === "number" &&
    Number.isFinite(input.viewportWidth) &&
    input.viewportWidth < PASEO_COMPACT_VIEWPORT_MAX_WIDTH
  );
}

export function isWorkspacePinnedValue(pinnedAt: unknown): boolean {
  if (typeof pinnedAt === "string") {
    return pinnedAt.trim().length > 0;
  }
  if (typeof pinnedAt === "number") {
    return Number.isFinite(pinnedAt) && pinnedAt > 0;
  }
  return false;
}

export interface WorkspacePinButtonPresentation {
  icon: "Pin" | "PinOff";
  titleKey: "plugin.pinWorkspaceTitle" | "plugin.unpinWorkspaceTitle";
  disabled: boolean;
}

export function resolveWorkspacePinButtonPresentation(input: {
  pinned: boolean;
  pending?: boolean;
}): WorkspacePinButtonPresentation {
  return {
    icon: input.pinned ? "PinOff" : "Pin",
    titleKey: input.pinned ? "plugin.unpinWorkspaceTitle" : "plugin.pinWorkspaceTitle",
    disabled: Boolean(input.pending),
  };
}

export function parsePinSlashArgument(rawArgs: string): boolean | undefined {
  const token = rawArgs.trim().toLowerCase();
  if (!token || token === "toggle") return undefined;
  if (token === "on" || token === "pin" || token === "true" || token === "1" || token === "置顶") {
    return true;
  }
  if (
    token === "off" ||
    token === "unpin" ||
    token === "false" ||
    token === "0" ||
    token === "取消置顶" ||
    token === "取消"
  ) {
    return false;
  }
  return undefined;
}

export interface WorkspacePinInFlightGuard {
  tryAcquire(workspaceId: string): boolean;
  release(workspaceId: string): void;
  isInFlight(workspaceId: string): boolean;
  clear(): void;
}

export function createWorkspacePinInFlightGuard(): WorkspacePinInFlightGuard {
  const active = new Set<string>();

  const normalizeKey = (workspaceId: string): string => {
    const clean = workspaceId.trim();
    return clean || "__default__";
  };

  return {
    tryAcquire(workspaceId: string): boolean {
      const key = normalizeKey(workspaceId);
      if (active.has(key)) return false;
      active.add(key);
      return true;
    },
    release(workspaceId: string): void {
      active.delete(normalizeKey(workspaceId));
    },
    isInFlight(workspaceId: string): boolean {
      return active.has(normalizeKey(workspaceId));
    },
    clear(): void {
      active.clear();
    },
  };
}
