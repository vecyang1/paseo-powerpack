import {
  WORKSPACE_LABELS_HEADER_BUTTON_MODES,
  type WorkspaceLabelColor,
  type WorkspaceLabelEntry,
  type WorkspaceLabelsHeaderButtonMode,
} from "./contracts";
import {
  PASEO_IDENTITY_FG_DARK_HEX,
  PASEO_IDENTITY_FG_LIGHT_HEX,
  derivePaseoIdentityColorName,
} from "./paseo-theme";

export {
  WORKSPACE_LABELS_HEADER_BUTTON_MODES,
  type WorkspaceLabelsHeaderButtonMode,
};

export const PASEO_COMPACT_VIEWPORT_MAX_WIDTH = 600;

export function isWorkspaceLabelsHeaderButtonMode(
  value: unknown,
): value is WorkspaceLabelsHeaderButtonMode {
  return (
    value === "mobile_compact" ||
    value === "all_platforms" ||
    value === "off"
  );
}

export function shouldShowWorkspaceLabelsHeaderButton(input: {
  mode: WorkspaceLabelsHeaderButtonMode;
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

export function formatWorkspaceLabelsButtonTitle(input: {
  baseTitle: string;
  assignedCount?: number | null;
}): string {
  const count = input.assignedCount;
  if (typeof count === "number" && Number.isInteger(count) && count > 0) {
    return `${input.baseTitle} (${count})`;
  }
  return input.baseTitle;
}

function parseRgbChannels(raw: string): [number, number, number] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex.charAt(0) + hex.charAt(0), 16);
      const g = Number.parseInt(hex.charAt(1) + hex.charAt(1), 16);
      const b = Number.parseInt(hex.charAt(2) + hex.charAt(2), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return [r, g, b];
      }
      return null;
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return [r, g, b];
      }
      return null;
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(trimmed);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [
        Math.max(0, Math.min(255, r)),
        Math.max(0, Math.min(255, g)),
        Math.max(0, Math.min(255, b)),
      ];
    }
  }

  return null;
}

function linearizeSrgbChannel(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function inferThemeColorScheme(surface0Hex?: string | null): "light" | "dark" {
  if (typeof surface0Hex !== "string") return "dark";
  const rgb = parseRgbChannels(surface0Hex);
  if (!rgb) return "dark";
  const luminance =
    0.2126 * linearizeSrgbChannel(rgb[0]) +
    0.7152 * linearizeSrgbChannel(rgb[1]) +
    0.0722 * linearizeSrgbChannel(rgb[2]);
  return luminance > 0.179 ? "light" : "dark";
}

export function resolveWorkspaceLabelDotColor(
  color: WorkspaceLabelColor,
  colorScheme: "light" | "dark",
): string {
  const palette =
    colorScheme === "light"
      ? PASEO_IDENTITY_FG_LIGHT_HEX
      : PASEO_IDENTITY_FG_DARK_HEX;
  return palette[color] ?? palette.violet;
}

export interface WorkspaceLabelDisplayEntry extends WorkspaceLabelEntry {
  assigned: boolean;
}

export function filterAndSortWorkspaceLabels(
  catalog: readonly WorkspaceLabelEntry[],
  assignedLabels: readonly string[],
  query: string,
): WorkspaceLabelDisplayEntry[] {
  const mergedEntries: WorkspaceLabelEntry[] = [];
  const seenKeys = new Set<string>();

  catalog.forEach((entry) => {
    const name = entry.name.trim();
    if (!name) return;
    const key = name.toLowerCase();
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    mergedEntries.push({ name, color: entry.color });
  });

  const assignedKeys = new Set<string>();
  assignedLabels.forEach((rawName) => {
    const name = rawName.trim();
    if (!name) return;
    const key = name.toLowerCase();
    assignedKeys.add(key);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      mergedEntries.push({ name, color: derivePaseoIdentityColorName(name) });
    }
  });

  const normalizedQuery = query.trim().toLowerCase();
  const assignedList: WorkspaceLabelDisplayEntry[] = [];
  const unassignedList: WorkspaceLabelDisplayEntry[] = [];

  mergedEntries.forEach((entry) => {
    if (normalizedQuery && !entry.name.toLowerCase().includes(normalizedQuery)) {
      return;
    }
    const assigned = assignedKeys.has(entry.name.toLowerCase());
    if (assigned) {
      assignedList.push({ ...entry, assigned: true });
    } else {
      unassignedList.push({ ...entry, assigned: false });
    }
  });

  return [...assignedList, ...unassignedList];
}

export function canCreateWorkspaceLabel(
  catalog: readonly WorkspaceLabelEntry[],
  query: string,
): { canCreate: boolean; trimmed: string } {
  const trimmed = query.trim();
  if (!trimmed) {
    return { canCreate: false, trimmed: "" };
  }
  const targetKey = trimmed.toLowerCase();
  const exists = catalog.some(
    (entry) => entry.name.trim().toLowerCase() === targetKey,
  );
  return {
    canCreate: !exists,
    trimmed,
  };
}

export interface WorkspaceLabelsState {
  catalog: WorkspaceLabelEntry[];
  assignedLabels: string[];
}

export type WorkspaceLabelOptimisticMutation =
  | {
      action: "assign";
      labelName: string;
      color?: WorkspaceLabelColor;
    }
  | {
      action: "unassign";
      labelName: string;
    }
  | {
      action: "delete";
      labelName: string;
    };

export function applyOptimisticLabelMutation(
  state: WorkspaceLabelsState,
  mutation: WorkspaceLabelOptimisticMutation,
): WorkspaceLabelsState {
  const trimmed = mutation.labelName.trim();
  if (!trimmed) {
    return {
      catalog: state.catalog.map((entry) => ({ ...entry })),
      assignedLabels: [...state.assignedLabels],
    };
  }
  const targetKey = trimmed.toLowerCase();

  if (mutation.action === "assign") {
    const existingEntry = state.catalog.find(
      (entry) => entry.name.trim().toLowerCase() === targetKey,
    );
    const canonicalName = existingEntry ? existingEntry.name : trimmed;
    const nextCatalog = existingEntry
      ? state.catalog.map((entry) => ({ ...entry }))
      : [
          ...state.catalog.map((entry) => ({ ...entry })),
          { name: canonicalName, color: mutation.color ?? "violet" },
        ];
    const alreadyAssigned = state.assignedLabels.some(
      (name) => name.trim().toLowerCase() === targetKey,
    );
    const nextAssigned = alreadyAssigned
      ? [...state.assignedLabels]
      : [...state.assignedLabels, canonicalName];
    return {
      catalog: nextCatalog,
      assignedLabels: nextAssigned,
    };
  }

  if (mutation.action === "unassign") {
    return {
      catalog: state.catalog.map((entry) => ({ ...entry })),
      assignedLabels: state.assignedLabels.filter(
        (name) => name.trim().toLowerCase() !== targetKey,
      ),
    };
  }

  return {
    catalog: state.catalog
      .filter((entry) => entry.name.trim().toLowerCase() !== targetKey)
      .map((entry) => ({ ...entry })),
    assignedLabels: state.assignedLabels.filter(
      (name) => name.trim().toLowerCase() !== targetKey,
    ),
  };
}

export interface WorkspaceLabelSerialQueue {
  enqueue<T>(workspaceId: string, task: () => Promise<T>): Promise<T>;
  getInFlightCount(workspaceId: string): number;
}

export function createWorkspaceLabelSerialQueue(): WorkspaceLabelSerialQueue {
  const tails = new Map<string, Promise<void>>();
  const inFlightCounts = new Map<string, number>();

  const normalizeKey = (workspaceId: string): string => {
    const clean = workspaceId.trim();
    return clean || "__default__";
  };

  return {
    enqueue<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
      const key = normalizeKey(workspaceId);
      inFlightCounts.set(key, (inFlightCounts.get(key) ?? 0) + 1);

      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(async () => {
        try {
          return await task();
        } finally {
          const remaining = (inFlightCounts.get(key) ?? 1) - 1;
          if (remaining <= 0) {
            inFlightCounts.delete(key);
          } else {
            inFlightCounts.set(key, remaining);
          }
        }
      });

      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) {
          tails.delete(key);
        }
      });

      return result;
    },
    getInFlightCount(workspaceId: string): number {
      return inFlightCounts.get(normalizeKey(workspaceId)) ?? 0;
    },
  };
}
