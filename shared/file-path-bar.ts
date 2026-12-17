/**
 * Pure file path resolution, formatting, and width-aware middle-collapsing breadcrumbs
 * shared between the Paseo File Path Bar (`client/file-path-bar-web.ts`), Settings
 * observability (`client/file-path-bar-settings-section.tsx`), and deterministic unit tests.
 */

export const FILE_PATH_DISPLAY_MODES = ["tilde", "relative", "absolute"] as const;

export type FilePathDisplayMode = (typeof FILE_PATH_DISPLAY_MODES)[number];

export interface FilePathBarPreferences {
  enabled: boolean;
  displayMode: FilePathDisplayMode;
}

export const DEFAULT_FILE_PATH_BAR_PREFERENCES: FilePathBarPreferences = {
  enabled: true,
  displayMode: "tilde",
};

export interface BreadcrumbSegment {
  label: string;
  targetPath: string;
  isFile: boolean;
  isEllipsis?: boolean;
  collapsedLabels?: string[];
}

export interface ResolvedFilePathInfo {
  rawPath: string;
  absolutePath: string;
  relativePath: string | null;
  tildePath: string;
  displayPath: string;
  modeUsed: FilePathDisplayMode;
  isExternal: boolean;
  homeDir: string | null;
  workspaceRoot: string | null;
  fileName: string;
  segments: BreadcrumbSegment[];
}

export function normalizeFilePathDisplayMode(raw: unknown): FilePathDisplayMode {
  if (raw === "tilde" || raw === "relative" || raw === "absolute") {
    return raw;
  }
  return DEFAULT_FILE_PATH_BAR_PREFERENCES.displayMode;
}

export function cycleFilePathDisplayMode(current: FilePathDisplayMode): FilePathDisplayMode {
  if (current === "tilde") return "relative";
  if (current === "relative") return "absolute";
  return "tilde";
}

export function formatModeBadgeLabel(mode: FilePathDisplayMode): string {
  if (mode === "tilde") return "~/";
  if (mode === "relative") return "./";
  return "/";
}

export function normalizeFilePathSlashes(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const isUnc = trimmed.startsWith("\\\\");
  let normalized = trimmed.replace(/\\/g, "/");
  if (isUnc) {
    normalized = `//${normalized.replace(/^\/+/, "").replace(/\/{2,}/g, "/")}`;
  } else {
    normalized = normalized.replace(/\/{2,}/g, "/");
  }
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return normalized;
}

export function isAbsoluteFilePath(raw: string): boolean {
  const normalized = normalizeFilePathSlashes(raw);
  return normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized);
}

export function inferHomeDirFromPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = normalizeFilePathSlashes(raw);
  const posix = normalized.match(/^(\/(?:Users|home)\/[^/]+)(?:\/|$)/);
  if (posix?.[1]) return posix[1];
  const win = normalized.match(/^([a-zA-Z]:\/Users\/[^/]+)(?:\/|$)/i);
  if (win?.[1]) return win[1];
  return null;
}

function collapseDotSegments(fullPath: string): string {
  const normalized = normalizeFilePathSlashes(fullPath);
  if (!normalized) return "";
  const winMatch = normalized.match(/^([a-zA-Z]:)\/(.*)$/);
  const isPosixRoot = normalized.startsWith("/");
  const prefix = winMatch ? `${winMatch[1]}/` : isPosixRoot ? "/" : "";
  const body = winMatch ? winMatch[2]! : isPosixRoot ? normalized.slice(1) : normalized;
  const stack: string[] = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!prefix) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  if (!prefix) {
    return stack.join("/") || ".";
  }
  return `${prefix}${stack.join("/")}`;
}

export function joinResolvedPath(root: string, relativeOrChild: string): string {
  const cleanRoot = normalizeFilePathSlashes(root);
  const cleanChild = normalizeFilePathSlashes(relativeOrChild);
  if (!cleanRoot) return collapseDotSegments(cleanChild);
  if (!cleanChild || cleanChild === ".") return collapseDotSegments(cleanRoot);
  if (isAbsoluteFilePath(cleanChild)) return collapseDotSegments(cleanChild);
  return collapseDotSegments(`${cleanRoot}/${cleanChild}`);
}

export function buildBreadcrumbSegments(params: {
  displayPath: string;
  modeUsed: FilePathDisplayMode;
  absolutePath: string;
  homeDir: string | null;
  workspaceRoot: string | null;
}): BreadcrumbSegment[] {
  const { displayPath, modeUsed, absolutePath, homeDir, workspaceRoot } = params;
  const normalized = normalizeFilePathSlashes(displayPath);
  if (!normalized) return [];

  if (modeUsed === "tilde" && (normalized === "~" || normalized.startsWith("~/"))) {
    const rest = normalized === "~" ? [] : normalized.slice(2).split("/").filter(Boolean);
    const base = homeDir ?? "~";
    const segments: BreadcrumbSegment[] = [
      {
        label: "~",
        targetPath: base,
        isFile: rest.length === 0,
      },
    ];
    let acc = base;
    for (let i = 0; i < rest.length; i += 1) {
      const part = rest[i]!;
      acc = acc.endsWith("/") ? `${acc}${part}` : `${acc}/${part}`;
      segments.push({
        label: part,
        targetPath: acc,
        isFile: i === rest.length - 1,
      });
    }
    return segments;
  }

  if (modeUsed === "relative" && !isAbsoluteFilePath(normalized)) {
    const parts = normalized.split("/").filter(Boolean);
    const rootBase = workspaceRoot ? normalizeFilePathSlashes(workspaceRoot) : null;
    const segments: BreadcrumbSegment[] = [];
    let acc = rootBase ?? "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      acc = acc ? (acc.endsWith("/") ? `${acc}${part}` : `${acc}/${part}`) : part;
      segments.push({
        label: part,
        targetPath: acc,
        isFile: i === parts.length - 1,
      });
    }
    return segments;
  }

  const winDrive = normalized.match(/^([a-zA-Z]:)\/(.*)$/);
  if (winDrive) {
    const drive = winDrive[1]!;
    const parts = winDrive[2]!.split("/").filter(Boolean);
    const segments: BreadcrumbSegment[] = [
      {
        label: drive,
        targetPath: `${drive}/`,
        isFile: parts.length === 0,
      },
    ];
    let acc = drive;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      acc = `${acc}/${part}`;
      segments.push({
        label: part,
        targetPath: acc,
        isFile: i === parts.length - 1,
      });
    }
    return segments;
  }

  if (normalized.startsWith("/")) {
    const parts = normalized.slice(1).split("/").filter(Boolean);
    if (parts.length === 0) {
      return [{ label: "/", targetPath: "/", isFile: true }];
    }
    const segments: BreadcrumbSegment[] = [];
    let acc = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!;
      acc = `${acc}/${part}`;
      segments.push({
        label: i === 0 ? `/${part}` : part,
        targetPath: acc,
        isFile: i === parts.length - 1,
      });
    }
    return segments;
  }

  const fallbackParts = normalized.split("/").filter(Boolean);
  const absBase = normalizeFilePathSlashes(absolutePath);
  return fallbackParts.map((part, i) => ({
    label: part,
    targetPath: i === fallbackParts.length - 1 ? absBase || part : fallbackParts.slice(0, i + 1).join("/"),
    isFile: i === fallbackParts.length - 1,
  }));
}

export function resolveFilePathInfo(input: {
  rawPath: string;
  workspaceRoot?: string | null;
  homeDir?: string | null;
  mode?: FilePathDisplayMode;
}): ResolvedFilePathInfo {
  const mode = normalizeFilePathDisplayMode(input.mode);
  const rawNormalized = normalizeFilePathSlashes(input.rawPath);
  const wsRoot = input.workspaceRoot ? normalizeFilePathSlashes(input.workspaceRoot) : null;
  const effectiveHome =
    (input.homeDir ? normalizeFilePathSlashes(input.homeDir) : null) ??
    inferHomeDirFromPath(rawNormalized) ??
    inferHomeDirFromPath(wsRoot);

  let absolutePath: string;
  if (rawNormalized === "~" || rawNormalized.startsWith("~/")) {
    if (effectiveHome) {
      absolutePath =
        rawNormalized === "~"
          ? effectiveHome
          : collapseDotSegments(`${effectiveHome}/${rawNormalized.slice(2)}`);
    } else {
      absolutePath = rawNormalized;
    }
  } else if (isAbsoluteFilePath(rawNormalized)) {
    absolutePath = collapseDotSegments(rawNormalized);
  } else if (wsRoot) {
    absolutePath = joinResolvedPath(wsRoot, rawNormalized);
  } else {
    absolutePath = collapseDotSegments(rawNormalized);
  }

  let relativePath: string | null = null;
  let isExternal = false;
  if (wsRoot && isAbsoluteFilePath(absolutePath)) {
    if (absolutePath === wsRoot) {
      relativePath = ".";
    } else if (absolutePath.startsWith(`${wsRoot}/`)) {
      relativePath = absolutePath.slice(wsRoot.length + 1);
    } else {
      isExternal = true;
    }
  } else if (!isAbsoluteFilePath(rawNormalized) && !rawNormalized.startsWith("~/")) {
    relativePath = collapseDotSegments(rawNormalized);
  } else {
    isExternal = true;
  }

  let tildePath = absolutePath;
  if (effectiveHome && isAbsoluteFilePath(absolutePath)) {
    if (absolutePath === effectiveHome) {
      tildePath = "~";
    } else if (absolutePath.startsWith(`${effectiveHome}/`)) {
      tildePath = `~${absolutePath.slice(effectiveHome.length)}`;
    }
  }

  let modeUsed: FilePathDisplayMode = mode;
  let displayPath: string;
  if (mode === "relative") {
    if (relativePath && relativePath !== ".") {
      displayPath = relativePath;
      modeUsed = "relative";
    } else {
      displayPath = tildePath;
      modeUsed = effectiveHome && tildePath.startsWith("~") ? "tilde" : "absolute";
    }
  } else if (mode === "absolute") {
    displayPath = absolutePath;
    modeUsed = "absolute";
  } else {
    displayPath = tildePath;
    modeUsed = tildePath.startsWith("~") ? "tilde" : isAbsoluteFilePath(tildePath) ? "absolute" : "relative";
  }

  const fileName = absolutePath.split("/").pop() || rawNormalized;
  const segments = buildBreadcrumbSegments({
    displayPath,
    modeUsed,
    absolutePath,
    homeDir: effectiveHome,
    workspaceRoot: wsRoot,
  });

  return {
    rawPath: input.rawPath,
    absolutePath,
    relativePath,
    tildePath,
    displayPath,
    modeUsed,
    isExternal,
    homeDir: effectiveHome,
    workspaceRoot: wsRoot,
    fileName,
    segments,
  };
}

function measureLabelCharUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F]/.test(ch) ? 1.7 : 1;
  }
  return units;
}

const SEPARATOR_CHAR_UNITS = 2.4;

export function estimateBreadcrumbMaxChars(barWidthPx: number): number {
  const safeWidth = Number.isFinite(barWidthPx) && barWidthPx > 0 ? barWidthPx : 640;
  // Reserve ~98px for left/right padding (24px), gap (8px), and right-side mode + copy buttons (~66px)
  const availablePx = Math.max(110, safeWidth - 98);
  return Math.max(16, Math.floor(availablePx / 6.7));
}

/**
 * Width-aware middle-collapsing breadcrumb algorithm.
 * Always keeps the leading anchor (`~` or root segment) and the trailing filename (plus as many
 * deepest parent directories as fit), collapsing intermediate ancestor segments into a single `…`
 * node whose tooltip preserves the exact hidden folder names.
 */
export function collapseBreadcrumbSegmentsForWidth(
  segments: BreadcrumbSegment[],
  maxChars: number,
): BreadcrumbSegment[] {
  if (segments.length <= 2) return segments;
  const budget = Math.max(14, maxChars);

  const totalCost = segments.reduce(
    (sum, seg, idx) => sum + measureLabelCharUnits(seg.label) + (idx > 0 ? SEPARATOR_CHAR_UNITS : 0),
    0,
  );
  if (totalCost <= budget) {
    return segments;
  }

  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  const ellipsisCost = 1.5;
  let used =
    measureLabelCharUnits(first.label) +
    SEPARATOR_CHAR_UNITS +
    ellipsisCost +
    SEPARATOR_CHAR_UNITS +
    measureLabelCharUnits(last.label);

  const keptTail: BreadcrumbSegment[] = [last];
  let tailStartIdx = segments.length - 1;

  for (let i = segments.length - 2; i >= 1; i -= 1) {
    const candidate = segments[i]!;
    const addCost = measureLabelCharUnits(candidate.label) + SEPARATOR_CHAR_UNITS;
    if (used + addCost <= budget) {
      keptTail.unshift(candidate);
      tailStartIdx = i;
      used += addCost;
    } else {
      break;
    }
  }

  const collapsed = segments.slice(1, tailStartIdx);
  if (collapsed.length === 0) {
    return segments;
  }
  if (collapsed.length === 1 && measureLabelCharUnits(collapsed[0]!.label) <= 3) {
    return segments;
  }

  const ellipsisSeg: BreadcrumbSegment = {
    label: "…",
    targetPath: collapsed[collapsed.length - 1]!.targetPath,
    isFile: false,
    isEllipsis: true,
    collapsedLabels: collapsed.map((s) => s.label),
  };

  return [first, ellipsisSeg, ...keptTail];
}
