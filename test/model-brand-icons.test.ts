import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  MODEL_BRAND_CATALOG,
  MODEL_BRAND_MIN_CONTRAST,
  compareSessionBrands,
  formatConciseModelName,
  normalizeModelBase,
  normalizeSubsessionModelIconMode,
  resolveModelBrandIconColor,
  resolveModelBrandStatusPip,
  resolveSessionModelBrand,
  shouldShowModelBrandIcon,
  wcagContrastRatio,
} from "../shared/model-brand-icons";
import { PASEO_THEMES } from "../shared/paseo-theme";
import {
  COMPACT_MODEL_TAG_TESTID,
  MODEL_BRAND_ICON_TESTID,
  createCompactModelTagElement,
  createModelBrandIconElement,
  readSubsessionModelBadgeMode,
  writeSubsessionModelBadgeMode,
} from "../client/model-brand-icon-web";

test("resolveSessionModelBrand resolves provider and cross-company model-first identity", () => {
  const claudeDirect = resolveSessionModelBrand({
    provider: "claude",
    model: "claude-opus-5-5",
  });
  assert.equal(claudeDirect.brand, "claude");
  assert.equal(claudeDirect.company, "anthropic");
  assert.equal(claudeDirect.shortModel, "Opus 5.5");
  assert.equal(claudeDirect.viaProviderLabel, null);
  assert.equal(claudeDirect.summary, "Claude · Opus 5.5");

  // Opus running via Antigravity harness must resolve to Claude (Anthropic) with transparent via label
  const claudeViaAg = resolveSessionModelBrand({
    provider: "antigravity",
    model: "claude-opus-5-5-high",
  });
  assert.equal(claudeViaAg.brand, "claude");
  assert.equal(claudeViaAg.company, "anthropic");
  assert.equal(claudeViaAg.shortModel, "Opus 5.5");
  assert.equal(claudeViaAg.viaProviderLabel, "Antigravity");
  assert.equal(claudeViaAg.summary, "Claude · Opus 5.5 (via Antigravity)");

  // Native Antigravity Gemini stays Antigravity (Google) matching Paseo tabs
  const agGemini = resolveSessionModelBrand({
    provider: "antigravity",
    model: "gemini-4-neon-xhigh",
  });
  assert.equal(agGemini.brand, "antigravity");
  assert.equal(agGemini.company, "google");
  assert.equal(agGemini.shortModel, "Gemini 4 Neon");
  assert.equal(agGemini.viaProviderLabel, null);

  // Non-Antigravity Gemini resolves to Gemini sparkle
  const geminiCli = resolveSessionModelBrand({
    provider: "gemini",
    model: "gemini-2.5-pro",
  });
  assert.equal(geminiCli.brand, "gemini");
  assert.equal(geminiCli.company, "google");

  // OpenAI / Codex / Grok / Cursor / OpenRouter / Kimi / Z.ai / Qwen / Mistral
  assert.equal(
    resolveSessionModelBrand({ provider: "codex", model: "gpt-5.4" }).brand,
    "openai",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "openrouter", model: "openai/o3-mini" }).brand,
    "openai",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "openrouter", model: "openai/o3-mini" }).viaProviderLabel,
    "OpenRouter",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "grok", model: "grok-4" }).brand,
    "grok",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "cursor", model: "default" }).brand,
    "cursor",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "kimi", model: "kimi-k2" }).brand,
    "kimi",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "zai", model: "glm-4.5" }).brand,
    "zai",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "qwen-code", model: "qwen3-coder" }).brand,
    "qwen",
  );
  assert.equal(
    resolveSessionModelBrand({ provider: "mistral-vibe", model: "devstral-small" }).brand,
    "mistral",
  );
  // Combined `provider/model` format
  const combined = resolveSessionModelBrand({ provider: "claude/claude-fable-5-2" });
  assert.equal(combined.brand, "claude");
  assert.equal(combined.shortModel, "Fable 5.2");

  // Unknown
  assert.equal(resolveSessionModelBrand({}).brand, "unknown");
});

test("compareSessionBrands and shouldShowModelBrandIcon follow mode rules", () => {
  const cross = compareSessionBrands(
    { provider: "claude", model: "claude-opus-5-5" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(cross.differsBrand, true);
  assert.equal(cross.differsCompany, true);
  assert.equal(cross.differsModel, true);
  assert.equal(shouldShowModelBrandIcon("always", cross), true);
  assert.equal(shouldShowModelBrandIcon("different", cross), true);
  assert.equal(shouldShowModelBrandIcon("off", cross), false);

  const agOpusVsAgGemini = compareSessionBrands(
    { provider: "antigravity", model: "claude-opus-5-5-high" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(agOpusVsAgGemini.differsBrand, true);
  assert.equal(agOpusVsAgGemini.differsCompany, true);
  assert.equal(shouldShowModelBrandIcon("different", agOpusVsAgGemini), true);

  const sameBrandDiffModel = compareSessionBrands(
    { provider: "antigravity", model: "gemini-3.8-flash-high" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(sameBrandDiffModel.differsBrand, false);
  assert.equal(sameBrandDiffModel.differsCompany, false);
  assert.equal(sameBrandDiffModel.differsModel, true);
  assert.equal(shouldShowModelBrandIcon("always", sameBrandDiffModel), true);
  assert.equal(shouldShowModelBrandIcon("different", sameBrandDiffModel), false);

  assert.equal(normalizeModelBase("gemini-4-neon-xhigh"), "gemini-4-neon");
  assert.equal(formatConciseModelName("claude-sonnet-5-5"), "Sonnet 5.5");
  assert.equal(normalizeSubsessionModelIconMode("bogus"), "always");
});

test("brand catalog SVGs and Light/Dark theme colors are valid and accessible", () => {
  for (const [id, spec] of Object.entries(MODEL_BRAND_CATALOG)) {
    assert.ok(spec.viewBox.split(/\s+/).length === 4, `${id} viewBox`);
    assert.ok(spec.svgInner.includes("currentColor"), `${id} uses currentColor`);
    assert.ok(!/<script/i.test(spec.svgInner), `${id} has no script`);
  }

  const light = PASEO_THEMES.light;
  const dark = PASEO_THEMES.dark;
  const claudeLight = resolveModelBrandIconColor("claude", {
    colorScheme: light.colorScheme,
    foreground: light.foreground,
    foregroundMuted: light.foregroundMuted,
    emphasized: true,
  });
  const claudeDark = resolveModelBrandIconColor("claude", {
    colorScheme: dark.colorScheme,
    foreground: dark.foreground,
    foregroundMuted: dark.foregroundMuted,
    emphasized: true,
  });
  assert.notEqual(claudeLight, claudeDark);
  assert.equal(
    resolveModelBrandIconColor("antigravity", {
      colorScheme: light.colorScheme,
      foreground: light.foreground,
      foregroundMuted: light.foregroundMuted,
      emphasized: false,
    }),
    light.foregroundMuted,
  );
});

test("createModelBrandIconElement creates SVG icon with status pip and respects modes", () => {
  interface FakeNode {
    tagName: string;
    className: string;
    innerHTML: string;
    attrs: Map<string, string>;
    style: Record<string, string>;
    children: FakeNode[];
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    appendChild(child: FakeNode): FakeNode;
  }
  const createEl = (tag: string): FakeNode => {
    const node: FakeNode = {
      tagName: tag.toUpperCase(),
      className: "",
      innerHTML: "",
      attrs: new Map(),
      style: {},
      children: [],
      setAttribute(k, v) {
        this.attrs.set(k, v);
      },
      getAttribute(k) {
        return this.attrs.get(k) ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
    return node;
  };
  const fakeDoc = { createElement: createEl } as unknown as Document;

  const cross = compareSessionBrands(
    { provider: "claude", model: "claude-opus-5-5" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  const el = createModelBrandIconElement({
    doc: fakeDoc,
    comparison: cross,
    mode: "always",
    theme: PASEO_THEMES.light,
    sizePx: 13,
    statusPip: "running",
  }) as unknown as FakeNode;
  assert.ok(el);
  assert.equal(el.getAttribute("data-testid"), MODEL_BRAND_ICON_TESTID);
  assert.equal(el.getAttribute("data-brand"), "claude");
  assert.equal(el.getAttribute("data-brand-diff"), "true");
  assert.equal(el.getAttribute("data-brand-emphasized"), "true");
  assert.ok(el.innerHTML.includes("<svg"));
  assert.equal(el.children.length, 1);
  assert.equal(el.children[0]!.getAttribute("data-brand-pip"), "running");

  const same = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-neon" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(
    createModelBrandIconElement({
      doc: fakeDoc,
      comparison: same,
      mode: "different",
      theme: PASEO_THEMES.light,
    }),
    null,
  );
  assert.equal(
    createModelBrandIconElement({
      doc: fakeDoc,
      comparison: cross,
      mode: "off",
      theme: PASEO_THEMES.light,
    }),
    null,
  );

  // Unread finished replies (`attentionReason: "finished"`) must render green `statusSuccess`, never amber warning.
  const finishedEl = createModelBrandIconElement({
    doc: fakeDoc,
    comparison: cross,
    mode: "always",
    theme: PASEO_THEMES.light,
    statusPip: resolveModelBrandStatusPip({
      state: "attention",
      attentionReason: "finished",
    }),
  }) as unknown as FakeNode;
  assert.equal(finishedEl.children[0]!.getAttribute("data-brand-pip"), "finished");
  assert.equal(finishedEl.children[0]!.style.backgroundColor, PASEO_THEMES.light.statusSuccess);
  assert.notEqual(finishedEl.children[0]!.style.backgroundColor, PASEO_THEMES.light.statusWarning);
});

test("resolveModelBrandStatusPip separates unread finished replies from permission and error attention", () => {
  assert.equal(resolveModelBrandStatusPip({ state: "running" }), "running");
  assert.equal(resolveModelBrandStatusPip({ state: "working" }), "running");
  assert.equal(
    resolveModelBrandStatusPip({ state: "attention", attentionReason: "finished" }),
    "finished",
  );
  assert.equal(
    resolveModelBrandStatusPip({ requiresAttention: true, attentionReason: "finished" }),
    "finished",
  );
  assert.equal(
    resolveModelBrandStatusPip({ state: "attention", attentionReason: "permission" }),
    "attention",
  );
  assert.equal(resolveModelBrandStatusPip({ state: "waiting_permission" }), "attention");
  assert.equal(
    resolveModelBrandStatusPip({ state: "attention", attentionReason: "error" }),
    "error",
  );
  assert.equal(resolveModelBrandStatusPip({ state: "failed" }), "error");
  assert.equal(resolveModelBrandStatusPip({ state: "idle" }), "none");
  assert.equal(resolveModelBrandStatusPip({ state: "standby" }), "none");
  assert.equal(resolveModelBrandStatusPip({ state: "done" }), "none");
  assert.equal(resolveModelBrandStatusPip(null), "none");
});

test("compareSessionBrands inherits Antigravity parent harness when Swarm child omits provider", () => {
  // Swarm `members.json` omits `provider` and stores `model: "gemini-4-neon"`: must stay Antigravity (not blue Gemini sparkle).
  const swarmSame = compareSessionBrands(
    { model: "gemini-4-neon" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(swarmSame.child.brand, "antigravity");
  assert.equal(swarmSame.differsBrand, false);
  assert.equal(swarmSame.differsCompany, false);
  assert.equal(shouldShowModelBrandIcon("different", swarmSame), false);

  // Cross-company Swarm worker omitting `provider` still resolves to Claude (via Antigravity).
  const swarmCross = compareSessionBrands(
    { model: "claude-opus-5-5-high" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(swarmCross.child.brand, "claude");
  assert.equal(swarmCross.child.viaProviderLabel, "Antigravity");
  assert.equal(swarmCross.differsBrand, true);
  assert.equal(swarmCross.differsCompany, true);
  assert.equal(shouldShowModelBrandIcon("different", swarmCross), true);

  // Empty child metadata under Antigravity must remain unknown (never invent a brand).
  const emptyChild = compareSessionBrands(
    {},
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(emptyChild.child.brand, "unknown");
  assert.equal(emptyChild.differsBrand, false);

  // Explicit Gemini CLI child under Antigravity remains distinct `gemini`.
  const explicitGemini = compareSessionBrands(
    { provider: "gemini", model: "gemini-2.5-pro" },
    { provider: "antigravity", model: "gemini-4-neon" },
  );
  assert.equal(explicitGemini.child.brand, "gemini");
  assert.equal(explicitGemini.differsBrand, true);
  assert.equal(explicitGemini.differsCompany, false);
});

test("brand icon SSOT contract: zero duplicate brand SVGs and zero raw ternary statusPip across client/shared", () => {
  const root = path.join(import.meta.dirname, "..");
  const collect = (dir: string) =>
    fs
      .readdirSync(path.join(root, dir))
      .filter((f) => /\.tsx?$/.test(f) && fs.statSync(path.join(root, dir, f)).isFile())
      .map((f) => `${dir}/${f}`);
  const files = [...collect("client"), ...collect("shared")];
  assert.ok(files.length >= 20, `INCONCLUSIVE: expected >=20 client/shared TS files, found ${files.length}`);

  const brandSvgSig =
    /(M4\.709 15\.955|M21\.55 10\.004|M89\.6992 93\.695|M11\.04 19\.32|M457\.43,125\.94|M395\.479 633\.828)/;
  const dupSvgOffenders: string[] = [];
  const rawPipOffenders: string[] = [];

  for (const rel of files) {
    const raw = fs.readFileSync(path.join(root, rel), "utf8");
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
    if (rel !== "shared/model-brand-icons.ts" && brandSvgSig.test(stripped)) {
      dupSvgOffenders.push(rel);
    }
    if (
      rel.startsWith("client/") &&
      /createModelBrandIconElement\s*\(\s*\{[\s\S]{0,600}?statusPip\s*:\s*[^,\n}]+\?/m.test(stripped)
    ) {
      rawPipOffenders.push(rel);
    }
  }
  assert.deepEqual(dupSvgOffenders, [], `duplicate brand SVG paths outside SSOT: ${dupSvgOffenders.join(", ")}`);
  assert.deepEqual(rawPipOffenders, [], `raw ternary statusPip outside resolveModelBrandStatusPip: ${rawPipOffenders.join(", ")}`);
});

test("ast-grep rules flag raw statusPip ternaries and duplicate brand SVGs (RED) and pass repo (GREEN)", () => {
  const root = path.join(import.meta.dirname, "..");
  const pipRule = path.join(root, "rules", "ast-grep", "ts-no-raw-brand-status-pip.yml");
  const svgRule = path.join(root, "rules", "ast-grep", "ts-no-duplicate-model-brand-svg.yml");
  assert.ok(fs.existsSync(pipRule), `missing ast-grep rule: ${pipRule}`);
  assert.ok(fs.existsSync(svgRule), `missing ast-grep rule: ${svgRule}`);

  const astGrepBin =
    ["/opt/homebrew/bin/ast-grep", "/usr/local/bin/ast-grep"].find((p) => fs.existsSync(p)) ?? "ast-grep";

  const scanRule = (rulePath: string, targetRelPaths: string[], cwd: string) => {
    const res = spawnSync(astGrepBin, ["scan", "--rule", rulePath, "--json", ...targetRelPaths], {
      cwd,
      encoding: "utf8",
    });
    assert.ok(
      res.error == null && (res.status === 0 || res.status === 1),
      `INCONCLUSIVE: ast-grep failed to run (status=${res.status}, err=${res.error?.message ?? res.stderr})`,
    );
    const hits = JSON.parse(res.stdout || "[]") as Array<{ ruleId?: string }>;
    return { status: res.status, hits };
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-brand-rules-"));
  const tmpClientDir = path.join(tmpDir, "client");
  fs.mkdirSync(tmpClientDir, { recursive: true });
  try {
    // RED 1: hand-rolled ternary statusPip mapping requiresAttention -> "attention"
    fs.writeFileSync(
      path.join(tmpClientDir, "bad-pip.ts"),
      [
        "export function renderBad(doc: any, cmp: any, theme: any, child: any) {",
        "  return createModelBrandIconElement({",
        "    doc,",
        "    comparison: cmp,",
        "    mode: 'always',",
        "    theme,",
        "    statusPip: child.state === 'attention' ? 'attention' : 'none',",
        "  });",
        "}",
      ].join("\n"),
    );
    const redPip = scanRule(pipRule, ["client/bad-pip.ts"], tmpDir);
    assert.equal(redPip.status, 1, "RED proof 1 must exit 1 on ternary statusPip");
    assert.ok(
      redPip.hits.some((h) => h.ruleId === "ts-no-raw-brand-status-pip"),
      "RED proof 1 must emit ts-no-raw-brand-status-pip",
    );

    // RED 2: duplicated Claude brand SVG path (quoted & template literal)
    fs.writeFileSync(
      path.join(tmpClientDir, "bad-svg.ts"),
      `export const claudeSvg = '<path d="M4.709 15.955l4.72-2.647"/>';\nexport const tplSvg = \`<path d="M89.6992 93.695C94"/>\`;\n`,
    );
    const redSvg = scanRule(svgRule, ["client/bad-svg.ts"], tmpDir);
    assert.equal(redSvg.status, 1, "RED proof 2 must exit 1 on duplicate brand SVG path");
    assert.ok(
      redSvg.hits.filter((h) => h.ruleId === "ts-no-duplicate-model-brand-svg").length >= 2,
      "RED proof 2 must catch both quoted and template-literal duplicate SVG paths",
    );

    // GREEN: real repo passes both rules with 0 findings
    const greenPip = scanRule(pipRule, ["client"], root);
    assert.equal(greenPip.status, 0, "GREEN proof must exit 0 for ts-no-raw-brand-status-pip");
    assert.deepEqual(greenPip.hits, []);

    const greenSvg = scanRule(svgRule, ["client", "shared"], root);
    assert.equal(greenSvg.status, 0, "GREEN proof must exit 0 for ts-no-duplicate-model-brand-svg");
    assert.deepEqual(greenSvg.hits, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createModelBrandIconElement renders hollow standby ring and createCompactModelTagElement adapts across 7 themes", () => {
  interface FakeNode {
    tagName: string;
    className: string;
    innerHTML: string;
    textContent: string;
    title: string;
    attrs: Map<string, string>;
    style: Record<string, string>;
    children: FakeNode[];
    setAttribute(k: string, v: string): void;
    getAttribute(k: string): string | null;
    appendChild(child: FakeNode): FakeNode;
  }
  const createEl = (tag: string): FakeNode => ({
    tagName: tag.toUpperCase(),
    className: "",
    innerHTML: "",
    textContent: "",
    title: "",
    attrs: new Map(),
    style: {},
    children: [],
    setAttribute(k, v) {
      this.attrs.set(k, v);
    },
    getAttribute(k) {
      return this.attrs.get(k) ?? null;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  });
  const fakeDoc = { createElement: createEl } as unknown as Document;

  const standbyPip = resolveModelBrandStatusPip({ state: "standby", standbyRing: true });
  assert.equal(standbyPip, "standby");

  const sameBrandDiffModel = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-hydrogen-high" },
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
  );
  const standbyIcon = createModelBrandIconElement({
    doc: fakeDoc,
    comparison: sameBrandDiffModel,
    mode: "always",
    theme: PASEO_THEMES.light,
    statusPip: standbyPip,
  }) as unknown as FakeNode;
  assert.ok(standbyIcon);
  assert.equal(standbyIcon.children[0]!.getAttribute("data-brand-pip"), "standby");
  assert.equal(standbyIcon.children[0]!.style.backgroundColor, PASEO_THEMES.light.surfaceSidebar);
  assert.equal(standbyIcon.children[0]!.style.border, `1.5px solid ${PASEO_THEMES.light.foregroundMuted}`);

  // Compact model tag renders Hydrogen even under same-brand Neon in `different` mode
  for (const theme of Object.values(PASEO_THEMES)) {
    const tag = createCompactModelTagElement(fakeDoc, {
      comparison: sameBrandDiffModel,
      mode: "different",
      tokens: theme,
    }) as unknown as FakeNode;
    assert.ok(tag, `tag rendered on ${theme.name}`);
    assert.equal(tag.getAttribute("data-testid"), COMPACT_MODEL_TAG_TESTID);
    assert.equal(tag.textContent, "Hydrogen");
    assert.equal(tag.getAttribute("data-model-differs"), "true");
    assert.equal(tag.style.backgroundColor, theme.surface2);
    assert.match(tag.style.color, /^#[0-9a-f]{6}$/i);
    assert.ok(
      wcagContrastRatio(tag.style.color, theme.surface2) >= MODEL_BRAND_MIN_CONTRAST,
      `${theme.name} Hydrogen tag contrast (${tag.style.color} on ${theme.surface2}) must be >= ${MODEL_BRAND_MIN_CONTRAST}`,
    );
  }

  // Same model hides in `different` mode and renders transparent in `always` mode
  const sameModel = compareSessionBrands(
    { provider: "antigravity", model: "gemini-4-neon-xhigh" },
    { provider: "antigravity", model: "gemini-4-neon-high" },
  );
  assert.equal(
    createCompactModelTagElement(fakeDoc, {
      comparison: sameModel,
      mode: "different",
      tokens: PASEO_THEMES.light,
    }),
    null,
  );
  const alwaysSame = createCompactModelTagElement(fakeDoc, {
    comparison: sameModel,
    mode: "always",
    tokens: PASEO_THEMES.light,
  }) as unknown as FakeNode;
  assert.ok(alwaysSame);
  assert.equal(alwaysSame.textContent, "Neon");
  assert.equal(alwaysSame.style.backgroundColor, "transparent");
  assert.match(alwaysSame.style.color, /^#[0-9a-f]{6}$/i);
  assert.ok(
    wcagContrastRatio(alwaysSame.style.color, PASEO_THEMES.light.surfaceSidebar) >= MODEL_BRAND_MIN_CONTRAST,
    `light Neon tag contrast (${alwaysSame.style.color} on ${PASEO_THEMES.light.surfaceSidebar}) must be >= ${MODEL_BRAND_MIN_CONTRAST}`,
  );

  // Badge mode preference persistence
  const store = new Map<string, string>();
  const fakeWin = {
    document: {},
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    dispatchEvent: () => true,
  } as unknown as Window;
  assert.equal(readSubsessionModelBadgeMode(fakeWin), "always");
  writeSubsessionModelBadgeMode(fakeWin, "different");
  assert.equal(readSubsessionModelBadgeMode(fakeWin), "different");
  writeSubsessionModelBadgeMode(fakeWin, "off");
  assert.equal(readSubsessionModelBadgeMode(fakeWin), "off");
});
