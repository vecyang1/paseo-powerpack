/// <reference lib="dom" />
/**
 * Shared DOM renderer for model-company / provider brand icons across Paseo
 * plugin surfaces (sidebar sub-sessions, lineage pills, inline session mentions,
 * and Swarm/subagent rows).
 *
 * Single owner for DOM icon markup + live theme color + status pip geometry so
 * no consumer duplicates SVGs, hardcoded hex colors, or mode checks.
 */
import {
  DEFAULT_SUBSESSION_MODEL_BADGE_MODE,
  DEFAULT_SUBSESSION_MODEL_ICON_MODE,
  MODEL_BRAND_CATALOG,
  MODEL_BRAND_MIN_CONTRAST,
  type BrandComparisonResult,
  type ModelBrandId,
  type ModelBrandStatusPip,
  type ResolvedSessionModelBrand,
  type SubsessionModelBadgeMode,
  type SubsessionModelIconMode,
  normalizeSubsessionModelBadgeMode,
  normalizeSubsessionModelIconMode,
  resolveModelBrandIconColor,
  resolveModelBrandStatusPip,
  shouldShowModelBadge,
  shouldShowModelBrandIcon,
  wcagContrastRatio,
} from "../shared/model-brand-icons";
import type { PaseoThemeTokens } from "../shared/paseo-theme";
import { resolveExplicitWebWindow } from "./metro-registry";

export { resolveModelBrandStatusPip, type ModelBrandStatusPip };
export const MODEL_BRAND_ICON_TESTID = "paseo-finder-model-brand-icon";
export const COMPACT_MODEL_TAG_TESTID = "paseo-finder-compact-model-tag";
export const LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY = "paseo:finder-plugin:sidebar-child-sessions";
export const SIDEBAR_CHILD_SESSIONS_PREFS_KEY = "paseo:finder-plugin:sidebar-child-sessions-v2";
export const SIDEBAR_MODEL_BADGE_MODE_STORAGE_KEY = "paseo:finder-plugin:sidebar-model-badge-mode-v1";
export const LEGACY_SIDEBAR_CHILD_SESSIONS_EVENT = "paseo-finder:sidebar-child-sessions";
export const SIDEBAR_CHILD_SESSIONS_EVENT = "paseo-finder:sidebar-child-sessions-v2";
/** Alias pointing to `SIDEBAR_CHILD_SESSIONS_EVENT` (single SSOT string). */
export const SIDEBAR_CHILD_SESSIONS_EVENT_NAME = SIDEBAR_CHILD_SESSIONS_EVENT;

/**
 * Read the shared `modelIcons` preference (`always` | `different` | `off`) without
 * importing `sidebar-child-sessions-web.ts` (prevents circular imports).
 * Reads v2 prefs first, falling back read-only to the legacy key before first migration.
 */
export function readSubsessionModelIconMode(
  win?: Window | null,
): SubsessionModelIconMode {
  try {
    const w = resolveExplicitWebWindow<Window>(win);
    const storage = w?.localStorage;
    if (!storage) return DEFAULT_SUBSESSION_MODEL_ICON_MODE;
    const raw =
      storage.getItem(SIDEBAR_CHILD_SESSIONS_PREFS_KEY) ??
      storage.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (!raw) return DEFAULT_SUBSESSION_MODEL_ICON_MODE;
    const parsed = JSON.parse(raw) as { modelIcons?: unknown };
    return normalizeSubsessionModelIconMode(parsed?.modelIcons);
  } catch {
    return DEFAULT_SUBSESSION_MODEL_ICON_MODE;
  }
}

/**
 * Read the shared inline compact model badge preference (`always` | `different` | `off`).
 * Checks v2 `sidebar-child-sessions` prefs first (with read-only legacy fallback before
 * first migration), then the dedicated badge-mode storage key.
 */
export function readSubsessionModelBadgeMode(
  win?: Window | null,
): SubsessionModelBadgeMode {
  try {
    const w = resolveExplicitWebWindow<Window>(win);
    const storage = w?.localStorage;
    if (!storage) return DEFAULT_SUBSESSION_MODEL_BADGE_MODE;
    const prefsRaw =
      storage.getItem(SIDEBAR_CHILD_SESSIONS_PREFS_KEY) ??
      storage.getItem(LEGACY_SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
    if (prefsRaw) {
      const parsed = JSON.parse(prefsRaw) as { modelBadges?: unknown };
      if (parsed?.modelBadges !== undefined) {
        return normalizeSubsessionModelBadgeMode(parsed.modelBadges);
      }
    }
    const direct = storage.getItem(SIDEBAR_MODEL_BADGE_MODE_STORAGE_KEY);
    if (direct) return normalizeSubsessionModelBadgeMode(direct);
    return DEFAULT_SUBSESSION_MODEL_BADGE_MODE;
  } catch {
    return DEFAULT_SUBSESSION_MODEL_BADGE_MODE;
  }
}

/**
 * Persist the shared inline compact model badge mode to both the dedicated key and the
 * `sidebar-child-sessions` prefs blob, then notify listeners.
 */
export function writeSubsessionModelBadgeMode(
  win: Window | null | undefined,
  mode: SubsessionModelBadgeMode,
): SubsessionModelBadgeMode {
  const normalized = normalizeSubsessionModelBadgeMode(mode);
  const w = resolveExplicitWebWindow<Window>(win);
  try {
    const storage = w?.localStorage;
    if (storage) {
      storage.setItem(SIDEBAR_MODEL_BADGE_MODE_STORAGE_KEY, normalized);
      const prevRaw = storage.getItem(SIDEBAR_CHILD_SESSIONS_PREFS_KEY);
      const prevObj = prevRaw ? (JSON.parse(prevRaw) as Record<string, unknown>) : {};
      storage.setItem(
        SIDEBAR_CHILD_SESSIONS_PREFS_KEY,
        JSON.stringify({ ...prevObj, modelBadges: normalized }),
      );
    }
  } catch {
    // Ignore storage errors
  }
  try {
    w?.dispatchEvent(new CustomEvent(SIDEBAR_CHILD_SESSIONS_EVENT_NAME));
  } catch {
    // Ignore event errors
  }
  return normalized;
}

export interface CreateModelBrandIconOptions {
  doc: Document;
  comparison: BrandComparisonResult;
  mode: SubsessionModelIconMode;
  theme: Pick<
    PaseoThemeTokens,
    | "colorScheme"
    | "foreground"
    | "foregroundMuted"
    | "surfaceSidebar"
    | "surface1"
    | "statusDotRunning"
    | "statusSuccess"
    | "statusWarning"
    | "statusDanger"
  >;
  /** Icon glyph size in pixels (default 13 for sidebar rows, 12 for pills). */
  sizePx?: number;
  /** Optional status corner pip (running blue / finished green / attention amber / error red). Use `resolveModelBrandStatusPip`. */
  statusPip?: ModelBrandStatusPip;
  /** Surface background color used for the cutout halo around the status pip. */
  pipCutoutBg?: string;
  /** Emphasize brand color even when parent comparison is absent or matching. */
  alwaysEmphasize?: boolean;
}

/**
 * Create a crisp inline SVG brand icon wrapper element, or `null` when the
 * current `mode` / brand resolution says this item should keep its default dot.
 */
export function createModelBrandIconElement(
  opts: CreateModelBrandIconOptions,
): HTMLSpanElement | null {
  if (!shouldShowModelBrandIcon(opts.mode, opts.comparison)) {
    return null;
  }
  const { doc, comparison, theme } = opts;
  const brand: ModelBrandId = comparison.child.brand;
  const spec = MODEL_BRAND_CATALOG[brand];
  if (!spec || brand === "unknown") return null;

  const sizePx = opts.sizePx ?? 13;
  const isDifferent = Boolean(
    comparison.differsBrand || comparison.differsCompany,
  );
  const emphasized =
    Boolean(opts.alwaysEmphasize) ||
    !comparison.parent ||
    comparison.parent.brand === "unknown" ||
    isDifferent;

  const color = resolveModelBrandIconColor(brand, {
    colorScheme: theme.colorScheme,
    foreground: theme.foreground,
    foregroundMuted: theme.foregroundMuted,
    emphasized,
  });

  const wrap = doc.createElement("span");
  wrap.setAttribute("data-testid", MODEL_BRAND_ICON_TESTID);
  wrap.setAttribute("data-brand", brand);
  wrap.setAttribute("data-brand-company", spec.company);
  wrap.setAttribute("data-brand-diff", isDifferent ? "true" : "false");
  wrap.setAttribute("data-brand-emphasized", emphasized ? "true" : "false");
  wrap.setAttribute("aria-hidden", "true");
  wrap.className = "pff-brand-icon";

  Object.assign(wrap.style, {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: `${sizePx + 1}px`,
    height: `${sizePx + 1}px`,
    flexShrink: "0",
    color,
    opacity: emphasized ? "0.96" : "0.72",
    lineHeight: "0",
  });

  // Static trusted SVG path data from `MODEL_BRAND_CATALOG` (never user input).
  wrap.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${sizePx}" height="${sizePx}" viewBox="${spec.viewBox}" fill="none" style="display:block;width:${sizePx}px;height:${sizePx}px;overflow:visible;">${spec.svgInner}</svg>`;

  const pip = opts.statusPip ?? "none";
  if (pip !== "none") {
    const pipEl = doc.createElement("span");
    pipEl.setAttribute("data-brand-pip", pip);
    const cutout = opts.pipCutoutBg ?? theme.surfaceSidebar;
    if (pip === "standby") {
      Object.assign(pipEl.style, {
        position: "absolute",
        right: "-2px",
        bottom: "-2px",
        width: "5px",
        height: "5px",
        boxSizing: "border-box",
        borderRadius: "999px",
        backgroundColor: cutout,
        border: `1.5px solid ${theme.foregroundMuted}`,
        boxShadow: `0 0 0 1px ${cutout}`,
        pointerEvents: "none",
      });
    } else {
      const pipColor =
        pip === "running"
          ? theme.statusDotRunning
          : pip === "finished"
            ? theme.statusSuccess
            : pip === "error"
              ? theme.statusDanger
              : theme.statusWarning;
      Object.assign(pipEl.style, {
        position: "absolute",
        right: "-2px",
        bottom: "-2px",
        width: "5px",
        height: "5px",
        borderRadius: "999px",
        backgroundColor: pipColor,
        boxShadow: `0 0 0 1.5px ${cutout}`,
        pointerEvents: "none",
      });
    }
    wrap.appendChild(pipEl);
  }

  return wrap;
}

const HEX6_RE = /^#[0-9a-f]{6}$/i;

function parseHex6(hex: string): [number, number, number] | null {
  const trimmed = hex.trim();
  if (!HEX6_RE.test(trimmed)) return null;
  const n = Number.parseInt(trimmed.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex6(r: number, g: number, b: number): string {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${ch(r)}${ch(g)}${ch(b)}`;
}

/**
 * Guarantee a foreground color meets `minContrast` against `surfaceHex` by stepping
 * from `preferredHex` toward `fallbackFgHex` (both from Paseo theme tokens, zero hardcoded hex).
 */
export function ensureAccessibleContrastColor(
  preferredHex: string,
  fallbackFgHex: string,
  surfaceHex: string,
  minContrast = MODEL_BRAND_MIN_CONTRAST,
): string {
  const pref = parseHex6(preferredHex);
  const surf = parseHex6(surfaceHex);
  if (!pref || !surf) return preferredHex;
  if (wcagContrastRatio(preferredHex, surfaceHex) >= minContrast) {
    return preferredHex;
  }
  const fb = parseHex6(fallbackFgHex);
  if (!fb) return fallbackFgHex;
  const target = minContrast + 0.1;
  for (let step = 1; step <= 20; step += 1) {
    const t = step / 20;
    const candidate = rgbToHex6(
      pref[0] + (fb[0] - pref[0]) * t,
      pref[1] + (fb[1] - pref[1]) * t,
      pref[2] + (fb[2] - pref[2]) * t,
    );
    if (wcagContrastRatio(candidate, surfaceHex) >= target) {
      return candidate;
    }
  }
  return fallbackFgHex;
}

/**
 * Resolve a muted text color from active Paseo theme tokens that still satisfies
 * WCAG AA (`>= 4.5:1`) on `surfaceBg` across all 7 Paseo themes.
 */
export function resolveAccessibleMutedColor(
  tokens: Pick<PaseoThemeTokens, "foreground" | "foregroundMuted">,
  surfaceBg: string,
  minContrast = MODEL_BRAND_MIN_CONTRAST,
): string {
  return ensureAccessibleContrastColor(
    tokens.foregroundMuted,
    tokens.foreground,
    surfaceBg,
    minContrast,
  );
}

export interface CreateCompactModelTagOptions {
  comparison?: BrandComparisonResult | null;
  resolvedChild?: ResolvedSessionModelBrand | null;
  mode?: SubsessionModelBadgeMode;
  tokens: Pick<
    PaseoThemeTokens,
    | "colorScheme"
    | "foreground"
    | "foregroundMuted"
    | "foregroundExtraMuted"
    | "border"
    | "surface1"
    | "surface2"
  > & { surfaceSidebar?: string };
  selected?: boolean;
  compact?: boolean;
  maxWidthPx?: number;
  className?: string;
  testId?: string;
  win?: Window | null;
}

/**
 * Create an inline compact model capsule (`Neon`, `Hydrogen`, `Opus 5.5`, `Astra 6.3`, `GPT-5.4`)
 * using 7-theme adaptive Paseo tokens with WCAG AA >= 4.5:1 contrast, or `null` when suppressed.
 */
export function createCompactModelTagElement(
  doc: Document,
  opts: CreateCompactModelTagOptions,
): HTMLSpanElement | null {
  const mode = opts.mode ?? readSubsessionModelBadgeMode(opts.win);
  const resolved = opts.resolvedChild ?? opts.comparison?.child ?? null;
  if (!resolved || !shouldShowModelBadge(mode, opts.comparison, resolved)) {
    return null;
  }
  const text = resolved.compactModel.trim();
  if (!text) return null;

  const { tokens } = opts;
  const differsModel = Boolean(opts.comparison?.differsModel);
  const differsBrandOrCompany = Boolean(
    opts.comparison?.differsBrand || opts.comparison?.differsCompany,
  );

  const bg = differsModel
    ? opts.selected
      ? tokens.surface1
      : tokens.surface2
    : "transparent";
  const effectiveSurface = differsModel
    ? bg
    : opts.selected
      ? tokens.surface1
      : tokens.surfaceSidebar ?? tokens.surface2;
  const fg = differsModel
    ? differsBrandOrCompany
      ? ensureAccessibleContrastColor(
          resolveModelBrandIconColor(resolved.brand, {
            colorScheme: tokens.colorScheme,
            foreground: tokens.foreground,
            foregroundMuted: tokens.foregroundMuted,
            emphasized: true,
          }),
          tokens.foreground,
          effectiveSurface,
        )
      : resolveAccessibleMutedColor(tokens, effectiveSurface)
    : resolveAccessibleMutedColor(tokens, effectiveSurface);

  const tag = doc.createElement("span");
  tag.className = opts.className ? `pff-model-tag ${opts.className}` : "pff-model-tag";
  tag.setAttribute("data-testid", opts.testId ?? COMPACT_MODEL_TAG_TESTID);
  tag.setAttribute("data-model-brand", resolved.brand);
  tag.setAttribute("data-model-differs", differsModel ? "true" : "false");
  tag.textContent = text;
  tag.title = resolved.summary || text;

  const maxW = opts.maxWidthPx ?? (opts.compact ? 72 : 78);
  Object.assign(tag.style, {
    flex: "0 0 auto",
    flexShrink: "0",
    maxWidth: `${maxW}px`,
    fontSize: "10px",
    lineHeight: "15px",
    padding: "0 4px",
    borderRadius: "4px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    letterSpacing: "-0.01em",
    border: `1px solid ${tokens.border}`,
    backgroundColor: bg,
    color: fg,
    boxSizing: "border-box",
  });

  return tag;
}
