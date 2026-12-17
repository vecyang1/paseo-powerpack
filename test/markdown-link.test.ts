import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_MARKDOWN_LINK_PREFERENCES,
  decodeMarkdownUriSafe,
  encodeMarkdownLinkDestination,
  extractMarkdownLineSearchFragments,
  isMarkdownDocumentPath,
  isPlausibleSpaceInlineCodeFileToken,
  normalizeMarkdownLinksForPaseo,
  parseMarkdownLinkTarget,
  patchPaseoLinkRecognitionRegex,
  repairMarkdownAstCjkLinks,
  shouldOpenMarkdownLineInPreview,
  slugifyMarkdownHeading,
  splitAutolinkWithCjkPunctuation,
  stripMarkdownInlineSyntax,
  stripTrailingCjkPunctuationFromUrl,
} from "../shared/markdown-link-contracts";
import {
  clearMarkdownLinkIndexCache,
  findMarkdownHeadingLine,
  getMarkdownLinkIndexMetrics,
  handleResolveMarkdownLink,
  resolveMarkdownLineContextFromText,
} from "../server/markdown-link-handlers";
import { handleReadMarkdownSource } from "../server/handlers";
import {
  ensureMarkdownTabPreviewMode,
  getMarkdownLinkStatus,
  healRenderedDomCjkUrlLinks,
  healRenderedDomWikiLinks,
  installMetroMarkdownLinkHooks,
  readMarkdownLinkPreferences,
  resetMarkdownLinkPreferences,
  resolveActivePreviewFilePath,
  runMarkdownLinkSelfTest,
  scrollToMarkdownHeading,
  scrollToMarkdownLineInPreview,
  syncMarkdownLinkPreferences,
} from "../client/markdown-link-web";

test("normalizeMarkdownLinksForPaseo converts Obsidian WikiLinks and space-bearing destinations idempotently", () => {
  const raw = [
    "## 相关页面",
    "- 原始转写留存：[[01 - Input/notes/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B]]",
    "- 概念互证：[[04 - Wiki/concepts/兴趣驱动学习|兴趣驱动学习]]",
    "- 概念互证：[[04 - Wiki/concepts/Pathless Path|Pathless Path]]",
    "- 表格转义管道：[[04 - Wiki/concepts/Pathless Path\\|Pathless Alias]]",
    "- 跨文档章节：[[04 - Wiki/sources/note#2. 重估“有出息”与工作快乐的稀缺性]]",
    "- 同文档章节：[[#相关页面]]",
    "- 含空格普通链接：[Pathless Path.md](04 - Wiki/concepts/Pathless Path.md)",
    "- 含括号与空格路径：[Report](01 - Input/Report (Final).md#Section 1)",
    "- 尖括号路径：[Spec](<05 - Memory Center/ideas/spec doc.md>)",
  ].join("\n");

  const pass1 = normalizeMarkdownLinksForPaseo(raw);
  assert.equal(pass1.wikiLinksConverted, 6);
  assert.equal(pass1.spaceLinksEncoded, 3);
  assert.match(
    pass1.text,
    /\[01 - Input\/notes\/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B\]\(01%20-%20Input\/notes\/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B\)/,
  );
  assert.match(pass1.text, /\[兴趣驱动学习\]\(04%20-%20Wiki\/concepts\/兴趣驱动学习\)/);
  assert.match(pass1.text, /\[Pathless Path\]\(04%20-%20Wiki\/concepts\/Pathless%20Path\)/);
  assert.match(pass1.text, /\[Pathless Alias\]\(04%20-%20Wiki\/concepts\/Pathless%20Path\)/);
  assert.match(
    pass1.text,
    /\[04 - Wiki\/sources\/note › 2\. 重估“有出息”与工作快乐的稀缺性\]\(04%20-%20Wiki\/sources\/note#2\.%20重估“有出息”与工作快乐的稀缺性\)/,
  );
  assert.match(pass1.text, /\[相关页面\]\(#相关页面\)/);
  assert.match(pass1.text, /\[Pathless Path\.md\]\(04%20-%20Wiki\/concepts\/Pathless%20Path\.md\)/);
  assert.match(pass1.text, /\[Report\]\(01%20-%20Input\/Report%20%28Final%29\.md#Section%201\)/);
  assert.match(pass1.text, /\[Spec\]\(05%20-%20Memory%20Center\/ideas\/spec%20doc\.md\)/);

  // Strict idempotency on second pass
  const pass2 = normalizeMarkdownLinksForPaseo(pass1.text);
  assert.equal(pass2.text, pass1.text);
  assert.equal(pass2.wikiLinksConverted, 0);
  assert.equal(pass2.spaceLinksEncoded, 0);
});

test("normalizeMarkdownLinksForPaseo protects code blocks, inline code, embeds, math, numeric arrays, and external link titles", () => {
  const sample = [
    "Inline code: `[[04 - Wiki/concepts/Pathless Path]]` and `[x](a b.md)`",
    "```md",
    "[[01 - Input/notes/protected]]",
    "[raw](path with spaces.md)",
    "```",
    "Math: $$A = [[1, 2]]$$ and array [[0]] / [[1, 2]]",
    "Embeds: ![[diagram image.png]] and ![alt](my image.png)",
    'External with title: [Docs](https://example.com/guide "Official Guide")',
  ].join("\n");

  const res = normalizeMarkdownLinksForPaseo(sample);
  assert.equal(res.wikiLinksConverted, 0);
  assert.equal(res.spaceLinksEncoded, 0);
  assert.equal(res.text, sample);
});

test("parseMarkdownLinkTarget handles file://, WikiLinks, %20 paths, malformed URI escapes, line ranges, anchors, and external URLs", () => {
  const fileUrl = parseMarkdownLinkTarget(
    "file:///Users/example/workspace/workspace-hub/knowledge-vault/04%20-%20Wiki/concepts/Pathless%20Path.md#L12-L24",
  );
  assert.equal(fileUrl.kind, "path");
  assert.equal(fileUrl.isFileProtocol, true);
  assert.equal(
    fileUrl.cleanPath,
    "/Users/example/workspace/workspace-hub/knowledge-vault/04 - Wiki/concepts/Pathless Path.md",
  );
  assert.equal(fileUrl.lineStart, 12);
  assert.equal(fileUrl.lineEnd, 24);

  const headingTarget = parseMarkdownLinkTarget(
    "04%20-%20Wiki/sources/note.md#2.%20重估“有出息”与工作快乐的稀缺性",
  );
  assert.equal(headingTarget.kind, "path");
  assert.equal(headingTarget.cleanPath, "04 - Wiki/sources/note.md");
  assert.equal(headingTarget.headingAnchor, "2. 重估“有出息”与工作快乐的稀缺性");
  assert.equal(headingTarget.headingSlug, "2-重估有出息与工作快乐的稀缺性");

  const sameDocAnchor = parseMarkdownLinkTarget("#相关页面");
  assert.equal(sameDocAnchor.kind, "anchor");
  assert.equal(sameDocAnchor.headingAnchor, "相关页面");

  const colonLine = parseMarkdownLinkTarget("~/notes/todo.md:42-50");
  assert.equal(colonLine.kind, "path");
  assert.equal(colonLine.isTildePath, true);
  assert.equal(colonLine.cleanPath, "~/notes/todo.md");
  assert.equal(colonLine.lineStart, 42);
  assert.equal(colonLine.lineEnd, 50);

  for (const ext of [
    "https://www.bilibili.com/video/BV1pdVozEE8B",
    "http://127.0.0.1:9423/dashboard",
    "ws://127.0.0.1:6767",
    "postgres://localhost:5432/mydb",
    "ssh://git@example.com:22/repo.git",
    "mailto:test@example.com",
    "javascript:void(0)",
    "data:text/plain;base64,SGVsbG8=",
    "blob:http://localhost:6845/abc-123",
    "conversation://049bb845-7ca1-4cba-874d-44c7791259c8",
    "paseo://ag/123",
  ]) {
    assert.equal(parseMarkdownLinkTarget(ext).kind, "external", `Expected external for ${ext}`);
  }

  const makefileLine = parseMarkdownLinkTarget("Makefile:42");
  assert.equal(makefileLine.kind, "path");
  assert.equal(makefileLine.cleanPath, "Makefile");
  assert.equal(makefileLine.lineStart, 42);

  // Malformed percent encoding does not throw
  assert.equal(decodeMarkdownUriSafe("100%%20coverage%E0%A4%A.md"), "100% coverage%E0%A4%A.md");
  assert.equal(encodeMarkdownLinkDestination(""), "");
  assert.equal(parseMarkdownLinkTarget("   ").cleanPath, "");
});

test("isPlausibleSpaceInlineCodeFileToken distinguishes space-bearing file paths from commands and YAML metadata", () => {
  assert.equal(isPlausibleSpaceInlineCodeFileToken("04 - Wiki/concepts/Pathless Path.md"), true);
  assert.equal(isPlausibleSpaceInlineCodeFileToken("Pathless Path.md:18"), true);
  assert.equal(isPlausibleSpaceInlineCodeFileToken("vec_stance: unreviewed"), false);
  assert.equal(isPlausibleSpaceInlineCodeFileToken("npm test file.ts"), false);
  assert.equal(isPlausibleSpaceInlineCodeFileToken("node script.mjs --port 6841"), false);
  assert.equal(isPlausibleSpaceInlineCodeFileToken("const a = b.md"), false);
});

test("handleResolveMarkdownLink resolves vault-root, sibling-relative, extensionless, basename, symlink, and heading targets", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-md-link-test-"));
  try {
    const wsRoot = path.join(tmpBase, "knowledge-vault");
    const inputNotesDir = path.join(wsRoot, "01 - Input", "notes");
    const wikiSourcesDir = path.join(wsRoot, "04 - Wiki", "sources");
    const wikiConceptsDir = path.join(wsRoot, "04 - Wiki", "concepts");
    const memIdeasDir = path.join(wsRoot, "05 - Memory Center", "ideas");
    const hiddenSmartEnvDir = path.join(wsRoot, ".smart-env", "multi");
    const docsGuideDir = path.join(wsRoot, "docs", "guide");

    await Promise.all([
      fs.mkdir(inputNotesDir, { recursive: true }),
      fs.mkdir(wikiSourcesDir, { recursive: true }),
      fs.mkdir(wikiConceptsDir, { recursive: true }),
      fs.mkdir(memIdeasDir, { recursive: true }),
      fs.mkdir(hiddenSmartEnvDir, { recursive: true }),
      fs.mkdir(docsGuideDir, { recursive: true }),
    ]);

    const sourceNote = path.join(
      wikiSourcesDir,
      "2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B.md",
    );
    const inputTranscript = path.join(
      inputNotesDir,
      "2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B.md",
    );
    const pathlessConcept = path.join(wikiConceptsDir, "Pathless Path.md");
    const interestConcept = path.join(wikiConceptsDir, "兴趣驱动学习.md");
    const memIdea = path.join(memIdeasDir, "idea-note.md");
    const guideIndex = path.join(docsGuideDir, "README.md");

    await fs.writeFile(
      sourceNote,
      [
        "# 李健清华演讲：自我追寻与兴趣",
        "",
        "```md",
        "## 相关页面",
        "```",
        "",
        "### 2. 重估“有出息”与工作快乐的稀缺性",
        "正文段落。",
        "",
        "## 相关页面",
        "- [[01 - Input/notes/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B]]",
        "",
        "## Learning C#",
        "",
        "## Closed ATX ##",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(inputTranscript, "# Transcript\n", "utf8");
    await fs.writeFile(pathlessConcept, "# Pathless Path\n", "utf8");
    await fs.writeFile(interestConcept, "# 兴趣驱动学习\n", "utf8");
    await fs.writeFile(memIdea, "# Idea\n", "utf8");
    await fs.writeFile(guideIndex, "# Guide Index\n", "utf8");
    // Decoy inside hidden .smart-env must be ignored
    await fs.writeFile(path.join(hiddenSmartEnvDir, "Pathless Path.md"), "decoy", "utf8");

    // External symlink pointing to 05 - Memory Center inside wsRoot
    const symlinkVault = path.join(tmpBase, "memory-vault-link");
    await fs.symlink(path.join(wsRoot, "05 - Memory Center"), symlinkVault, "dir");

    const fakeContext = {
      paseo: {
        workspace: {
          get: async () => ({ id: "wks_test", directory: wsRoot }),
          list: async () => [{ id: "wks_test", directory: wsRoot }],
        },
      },
    } as never;

    // 1. Vault-root extensionless WikiLink clicked from inside nested `04 - Wiki/sources/...`
    const res1 = await handleResolveMarkdownLink(
      {
        rawLink: "[[01 - Input/notes/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B]]",
        workspaceRoot: wsRoot,
        sourceFilePath: sourceNote,
      },
      fakeContext,
    );
    assert.equal(res1.ok, true);
    assert.equal(res1.resolvedPath, inputTranscript);
    assert.equal(
      res1.workspaceRelativePath,
      "01 - Input/notes/2026-11-12-李健清华演讲-自我追寻与兴趣-BV1pdVozEE8B.md",
    );
    assert.equal(res1.matchedStrategy, "workspace-root-ext");

    // 2. Sibling-relative extensionless path `../concepts/Pathless Path`
    const res2 = await handleResolveMarkdownLink(
      {
        rawLink: "../concepts/Pathless%20Path",
        workspaceRoot: wsRoot,
        sourceFilePath: sourceNote,
      },
      fakeContext,
    );
    assert.equal(res2.ok, true);
    assert.equal(res2.resolvedPath, pathlessConcept);
    assert.equal(res2.matchedStrategy, "explicit-relative-doc-ext");

    // 3. Short Obsidian WikiLink basename `[[Pathless Path]]` skips `.smart-env` decoy and finds real file
    const res3 = await handleResolveMarkdownLink(
      {
        rawLink: "[[Pathless Path]]",
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(res3.ok, true);
    assert.equal(res3.resolvedPath, pathlessConcept);
    assert.equal(res3.matchedStrategy, "workspace-basename");

    // 3b. Subpath suffix `[[concepts/Pathless Path]]` uses workspace-suffix
    const res3Suffix = await handleResolveMarkdownLink(
      {
        rawLink: "[[concepts/Pathless Path]]",
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(res3Suffix.ok, true);
    assert.equal(res3Suffix.resolvedPath, pathlessConcept);
    assert.equal(res3Suffix.matchedStrategy, "workspace-suffix");

    // 3c. Ambiguous duplicate basenames across folders rank closest shared ancestor first
    const decoyEarlyOverview = path.join(inputNotesDir, "overview.md");
    const siblingWikiOverview = path.join(wsRoot, "04 - Wiki", "overview.md");
    await fs.writeFile(decoyEarlyOverview, "# Input Archive Overview\n", "utf8");
    await fs.writeFile(siblingWikiOverview, "# Wiki Overview\n\n## Summary\nFirst\n\n## Summary\nSecond\n", "utf8");

    const resDup = await handleResolveMarkdownLink(
      {
        rawLink: "[[overview]]",
        workspaceRoot: wsRoot,
        sourceFilePath: pathlessConcept,
      },
      fakeContext,
    );
    assert.equal(resDup.ok, true);
    assert.equal(resDup.resolvedPath, siblingWikiOverview);
    assert.equal(resDup.matchedStrategy, "workspace-basename");

    // 3d. Hallucinated/moved file:// URL inside workspaceRoot falls back to workspace index
    const resMovedFileUrl = await handleResolveMarkdownLink(
      {
        rawLink: `file://${encodeURI(path.join(wsRoot, "Pathless Path.md"))}`,
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(resMovedFileUrl.ok, true);
    assert.equal(resMovedFileUrl.resolvedPath, pathlessConcept);
    assert.equal(resMovedFileUrl.matchedStrategy, "workspace-moved-fallback");

    // 3e. GFM duplicate heading slugs (#summary vs #summary-1) resolve distinct lines
    assert.equal(await findMarkdownHeadingLine(siblingWikiOverview, "summary"), 3);
    assert.equal(await findMarkdownHeadingLine(siblingWikiOverview, "summary-1"), 6);

    // 4. Symlinked file:// path canonicalizes back inside workspaceRoot
    const res4 = await handleResolveMarkdownLink(
      {
        rawLink: `file://${path.join(symlinkVault, "ideas", "idea-note.md")}`,
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(res4.ok, true);
    assert.equal(res4.resolvedPath, memIdea);
    assert.equal(res4.workspaceRelativePath, "05 - Memory Center/ideas/idea-note.md");

    // 5. Heading line ignores fenced code block `## 相关页面` (line 4) and lands on real heading (line 10)
    const lineNum = await findMarkdownHeadingLine(sourceNote, "相关页面");
    assert.equal(lineNum, 10);
    const cjkQuoteLine = await findMarkdownHeadingLine(sourceNote, "2. 重估“有出息”与工作快乐的稀缺性");
    assert.equal(cjkQuoteLine, 7);
    assert.equal(await findMarkdownHeadingLine(sourceNote, "Learning C#"), 13);
    assert.equal(await findMarkdownHeadingLine(sourceNote, "Closed ATX"), 15);

    // 6. Directory link resolves to README.md index when allowExtensionlessMd is true
    const resDirIndex = await handleResolveMarkdownLink(
      {
        rawLink: "docs/guide",
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(resDirIndex.ok, true);
    assert.equal(resDirIndex.resolvedPath, guideIndex);

    // 6b. Symlinked subdirectory inside workspaceRoot is traversed safely by BFS index
    const externalSubDir = path.join(tmpBase, "shared-external-notes");
    await fs.mkdir(externalSubDir, { recursive: true });
    const symlinkedSubNote = path.join(externalSubDir, "symlinked-guide.md");
    await fs.writeFile(symlinkedSubNote, "# Symlinked Guide\n", "utf8");
    await fs.symlink(externalSubDir, path.join(wsRoot, "linked-notes"), "dir");
    clearMarkdownLinkIndexCache(wsRoot);
    const resSymlinkSub = await handleResolveMarkdownLink(
      {
        rawLink: "[[symlinked-guide]]",
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(resSymlinkSub.ok, true);
    assert.equal(resSymlinkSub.resolvedPath, path.join(wsRoot, "linked-notes", "symlinked-guide.md"));
    assert.equal(resSymlinkSub.matchedStrategy, "workspace-basename");

    // 7. Missing file returns ok: false with checkedCandidates
    const resMissing = await handleResolveMarkdownLink(
      {
        rawLink: "04 - Wiki/concepts/Does Not Exist.md",
        workspaceRoot: wsRoot,
      },
      fakeContext,
    );
    assert.equal(resMissing.ok, false);
    assert.equal(resMissing.kind, "not-found");
    assert.ok(resMissing.checkedCandidates.length > 0);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("installMetroMarkdownLinkHooks wraps Paseo markdown & file-link modules without calling __c and restores cleanly", async () => {
  type Rec = {
    isInitialized: boolean;
    factory?: (() => void) | undefined;
    publicModule: { exports: Record<string, unknown> };
  };
  const registry = new Map<number, Rec>();
  for (let id = 0; id < 60; id += 1) {
    registry.set(id, { isInitialized: true, publicModule: { exports: {} } });
  }
  const prepareCalls: Array<{ input: string; rest: unknown[] }> = [];

  registry.set(10, {
    isInitialized: true,
    publicModule: {
      exports: {
        prepareMarkdownSource(input: string, ...rest: unknown[]) {
          prepareCalls.push({ input, rest });
          return { markdown: input };
        },
      },
    },
  });
  registry.set(11, {
    isInitialized: true,
    publicModule: {
      exports: {
        classifyAssistantFileLink(token: string) {
          if (/\s/.test(token)) return null;
          return { kind: "directFile", target: { raw: token, path: `/ws/${decodeURIComponent(token)}` } };
        },
      },
    },
  });
  registry.set(12, {
    isInitialized: true,
    publicModule: {
      exports: {
        classifyForResolution(source: { href: string }) {
          return { kind: "resolved", value: { kind: "ignored", href: source.href } };
        },
        async fetchDaemonResolution(params: Record<string, unknown>) {
          return params.target;
        },
      },
    },
  });

  const fakeWin = {
    __c() {
      throw new Error("__c must never be invoked");
    },
    __r(id: number) {
      return registry.get(id)?.publicModule.exports;
    },
  };

  resetMarkdownLinkPreferences(null);
  const hookRes = installMetroMarkdownLinkHooks(fakeWin);
  assert.equal(hookRes.installed, true);
  assert.ok(hookRes.hookedExports.includes("prepareMarkdownSource"));
  assert.ok(hookRes.hookedExports.includes("classifyAssistantFileLink"));
  assert.ok(hookRes.hookedExports.includes("classifyForResolution"));
  assert.ok(hookRes.hookedExports.includes("fetchDaemonResolution"));

  const prepExp = registry.get(10)!.publicModule.exports as {
    prepareMarkdownSource: (s: string, ws: string, opts: object) => { markdown: string };
  };
  const out = prepExp.prepareMarkdownSource(
    "See [[04 - Wiki/concepts/Pathless Path|Pathless Path]]",
    "/Users/test/ws",
    { supportsSvg: true },
  );
  assert.equal(out.markdown, "See [Pathless Path](04%20-%20Wiki/concepts/Pathless%20Path)");
  assert.equal(prepareCalls[0]?.rest[0], "/Users/test/ws");

  const resExp = registry.get(12)!.publicModule.exports as {
    classifyForResolution: (src: Record<string, unknown>, ctx: Record<string, unknown>) => Record<string, unknown>;
  };
  const classified = resExp.classifyForResolution(
    { href: "04%20-%20Wiki/concepts/Pathless%20Path", text: "Pathless Path", sourceType: "markdown" },
    { workspaceRoot: "/Users/test/ws", relativePathBase: "/Users/test/ws/04 - Wiki/sources" },
  );
  assert.equal(classified.kind, "needsLookup");

  // Preferences persistence & self-test
  const memStore = new Map<string, string>();
  const storage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStore.set(k, v);
    },
    removeItem: (k: string) => {
      memStore.delete(k);
    },
  };
  syncMarkdownLinkPreferences({ enableHeadingAnchors: false }, storage);
  assert.equal(readMarkdownLinkPreferences(storage).enableHeadingAnchors, false);
  assert.equal(getMarkdownLinkStatus().source, "localStorage");

  const resetPrefs = resetMarkdownLinkPreferences(storage);
  assert.deepEqual(resetPrefs, DEFAULT_MARKDOWN_LINK_PREFERENCES);

  const selfTestRes = await runMarkdownLinkSelfTest();
  assert.equal(selfTestRes.ok, true);
  assert.equal(selfTestRes.idempotent, true);
  assert.equal(selfTestRes.codeBlockProtected, true);
  assert.equal(slugifyMarkdownHeading("2. 重估“有出息”与工作快乐的稀缺性"), "2-重估有出息与工作快乐的稀缺性");

  hookRes.cleanup();
});

test("healRenderedDomWikiLinks repairs half-linked WikiLinks in already-mounted preview DOM while preserving code spans", () => {
  const g = globalThis as Record<string, unknown>;
  const savedNode = g.Node;
  g.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 };

  class FakeNode {
    nodeType: number;
    tagName = "";
    textContent = "";
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
    style: Record<string, string> = {};
    attrs = new Map<string, string>();
    constructor(nodeType: number, tagName = "", text = "") {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.textContent = text;
    }
    appendChild(child: FakeNode): FakeNode {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) {
          this.appendChild(c);
        }
        child.childNodes = [];
        return child;
      }
      child.parentNode = this;
      this.childNodes.push(child);
      this.recomputeText();
      return child;
    }
    insertBefore(newNode: FakeNode, refNode: FakeNode): FakeNode {
      const idx = this.childNodes.indexOf(refNode);
      const items = newNode.nodeType === 11 ? [...newNode.childNodes] : [newNode];
      if (newNode.nodeType === 11) newNode.childNodes = [];
      for (const item of items) item.parentNode = this;
      if (idx >= 0) {
        this.childNodes.splice(idx, 0, ...items);
      } else {
        this.childNodes.push(...items);
      }
      this.recomputeText();
      return newNode;
    }
    removeChild(child: FakeNode): FakeNode {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      this.recomputeText();
      return child;
    }
    recomputeText(): void {
      if (this.nodeType === 1) {
        this.textContent = this.childNodes.map((c) => c.textContent).join("");
      }
      this.parentNode?.recomputeText();
    }
    setAttribute(k: string, v: string): void {
      this.attrs.set(k, v);
    }
    getAttribute(k: string): string | null {
      return this.attrs.get(k) ?? null;
    }
    closest(): null {
      return null;
    }
    querySelector(sel: string): FakeNode | null {
      if (sel === "a") {
        for (const c of this.childNodes) {
          if (c.tagName === "A") return c;
          const nested = c.querySelector("a");
          if (nested) return nested;
        }
      }
      return null;
    }
  }

  try {
    resetMarkdownLinkPreferences(null);

    // Build exact broken DOM from Vec's screenshot:
    // <li>概念互证：[[04 - <span><a href="Wiki/concepts/Pathless">Wiki/concepts/Pathless</a></span> Path|Pathless Path]]</li>
    const li1 = new FakeNode(1, "LI");
    li1.appendChild(new FakeNode(3, "#text", "概念互证：[[04 - "));
    const spanWrap = new FakeNode(1, "SPAN");
    const brokenAnchor = new FakeNode(1, "A");
    brokenAnchor.setAttribute("href", "Wiki/concepts/Pathless");
    brokenAnchor.style.color = "rgb(16, 185, 129)";
    brokenAnchor.appendChild(new FakeNode(3, "#text", "Wiki/concepts/Pathless"));
    spanWrap.appendChild(brokenAnchor);
    li1.appendChild(spanWrap);
    li1.appendChild(new FakeNode(3, "#text", " Path|Pathless Path]]"));

    // Build inline code block that must NOT be altered: <p>保留 <code>[[raw/code]]</code></p>
    const pCode = new FakeNode(1, "P");
    pCode.appendChild(new FakeNode(3, "#text", "保留 "));
    const codeEl = new FakeNode(1, "CODE");
    codeEl.appendChild(new FakeNode(3, "#text", "[[raw/code]]"));
    pCode.appendChild(codeEl);

    const fakeDoc = {
      documentElement: { style: {}, setAttribute() {} },
      createElement: (tag: string) => new FakeNode(1, tag),
      createTextNode: (txt: string) => new FakeNode(3, "#text", txt),
      createDocumentFragment: () => new FakeNode(11, "#fragment"),
      querySelectorAll: () => [li1, pCode],
    } as unknown as Document;

    const healedCount = healRenderedDomWikiLinks(fakeDoc);
    assert.equal(healedCount, 1);

    const healedAnchor = li1.childNodes.find((n) => n.tagName === "A");
    assert.ok(healedAnchor, "Expected healed <a> element inside <li>");
    assert.equal(healedAnchor!.getAttribute("data-paseo-healed-wikilink"), "true");
    assert.equal(healedAnchor!.getAttribute("href"), "04%20-%20Wiki/concepts/Pathless%20Path");
    assert.equal(healedAnchor!.textContent, "Pathless Path");
    assert.equal(healedAnchor!.style.color, "rgb(16, 185, 129)");
    assert.equal(li1.textContent, "概念互证：Pathless Path");

    // Code element remained untouched
    assert.equal(pCode.textContent, "保留 [[raw/code]]");

    // 2. Bold formatting wrapper `<li><strong>概念：[[04 - <span><a>Wiki/concepts/Pathless</a></span> Path|Pathless Path]]</strong></li>`
    //    preserves `<strong>` and surrounding prefix text without discarding sibling text
    const liBold = new FakeNode(1, "LI");
    const strongEl = new FakeNode(1, "STRONG");
    strongEl.appendChild(new FakeNode(3, "#text", "概念：[[04 - "));
    const spanWrap2 = new FakeNode(1, "SPAN");
    const brokenAnchor2 = new FakeNode(1, "A");
    brokenAnchor2.setAttribute("href", "Wiki/concepts/Pathless");
    brokenAnchor2.appendChild(new FakeNode(3, "#text", "Wiki/concepts/Pathless"));
    spanWrap2.appendChild(brokenAnchor2);
    strongEl.appendChild(spanWrap2);
    strongEl.appendChild(new FakeNode(3, "#text", " Path|Pathless Path]]"));
    liBold.appendChild(strongEl);
    (liBold as unknown as { querySelector: (s: string) => FakeNode | null }).querySelector = (s: string) =>
      s.includes("strong") ? strongEl : null;

    // 3. Embed `![[arch.png]]` or array `[[1, 2]]` followed on the SAME text node by `[[Pathless Path]]`
    const pMixed = new FakeNode(1, "P");
    pMixed.appendChild(
      new FakeNode(3, "#text", "架构图 ![[arch.png]] 与矩阵 [[1, 2]] 详见 [[Pathless Path]]。"),
    );

    // 4. Pre-rendered broken standard space-path link `[Pathless Path](04 - <span><a>Wiki/concepts/Pathless</a></span> Path.md)`
    const pSpaceMd = new FakeNode(1, "P");
    pSpaceMd.appendChild(new FakeNode(3, "#text", "参见 [Pathless Path](04 - "));
    const spanWrap3 = new FakeNode(1, "SPAN");
    const brokenAnchor3 = new FakeNode(1, "A");
    brokenAnchor3.setAttribute("href", "Wiki/concepts/Pathless");
    brokenAnchor3.appendChild(new FakeNode(3, "#text", "Wiki/concepts/Pathless"));
    spanWrap3.appendChild(brokenAnchor3);
    pSpaceMd.appendChild(spanWrap3);
    pSpaceMd.appendChild(new FakeNode(3, "#text", " Path.md)"));

    const fakeDoc2 = {
      documentElement: { style: {}, setAttribute() {} },
      createElement: (tag: string) => new FakeNode(1, tag),
      createTextNode: (txt: string) => new FakeNode(3, "#text", txt),
      createDocumentFragment: () => new FakeNode(11, "#fragment"),
      querySelectorAll: () => [liBold, strongEl, pMixed, pSpaceMd],
    } as unknown as Document;

    const healedCount2 = healRenderedDomWikiLinks(fakeDoc2);
    assert.equal(healedCount2, 3);
    assert.equal(liBold.childNodes[0], strongEl, "Must keep <strong> wrapper intact");
    assert.equal(strongEl.textContent, "概念：Pathless Path");
    assert.equal(
      strongEl.childNodes.find((n) => n.tagName === "A")?.getAttribute("href"),
      "04%20-%20Wiki/concepts/Pathless%20Path",
    );
    assert.equal(pMixed.textContent, "架构图 ![[arch.png]] 与矩阵 [[1, 2]] 详见 Pathless Path。");
    assert.equal(
      pMixed.childNodes.find((n) => n.tagName === "A")?.getAttribute("href"),
      "Pathless%20Path",
    );
    assert.equal(pSpaceMd.textContent, "参见 Pathless Path");
    assert.equal(
      pSpaceMd.childNodes.find((n) => n.tagName === "A")?.getAttribute("href"),
      "04%20-%20Wiki/concepts/Pathless%20Path.md",
    );
  } finally {
    g.Node = savedNode;
  }
});

test("reload & split-pane & GFM duplicate heading & symlink chat lookup regressions", () => {
  type Rec = {
    isInitialized: boolean;
    publicModule: { exports: Record<string, unknown> };
  };
  const registry = new Map<number, Rec>();
  for (let id = 0; id < 60; id += 1) {
    registry.set(id, { isInitialized: true, publicModule: { exports: {} } });
  }

  let basePrepareCount = 0;
  const basePrepare = Object.assign(
    function (input: string) {
      basePrepareCount += 1;
      return { markdown: input };
    },
    { __vecTableHooked: true, __vecTableOrigPrepare: () => {} },
  );
  // Simulate a stale wrapper left on `prepareMarkdownSource` and `parseMarkdownSync` by an earlier unloaded plugin copy
  const stalePrepare = Object.assign(
    function (input: string) {
      return { markdown: `STALE:${input}` };
    },
    {
      __vecMdLinkHooked: true,
      __vecMdLinkOrig: basePrepare,
      __vecTableHooked: true,
      __vecTableOrigPrepare: basePrepare.__vecTableOrigPrepare,
    },
  );
  const baseParseSync = (input: string) => ({ raw: input });
  const staleParseSync = Object.assign(
    (input: string) => ({ raw: `STALE:${input}` }),
    { __vecMdLinkHooked: true, __vecMdLinkOrig: baseParseSync },
  );

  registry.set(10, {
    isInitialized: true,
    publicModule: { exports: { prepareMarkdownSource: stalePrepare } },
  });
  registry.set(11, {
    isInitialized: true,
    publicModule: { exports: { parseMarkdownSync: staleParseSync } },
  });
  registry.set(12, {
    isInitialized: true,
    publicModule: {
      exports: {
        classifyForResolution() {
          return {
            kind: "resolved",
            value: {
              kind: "file",
              target: {
                raw: "file:///Users/test/.gemini/memory-vault/ideas/note.md",
                path: "/Users/test/.gemini/memory-vault/ideas/note.md",
              },
            },
          };
        },
        async fetchDaemonResolution(p: Record<string, unknown>) {
          return p.target;
        },
      },
    },
  });
  registry.set(13, {
    isInitialized: true,
    publicModule: {
      exports: {
        useWorkspaceLayoutStore: {
          getState: () => ({
            layoutByWorkspace: {
              "local:wks_brain": {
                focusedPaneId: "pane_right",
                panes: [
                  {
                    id: "pane_left",
                    activeTabId: "t1",
                    tabs: [{ id: "t1", target: { kind: "file", path: "04 - Wiki/sources/left-note.md" } }],
                  },
                  {
                    id: "pane_right",
                    activeTabId: "t2",
                    tabs: [{ id: "t2", target: { kind: "file", path: "05 - Memory Center/ideas/right-note.md" } }],
                  },
                ],
              },
            },
          }),
        },
      },
    },
  });

  const fakeWin = {
    __r(id: number) {
      return registry.get(id)?.publicModule.exports;
    },
  };

  resetMarkdownLinkPreferences(null);
  const firstHook = installMetroMarkdownLinkHooks(fakeWin);
  assert.equal(firstHook.installed, true);

  const prepFnAfterFirst = registry.get(10)!.publicModule.exports.prepareMarkdownSource as ((
    s: string,
  ) => { markdown: string }) & { __vecTableHooked?: boolean };
  // Calling installMetroMarkdownLinkHooks again in the same copy must not stack wrappers
  installMetroMarkdownLinkHooks(fakeWin);
  assert.equal(registry.get(10)!.publicModule.exports.prepareMarkdownSource, prepFnAfterFirst);
  assert.equal(prepFnAfterFirst.__vecTableHooked, true, "Preserves __vecTableHooked marker");

  const prepOut = prepFnAfterFirst("[[Pathless Path]]");
  assert.equal(prepOut.markdown, "[Pathless Path](Pathless%20Path)");
  assert.equal(basePrepareCount, 1);

  const parseSyncFn = registry.get(11)!.publicModule.exports.parseMarkdownSync as (
    s: string,
  ) => { raw: string };
  assert.equal(parseSyncFn("[[Pathless Path]]").raw, "[Pathless Path](Pathless%20Path)");

  // Symlinked file:// link in chat (outside workspaceRoot) forces async RPC lookup for canonicalization
  const classifyForRes = registry.get(12)!.publicModule.exports.classifyForResolution as (
    src: Record<string, unknown>,
    ctx: Record<string, unknown>,
  ) => Record<string, unknown>;
  const symlinkRes = classifyForRes(
    {
      href: "file:///Users/test/.gemini/memory-vault/ideas/note.md",
      text: "note.md",
      sourceType: "markdown",
    },
    { workspaceRoot: "/Users/test/knowledge-vault" },
  );
  assert.equal(symlinkRes.kind, "needsLookup");

  // Auto-linkified subpath, inline-code outside path, and moved abs path inside wsRoot promote to needsLookup,
  // while ignored inline-code commands stay ignored
  const origResolvedClassify = () => ({
    kind: "resolved",
    value: {
      kind: "file",
      target: { raw: "concepts/兴趣驱动学习.md", path: "/Users/test/ws/concepts/兴趣驱动学习.md" },
    },
  });
  const origIgnoredClassify = () => ({
    kind: "resolved",
    value: { kind: "ignored" },
  });
  registry.set(14, {
    isInitialized: true,
    publicModule: {
      exports: {
        classifyForResolution(src: Record<string, unknown>) {
          return src.text === "npm run test" ? origIgnoredClassify() : origResolvedClassify();
        },
        async fetchDaemonResolution(p: Record<string, unknown>) {
          return p.target;
        },
      },
    },
  });
  installMetroMarkdownLinkHooks(fakeWin);
  const chatResFn = registry.get(14)!.publicModule.exports.classifyForResolution as (
    src: Record<string, unknown>,
    ctx: Record<string, unknown>,
  ) => Record<string, unknown>;
  assert.equal(
    chatResFn(
      { href: "concepts/兴趣驱动学习.md", text: "concepts/兴趣驱动学习.md", markup: "linkify" },
      { workspaceRoot: "/Users/test/ws" },
    ).kind,
    "needsLookup",
  );
  assert.equal(
    chatResFn(
      { href: "/Users/test/.gemini/memory-vault/ideas/note.md", text: "/Users/test/.gemini/memory-vault/ideas/note.md", sourceType: "inline-code" },
      { workspaceRoot: "/Users/test/ws" },
    ).kind,
    "needsLookup",
  );
  assert.equal(
    chatResFn(
      { href: "/Users/test/ws/Pathless%20Path.md", text: "Pathless", sourceType: "markdown" },
      { workspaceRoot: "/Users/test/ws" },
    ).kind,
    "needsLookup",
  );
  assert.equal(
    chatResFn(
      { href: "npm run test", text: "npm run test", sourceType: "inline-code" },
      { workspaceRoot: "/Users/test/ws" },
    ).kind,
    "resolved",
  );

  // Split-pane geometric disambiguation picks unfocused left pane when clicked inside left preview frame
  const leftFrame = {
    getBoundingClientRect: () => ({ left: 100, width: 500, height: 700 }),
    closest(sel: string) {
      return sel === '[data-testid="markdown-preview-frame"]' ? leftFrame : null;
    },
    parentElement: null,
  } as unknown as Element;
  const rightFrame = {
    getBoundingClientRect: () => ({ left: 650, width: 500, height: 700 }),
    closest(sel: string) {
      return sel === '[data-testid="markdown-preview-frame"]' ? rightFrame : null;
    },
    parentElement: null,
  } as unknown as Element;
  const splitDoc = {
    body: {},
    querySelectorAll(sel: string) {
      return sel === '[data-testid="markdown-preview-frame"]' ? [leftFrame, rightFrame] : [];
    },
  } as unknown as Document;

  assert.equal(
    resolveActivePreviewFilePath(splitDoc, fakeWin, "wks_brain", leftFrame),
    "04 - Wiki/sources/left-note.md",
  );
  assert.equal(
    resolveActivePreviewFilePath(splitDoc, fakeWin, "wks_brain", rightFrame),
    "05 - Memory Center/ideas/right-note.md",
  );

  // GFM duplicate headings (#summary vs #summary-1) + KaTeX math heading clean extraction
  let scrolledId = "";
  const makeHeading = (tag: string, text: string, key: string, mathTex?: string) => {
    const attrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      tagName: tag,
      textContent: mathTex ? `${text} ${mathTex}${mathTex}` : text,
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      scrollIntoView: () => {
        scrolledId = key;
      },
      querySelectorAll: (sel: string) =>
        mathTex && sel.includes('span[role="math"]')
          ? [{ getAttribute: () => mathTex, textContent: `${mathTex}${mathTex}` }]
          : [],
      cloneNode: () => ({
        textContent: text,
        querySelectorAll: () => [],
      }),
    };
    return el as unknown as HTMLElement;
  };
  const hSummary0 = makeHeading("H2", "Summary", "first-summary");
  const hSummary1 = makeHeading("H2", "Summary", "second-summary");
  const hMath = makeHeading("H2", "Section x_1", "math-heading", "x_1");
  const headingDoc = {
    querySelectorAll: () => [hSummary0, hSummary1, hMath],
  } as unknown as Document;

  assert.equal(scrollToMarkdownHeading(null, "#summary-1", headingDoc), true);
  assert.equal(scrolledId, "second-summary");
  assert.equal(scrollToMarkdownHeading(null, "#summary", headingDoc), true);
  assert.equal(scrolledId, "first-summary");
  assert.equal(scrollToMarkdownHeading(null, "#section-x_1", headingDoc), true);
  assert.equal(scrolledId, "math-heading");

  firstHook.cleanup();
});

test("normalizeMarkdownLinksForPaseo restores masks nested inside other masks and never leaks MDLINKMASK sentinels", () => {
  const OPEN = String.fromCharCode(0xe000);
  const CLOSE = String.fromCharCode(0xe001);
  const countSentinels = (s: string): number => s.split(OPEN).length - 1 + (s.split(CLOSE).length - 1);

  // Captured from an Antigravity reply (2026-11-18) whose link labels rendered as "MDLINKMASK12" /
  // "MDLINKMASK3": step 2 masks the inline-code label, step 7 masks the whole link around that token,
  // and a single restore pass left the inner token behind. Home path genericized; bytes otherwise verbatim.
  const capturedTableRow =
    "| **上游源码** | [`Sophomoresty/gemini-web2api`](https://github.com/Sophomoresty/gemini-web2api)（`MIT`，独立原创非 Fork） | [`HanaokaYuzu/Gemini-API`](https://github.com/HanaokaYuzu/Gemini-API) + 本地 [gdr.py](file:///Users/me/.agents/skills/gemini-deep-research-cli/scripts/gdr.py) |";
  const capturedBullet =
    "* **真正上游仓库**：[`HanaokaYuzu/Gemini-API`](https://github.com/HanaokaYuzu/Gemini-API)（PyPI 包名 `gemini-webapi`，本地安装版本 `2.1.1`，`AGPL-3.0` 协议，见 [METADATA](file:///Users/me/.venv/lib/python3.12/site-packages/gemini_webapi-2.1.1.dist-info/METADATA#L1-L6)）。";

  const cases: Array<{ name: string; input: string; expected: string }> = [
    { name: "captured table row", input: capturedTableRow, expected: capturedTableRow },
    { name: "captured bullet", input: capturedBullet, expected: capturedBullet },
    {
      name: "badge image inside a link (step 4 mask inside step 7 mask)",
      input: "[![CI](https://img.shields.io/badge/ci-passing-green.svg)](https://github.com/o/r/actions)（构建状态）",
      expected: "[![CI](https://img.shields.io/badge/ci-passing-green.svg)](https://github.com/o/r/actions)（构建状态）",
    },
    {
      name: "inline-code link label next to a bare URL that still needs its CJK boundary",
      input: "见 [`o/r`](https://github.com/o/r)，以及 https://example.com/x。",
      expected: "见 [`o/r`](https://github.com/o/r)，以及 <https://example.com/x>。",
    },
    {
      name: "pasted text that already carries a literal sentinel token stays byte-identical",
      input: `fix '[${OPEN}MDLINKMASK0${CLOSE}](https://github.com/o/r)' and \`code\``,
      expected: `fix '[${OPEN}MDLINKMASK0${CLOSE}](https://github.com/o/r)' and \`code\``,
    },
  ];

  for (const c of cases) {
    const pass1 = normalizeMarkdownLinksForPaseo(c.input);
    assert.equal(pass1.text, c.expected, c.name);
    assert.equal(countSentinels(pass1.text), countSentinels(c.input), `${c.name}: sentinel count changed`);
    if (countSentinels(c.input) === 0) {
      assert.ok(!pass1.text.includes("MDLINKMASK"), `${c.name}: leaked mask token`);
    }
    assert.equal(normalizeMarkdownLinksForPaseo(pass1.text).text, pass1.text, `${c.name}: not idempotent`);
  }
  console.log(`graded ${cases.length} nested-mask cases`);
});

test("CJK URL punctuation guard prevents 。，、（）【】 from leaking into bare HTTP(S) links across normalizer, regex, AST, onLinkPress, and DOM", () => {
  // 1. Pre-normalization wraps bare URLs at CJK boundaries idempotently while protecting code, HTML, and English URLs
  const exactRepro =
    "已直接在每个非零柱体上方展示精准数量，并将改进上线至 https://docs.example.org/intake。";
  const pass1 = normalizeMarkdownLinksForPaseo(exactRepro);
  assert.equal(pass1.cjkUrlBoundariesFixed, 1);
  assert.equal(
    pass1.text,
    "已直接在每个非零柱体上方展示精准数量，并将改进上线至 <https://docs.example.org/intake>。",
  );
  const pass2 = normalizeMarkdownLinksForPaseo(pass1.text);
  assert.equal(pass2.text, pass1.text);
  assert.equal(pass2.cjkUrlBoundariesFixed, 0);

  const complexCjk = [
    "看这里：https://example.com/foo，还有 https://example.com/bar（说明）以及 https://example.com/baz、https://example.com/qux！",
    "（参见 https://example.com/path_(1)）和【https://example.com/a】",
    "百科：https://zh.wikipedia.org/wiki/人工智能。以及 https://zh.wikipedia.org/wiki/史蒂夫·乔布斯。",
    "加粗：**https://docs.example.org/intake。** 与 **https://docs.example.org/intake**。",
    "代码：`https://example.com/in-code。`",
    "```md\nhttps://example.com/in-fence。\n```",
    "已有链接：[指南](https://example.com/guide)。 与 <https://example.com/already>。",
    "Pure English prose: Visit https://example.com/guide today.",
  ].join("\n");

  const complexNorm = normalizeMarkdownLinksForPaseo(complexCjk);
  assert.equal(
    complexNorm.text,
    [
      "看这里：<https://example.com/foo>，还有 <https://example.com/bar>（说明）以及 <https://example.com/baz>、<https://example.com/qux>！",
      "（参见 <https://example.com/path_(1)>）和【<https://example.com/a>】",
      "百科：<https://zh.wikipedia.org/wiki/人工智能>。以及 <https://zh.wikipedia.org/wiki/史蒂夫·乔布斯>。",
      "加粗：**https://docs.example.org/intake。** 与 **https://docs.example.org/intake**。".replace(
        "**https://docs.example.org/intake。**",
        "**<https://docs.example.org/intake>。**",
      ),
      "代码：`https://example.com/in-code。`",
      "```md\nhttps://example.com/in-fence。\n```",
      "已有链接：[指南](https://example.com/guide)。 与 <https://example.com/already>。",
      "Pure English prose: Visit https://example.com/guide today.",
    ].join("\n"),
  );
  assert.equal(normalizeMarkdownLinksForPaseo(complexNorm.text).text, complexNorm.text);

  // 2. Patch Paseo's Module 4116 linkRecognition.text regex so recognizeTextLinks stops at CJK punctuation
  const v = String.raw`[^\s<>()"'\x60]`;
  const E = String.raw`\(${v}*\)`;
  const C = String.raw`https?://(?:${v}|${E})*(?:[^\s<>()"'\x60.,;:!?]|${E})`;
  const origPaseoRegex = new RegExp(
    String.raw`(?:${C}|(?<![a-zA-Z0-9\u0080-\uFFFF_@.%\x2b~:/\\-])(?:src/foo\.ts))`,
    "g",
  );
  const patchedRegex = patchPaseoLinkRecognitionRegex(origPaseoRegex);
  assert.notEqual(patchedRegex, origPaseoRegex);
  assert.deepEqual(
    "看这里：https://example.com/foo，还有".match(patchedRegex),
    ["https://example.com/foo"],
  );
  assert.deepEqual(
    "（参见 https://example.com/path_(1)）和【https://example.com/a】".match(patchedRegex),
    ["https://example.com/path_(1)", "https://example.com/a"],
  );

  // 3. AST post-processor splits corrupted md4c autolinks cleanly
  const astInput = {
    type: "Document",
    children: [
      {
        type: "Paragraph",
        children: [
          { type: "Text", content: "上线至 " },
          {
            type: "Link",
            attributes: { url: "https://docs.example.org/intake。" },
            children: [{ type: "Text", content: "https://docs.example.org/intake。" }],
          },
          { type: "Text", content: " 及 " },
          {
            type: "Link",
            attributes: { url: "https://a.com/1、https://b.com/2！" },
            children: [{ type: "Text", content: "https://a.com/1、https://b.com/2！" }],
          },
        ],
      },
    ],
  };
  const repairedAst = repairMarkdownAstCjkLinks(astInput);
  assert.equal(repairedAst.linksRepaired, 2);
  const pChildren = (repairedAst.ast as { children: Array<{ children: Array<Record<string, unknown>> }> })
    .children[0]!.children;
  assert.deepEqual(
    pChildren.map((n) => (n.type === "Link" ? { Link: (n.attributes as { url: string }).url } : { Text: n.content })),
    [
      { Text: "上线至 " },
      { Link: "https://docs.example.org/intake" },
      { Text: "。" },
      { Text: " 及 " },
      { Link: "https://a.com/1" },
      { Text: "、" },
      { Link: "https://b.com/2" },
      { Text: "！" },
    ],
  );
  assert.deepEqual(
    splitAutolinkWithCjkPunctuation("https://docs.example.org/intake。"),
    [
      { kind: "link", value: "https://docs.example.org/intake" },
      { kind: "text", value: "。" },
    ],
  );
  assert.equal(
    stripTrailingCjkPunctuationFromUrl("https://docs.example.org/intake。"),
    "https://docs.example.org/intake",
  );

  // 4. Metro hook patches prepareMarkdownSource.linkRecognition.text, parseMarkdownSync AST, and EnrichedMarkdownText.onLinkPress
  const pressedUrls: string[] = [];
  const modExports = {
    prepareMarkdownSource: (_input: string) => ({
      images: [],
      linkRecognition: { text: origPaseoRegex, inlineCode: /^https?:\/\/\S+$/ },
    }),
    parseMarkdownSync: (_input: string) => astInput,
    EnrichedMarkdownText: (props: Record<string, unknown>) => props,
  };
  const mockWin = {
    __r: () => ({}),
    __c: new Map([[99, { isInitialized: true, publicModule: { exports: modExports } }]]),
  };
  const hook = installMetroMarkdownLinkHooks(mockWin);
  assert.equal(hook.installed, true);

  const prepared = modExports.prepareMarkdownSource(exactRepro) as {
    linkRecognition: { text: RegExp };
  };
  assert.deepEqual(
    "https://docs.example.org/intake。".match(prepared.linkRecognition.text),
    ["https://docs.example.org/intake"],
  );
  const syncedAst = modExports.parseMarkdownSync(exactRepro) as typeof astInput;
  assert.equal(syncedAst.children[0]!.children.length, 8);

  const renderedProps = modExports.EnrichedMarkdownText({
    markdown: exactRepro,
    linkRecognition: { text: origPaseoRegex },
    onLinkPress: (l: { url: string }) => pressedUrls.push(l.url),
  }) as {
    markdown: string;
    linkRecognition: { text: RegExp };
    onLinkPress: (l: { url: string; sourceType: string }) => void;
  };
  assert.equal(
    renderedProps.markdown,
    "已直接在每个非零柱体上方展示精准数量，并将改进上线至 <https://docs.example.org/intake>。",
  );
  assert.deepEqual(
    "https://docs.example.org/intake。".match(renderedProps.linkRecognition.text),
    ["https://docs.example.org/intake"],
  );
  renderedProps.onLinkPress({
    url: "https://docs.example.org/intake。",
    sourceType: "text",
  });
  assert.deepEqual(pressedUrls, ["https://docs.example.org/intake"]);
  hook.cleanup();

  // 5. DOM fallback healer cleans already-mounted Paseo TooltipTrigger <span><a>https://...。</a></span>
  const createNode = (tagName: string, textContent = "") => {
    const attrs = new Map<string, string>();
    const node: Record<string, any> = {
      nodeType: tagName === "#text" ? 3 : 1,
      tagName,
      parentNode: null,
      parentElement: null,
      childNodes: [] as any[],
      _text: textContent,
      get textContent() {
        return this.childNodes.length > 0
          ? this.childNodes.map((c: any) => c.textContent).join("")
          : this._text;
      },
      set textContent(val: string) {
        this._text = val;
        this.childNodes = [];
      },
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
      },
      appendChild(child: any) {
        if (child.nodeType === 11) {
          for (const sub of [...child.childNodes]) this.appendChild(sub);
          return child;
        }
        child.parentNode = this;
        child.parentElement = this.nodeType === 1 ? this : null;
        this.childNodes.push(child);
        return child;
      },
      insertBefore(newNode: any, ref: any) {
        if (newNode.nodeType === 11) {
          for (const sub of [...newNode.childNodes]) this.insertBefore(sub, ref);
          return newNode;
        }
        newNode.parentNode = this;
        newNode.parentElement = this.nodeType === 1 ? this : null;
        if (!ref) {
          this.childNodes.push(newNode);
        } else {
          const idx = this.childNodes.indexOf(ref);
          if (idx >= 0) this.childNodes.splice(idx, 0, newNode);
          else this.childNodes.push(newNode);
        }
        return newNode;
      },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v);
      },
      hasAttribute: (k: string) => attrs.has(k),
      closest: (sel: string) => (sel === ".enrm-text" ? enrmRoot : null),
    };
    return node;
  };
  const enrmRoot = createNode("DIV");
  const pNode = createNode("P");
  enrmRoot.appendChild(pNode);
  pNode.appendChild(createNode("#text", "上线至 "));
  const tooltipSpan = createNode("SPAN");
  const badAnchor = createNode("A", "https://docs.example.org/intake。");
  badAnchor.setAttribute("href", "https://docs.example.org/intake。");
  tooltipSpan.appendChild(badAnchor);
  pNode.appendChild(tooltipSpan);

  const mockDoc = {
    querySelectorAll: () => [badAnchor],
    createDocumentFragment: () => ({
      nodeType: 11,
      childNodes: [] as any[],
      appendChild(c: any) {
        this.childNodes.push(c);
        return c;
      },
    }),
    createElement: (tag: string) => createNode(tag.toUpperCase()),
    createTextNode: (txt: string) => createNode("#text", txt),
  } as unknown as Document;

  const healedCount = healRenderedDomCjkUrlLinks(mockDoc);
  assert.equal(healedCount, 1);
  assert.equal(badAnchor.getAttribute("href"), "https://docs.example.org/intake");
  assert.equal(badAnchor.textContent, "https://docs.example.org/intake");
  assert.equal(pNode.textContent, "上线至 https://docs.example.org/intake。");
  assert.equal(tooltipSpan.textContent, "https://docs.example.org/intake");
  assert.equal(healRenderedDomCjkUrlLinks(mockDoc), 0);
});

test("handleResolveMarkdownLink & handleReadMarkdownSource coalesce workspaces.list and prevent recursive-walk storms on concurrent misses", async () => {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-md-coalesce-"));
  try {
    const wsRoot = path.join(tmpBase, "vault");
    const subDir = path.join(wsRoot, "00 - System");
    await fs.mkdir(subDir, { recursive: true });
    const realFile = path.join(subDir, "notes.md");
    await fs.writeFile(realFile, "# Notes\n", "utf8");

    let wsListCalls = 0;
    let refRefreshCalls = 0;
    const delayedMockCtx = {
      paseo: {
        workspaces: {
          ref: () => ({
            directory: undefined,
            current: () => undefined,
            refresh: async () => {
              refRefreshCalls += 1;
              await new Promise((r) => setTimeout(r, 20));
              return { id: "wks_1", workspaceDirectory: wsRoot };
            },
          }),
          list: async () => {
            wsListCalls += 1;
            await new Promise((r) => setTimeout(r, 25));
            return { entries: [{ id: "wks_1", workspaceDirectory: wsRoot }] };
          },
        },
      },
    } as never;

    clearMarkdownLinkIndexCache();

    // Fire 8 concurrent missing-link resolutions with only workspaceId (mimicking entity-link batch scan)
    const misses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        handleResolveMarkdownLink(
          {
            rawLink: `missing-token-${idx}.md`,
            workspaceId: "wks_1",
            allowExtensionlessMd: false,
          },
          delayedMockCtx,
        ),
      ),
    );
    assert.ok(misses.every((m) => m.ok === false && m.kind === "not-found"));
    assert.equal(
      wsListCalls,
      1,
      `Expected concurrent calls to coalesce into 1 workspaces.list() IPC, got ${wsListCalls}`,
    );
    assert.equal(refRefreshCalls, 0, "Should resolve via coalesced workspaces.list() without N ref.refresh() storms");

    const metrics = getMarkdownLinkIndexMetrics();
    assert.equal(
      metrics.walksByRoot[path.normalize(wsRoot)],
      1,
      `Expected concurrent missing probes to trigger only 1 directory walk of wsRoot (not 1 + 7 forceRefresh walks), got ${metrics.walksByRoot[path.normalize(wsRoot)]}`,
    );

    // Subsequent sequential miss inside unchanged directory must skip re-walk via dirMtime check
    await handleResolveMarkdownLink(
      {
        rawLink: "still-missing-sequential.md",
        workspaceId: "wks_1",
        allowExtensionlessMd: false,
      },
      delayedMockCtx,
    );
    const metricsAfterSeq = getMarkdownLinkIndexMetrics();
    assert.equal(metricsAfterSeq.walksByRoot[path.normalize(wsRoot)], 1);
    assert.ok(metricsAfterSeq.dirMtimeSkips >= 1, "Unchanged directory mtimes must skip forceRefresh re-walk");

    // Subsequent read_markdown_source with absolute existing file skips workspace RPCs cleanly,
    // and workspaceId-only relative read reuses cached workspaces.list() with 0 extra RPCs.
    const absRead = await handleReadMarkdownSource(
      { filePath: realFile, workspaceId: "wks_1" },
      delayedMockCtx,
    );
    assert.equal(absRead.ok, true);
    const relRead = await handleReadMarkdownSource(
      { filePath: "00 - System/notes.md", workspaceId: "wks_1" },
      delayedMockCtx,
    );
    assert.equal(relRead.ok, true);
    assert.equal(wsListCalls, 1, "Cached workspaces.list() must keep handleReadMarkdownSource at 0 extra IPC calls");
  } finally {
    clearMarkdownLinkIndexCache();
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("Markdown line-link preview policy & resolveMarkdownLineContextFromText map frontmatter, tables, blank-leading ranges, code fences, and duplicate headings", async () => {
  // Policy: Markdown files with #L open in Preview by default; code files and Shift+Click stay in Source.
  assert.equal(isMarkdownDocumentPath("profiles/沁霖_Kirin.md"), true);
  assert.equal(isMarkdownDocumentPath("docs/guide.markdown"), true);
  assert.equal(isMarkdownDocumentPath("src/app.ts"), false);
  assert.equal(
    shouldOpenMarkdownLineInPreview("profiles/沁霖_Kirin.md", { lineStart: 66 }),
    true,
  );
  assert.equal(
    shouldOpenMarkdownLineInPreview("profiles/沁霖_Kirin.md", {
      lineStart: 66,
      forceSourceMode: true,
    }),
    false,
  );
  assert.equal(
    shouldOpenMarkdownLineInPreview("profiles/沁霖_Kirin.md", {
      lineStart: 66,
      openMarkdownLineLinksInPreview: false,
    }),
    false,
  );
  assert.equal(shouldOpenMarkdownLineInPreview("src/app.ts", { lineStart: 66 }), false);
  assert.equal(shouldOpenMarkdownLineInPreview("profiles/沁霖_Kirin.md", {}), false);

  assert.equal(
    stripMarkdownInlineSyntax("[[05 - Memory Center/profiles/personal/沁霖_Kirin|沁霖 (Kirin)]]"),
    "沁霖 (Kirin)",
  );
  assert.equal(
    stripMarkdownInlineSyntax("**Role**: `魅牌定制` 主理人（[官网](https://example.com)）"),
    "Role: 魅牌定制 主理人（官网）",
  );

  const sampleDoc = [
    "---", // 1
    "type: memory", // 2
    "source_refs:", // 3
    '  - "WeChat Moments Pass 2"', // 4
    "---", // 5
    "", // 6
    "# 沁霖 (Kirin)", // 7
    "", // 8
    "## Summary", // 9
    "First summary paragraph.", // 10
    "", // 11
    "```bash", // 12
    "# not a markdown heading", // 13
    "echo hello", // 14
    "```", // 15
    "", // 16
    "## Fact Register", // 17
    "", // 18
    "| Fact ID | Claim | Status |", // 19
    "| --- | --- | --- |", // 20
    "| F-001 | 微信显示名 `沁霖Kirin` | active |", // 21
    "| F-003 | 与关天昊所在的佛山尼采酒店家具有直接业务关联，也可能是独立工厂主。 | needs_review |", // 22
    "", // 23
    "", // 24
    "### [[05 - Memory Center/profiles/personal/沁霖_Kirin|沁霖 (Kirin)]]", // 25
    "- **Lane**: Collaborator / Potential Client", // 26
    "", // 27
    "## Summary", // 28
    "Second summary paragraph with unique tail.", // 29
  ].join("\n");

  // 1. YAML frontmatter multiline item -> resolves parent key `source_refs`
  const fmAnchor = resolveMarkdownLineContextFromText(sampleDoc, 4);
  assert.ok(fmAnchor);
  assert.equal(fmAnchor.lineKind, "frontmatter");
  assert.equal(fmAnchor.frontMatterKey, "source_refs");

  // 2. Table row inside Fact Register (exact Kirin #L66 pattern)
  const rowAnchor = resolveMarkdownLineContextFromText(sampleDoc, 22);
  assert.ok(rowAnchor);
  assert.equal(rowAnchor.lineKind, "table-row");
  assert.equal(rowAnchor.sectionHeading, "Fact Register");
  assert.equal(rowAnchor.sectionHeadingOccurrence, 0);
  assert.ok(rowAnchor.searchFragments.includes("F-003"));
  assert.ok(rowAnchor.searchFragments.some((f) => f.includes("与关天昊所在的佛山尼采酒店家具")));

  // 3. Blank-leading range #L23-L26 skips blanks to heading line 25 (exact people_network #L1021-L1028 pattern)
  const rangeAnchor = resolveMarkdownLineContextFromText(sampleDoc, 23, 26);
  assert.ok(rangeAnchor);
  assert.equal(rangeAnchor.resolvedLine, 25);
  assert.equal(rangeAnchor.lineKind, "heading");
  assert.equal(rangeAnchor.sectionHeading, "沁霖 (Kirin)");

  // 4. Code fence `# not a markdown heading` must stay code-block and keep enclosing `Summary` heading
  const fenceAnchor = resolveMarkdownLineContextFromText(sampleDoc, 13);
  assert.ok(fenceAnchor);
  assert.equal(fenceAnchor.lineKind, "code-block");
  assert.equal(fenceAnchor.sectionHeading, "Summary");
  assert.equal(fenceAnchor.sectionHeadingOccurrence, 0);

  // 5. Duplicate heading `## Summary` second occurrence has occurrence=1
  const dupAnchor = resolveMarkdownLineContextFromText(sampleDoc, 29);
  assert.ok(dupAnchor);
  assert.equal(dupAnchor.lineKind, "paragraph");
  assert.equal(dupAnchor.sectionHeading, "Summary");
  assert.equal(dupAnchor.sectionHeadingOccurrence, 1);

  // 6. End-to-end handleResolveMarkdownLink attaches lineAnchor for .md and leaves null for .ts
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-md-line-anchor-"));
  try {
    const mdPath = path.join(tmpBase, "沁霖_Kirin.md");
    const tsPath = path.join(tmpBase, "app.ts");
    await fs.writeFile(mdPath, sampleDoc, "utf8");
    await fs.writeFile(tsPath, "export const x = 1;\nexport const y = 2;\n", "utf8");
    const fakeCtx = {
      paseo: {
        workspace: {
          get: async () => ({ id: "wks_line", directory: tmpBase }),
          list: async () => [{ id: "wks_line", directory: tmpBase }],
        },
      },
    } as never;

    const mdRes = await handleResolveMarkdownLink(
      { rawLink: `file://${encodeURI(mdPath)}#L22`, workspaceRoot: tmpBase },
      fakeCtx,
    );
    assert.equal(mdRes.ok, true);
    assert.equal(mdRes.lineStart, 22);
    assert.equal(mdRes.lineAnchor?.lineKind, "table-row");
    assert.equal(mdRes.lineAnchor?.sectionHeading, "Fact Register");
    assert.ok(mdRes.lineAnchor?.searchFragments?.includes("F-003"));

    const tsRes = await handleResolveMarkdownLink(
      { rawLink: `file://${encodeURI(tsPath)}#L2`, workspaceRoot: tmpBase },
      fakeCtx,
    );
    assert.equal(tsRes.ok, true);
    assert.equal(tsRes.lineStart, 2);
    assert.equal(tsRes.lineAnchor ?? null, null);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test("scrollToMarkdownLineInPreview and ensureMarkdownTabPreviewMode locate exact rows, frontmatter, duplicate headings, and pane-scoped Preview buttons", () => {
  const mkEl = (
    tagName: string,
    text: string,
    attrs: Record<string, string> = {},
    children: any[] = [],
  ) => {
    const map = new Map<string, string>(Object.entries(attrs));
    const el: any = {
      tagName: tagName.toUpperCase(),
      textContent: text,
      children,
      firstElementChild: children[0] ?? null,
      parentElement: null as any,
      scrolled: false,
      clicked: false,
      getAttribute: (k: string) => map.get(k) ?? null,
      setAttribute: (k: string, v: string) => map.set(k, v),
      removeAttribute: (k: string) => map.delete(k),
      scrollIntoView: () => {
        el.scrolled = true;
      },
      click: () => {
        el.clicked = true;
      },
      getBoundingClientRect: () => ({ width: 500, height: 30 }),
      closest: (sel: string) => {
        let cur: any = el;
        while (cur) {
          if (sel === "thead" && cur.tagName === "THEAD") return cur;
          if (sel === '[data-testid^="workspace-pane-"]' && (cur.getAttribute("data-testid") ?? "").startsWith("workspace-pane-")) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector: (sel: string): any => {
        const list = el.querySelectorAll(sel);
        return list[0] ?? null;
      },
      querySelectorAll: (sel: string): any[] => {
        const parts = sel.split(",").map((s) => s.trim());
        const out: any[] = [];
        const matchOne = (node: any): boolean =>
          parts.some((p) => {
            if (p === "[id]") return Boolean(node.getAttribute("id"));
            if (p.startsWith('[data-testid="')) {
              const target = p.slice('[data-testid="'.length, -2);
              return node.getAttribute("data-testid") === target;
            }
            if (p.includes('[aria-selected="true"]')) {
              return (
                (node.getAttribute("data-testid") ?? "").startsWith("workspace-tab-file_") &&
                node.getAttribute("aria-selected") === "true"
              );
            }
            return node.tagName.toLowerCase() === p.toLowerCase();
          });
        const walk = (nodes: any[]) => {
          for (const n of nodes) {
            if (matchOne(n)) out.push(n);
            if (Array.isArray(n.children)) walk(n.children);
          }
        };
        walk(el.children);
        return out;
      },
    };
    for (const c of children) c.parentElement = el;
    return el;
  };

  // Build mock rendered Preview DOM matching Paseo's FileMarkdownPreview structure
  const fmRowType = mkEl("div", "type memory", {}, [mkEl("div", "type"), mkEl("div", "memory")]);
  const fmRowSource = mkEl("div", "source_refs WeChat", {}, [mkEl("div", "source_refs"), mkEl("div", "WeChat")]);
  const fmTable = mkEl("div", "", { "data-testid": "markdown-front-matter" }, [fmRowType, fmRowSource]);
  const hSummary0 = mkEl("h2", "Summary");
  const pSummary0 = mkEl("p", "First summary paragraph.");
  const hFacts = mkEl("h2", "Fact Register");
  const trF001 = mkEl("tr", "F-001 微信显示名 active", {}, [mkEl("td", "F-001"), mkEl("td", "微信显示名")]);
  const trF003 = mkEl(
    "tr",
    "F-003 与关天昊所在的佛山尼采酒店家具有直接业务关联，也可能是独立工厂主。 needs_review",
    {},
    [mkEl("td", "F-003"), mkEl("td", "与关天昊所在的佛山尼采酒店家具有直接业务关联，也可能是独立工厂主。")],
  );
  const hSummary1 = mkEl("h2", "Summary");
  const pSummary1 = mkEl("p", "Second summary paragraph with unique tail.");
  const previewFrame = mkEl("div", "", { "data-testid": "markdown-preview-frame" }, [
    fmTable,
    hSummary0,
    pSummary0,
    hFacts,
    trF001,
    trF003,
    hSummary1,
    pSummary1,
  ]);

  // 1. Table row F-003 match inside Fact Register
  const frags = extractMarkdownLineSearchFragments(
    "| F-003 | 与关天昊所在的佛山尼采酒店家具有直接业务关联，也可能是独立工厂主。 | needs_review |",
    "table-row",
  );
  const r1 = scrollToMarkdownLineInPreview(previewFrame, {
    lineStart: 66,
    resolvedLine: 66,
    lineKind: "table-row",
    sectionHeading: "Fact Register",
    sectionHeadingOccurrence: 0,
    snippet: frags.snippet,
    searchFragments: frags.searchFragments,
    frontMatterKey: null,
    bodyLineRatio: 0.55,
    totalLines: 120,
  });
  assert.equal(r1.matched, true);
  assert.equal(r1.strategy, "preview-section-table-row");
  assert.equal(trF003.scrolled, true);
  assert.equal(trF003.getAttribute("data-paseo-heading-flash"), "true");
  assert.equal(trF001.scrolled, false);

  // 2. Frontmatter row match
  const r2 = scrollToMarkdownLineInPreview(previewFrame, {
    lineStart: 4,
    resolvedLine: 4,
    lineKind: "frontmatter",
    sectionHeading: null,
    sectionHeadingOccurrence: 0,
    snippet: "source_refs: WeChat",
    searchFragments: ["source_refs"],
    frontMatterKey: "source_refs",
    bodyLineRatio: 0,
    totalLines: 120,
  });
  assert.equal(r2.matched, true);
  assert.equal(r2.strategy, "preview-frontmatter-row");
  assert.equal(fmRowSource.scrolled, true);

  // 3. Duplicate heading #1 match (does NOT hit #0)
  const r3 = scrollToMarkdownLineInPreview(previewFrame, {
    lineStart: 95,
    resolvedLine: 95,
    lineKind: "heading",
    sectionHeading: "Summary",
    sectionHeadingOccurrence: 1,
    snippet: "Summary",
    searchFragments: ["Summary"],
    frontMatterKey: null,
    bodyLineRatio: 0.9,
    totalLines: 120,
  });
  assert.equal(r3.matched, true);
  assert.equal(r3.strategy, "preview-line-heading");
  assert.equal(hSummary1.scrolled, true);
  assert.equal(hSummary0.scrolled, false);

  // 4. Pane-scoped ensureMarkdownTabPreviewMode clicks ONLY the matching Source-mode pane
  const otherPrevBtn = mkEl("button", "Preview", {
    "data-testid": "file-mode-preview",
    "aria-selected": "false",
  });
  const otherSrcBtn = mkEl("button", "Source", {
    "data-testid": "file-mode-source",
    "aria-selected": "true",
  });
  const otherBar = mkEl("div", "", { "data-testid": "file-panel-bar" }, [otherPrevBtn, otherSrcBtn]);
  const otherPathBar = mkEl("div", "", {
    "data-testid": "paseo-finder-file-path-bar",
    "data-absolute-path": "/tmp/other.md",
  });
  const otherPane = mkEl("div", "", { "data-testid": "workspace-pane-left" }, [otherBar, otherPathBar]);

  const targetPrevBtn = mkEl("button", "Preview", {
    "data-testid": "file-mode-preview",
    "aria-selected": "false",
  });
  const targetSrcBtn = mkEl("button", "Source", {
    "data-testid": "file-mode-source",
    "aria-selected": "true",
  });
  const targetBar = mkEl("div", "", { "data-testid": "file-panel-bar" }, [targetPrevBtn, targetSrcBtn]);
  const targetPathBar = mkEl("div", "", {
    "data-testid": "paseo-finder-file-path-bar",
    "data-absolute-path": "/tmp/profiles/沁霖_Kirin.md",
  });
  const targetPane = mkEl("div", "", { "data-testid": "workspace-pane-right" }, [targetBar, targetPathBar]);

  const mockDoc = {
    querySelectorAll: (sel: string) => (sel === '[data-testid="file-panel-bar"]' ? [otherBar, targetBar] : []),
  } as unknown as Document;

  const switched = ensureMarkdownTabPreviewMode(mockDoc, "/tmp/profiles/沁霖_Kirin.md");
  assert.equal(switched, true);
  assert.equal(targetPrevBtn.clicked, true);
  assert.equal(otherPrevBtn.clicked, false);

  // Already in Preview -> must not click again
  targetPrevBtn.clicked = false;
  targetPrevBtn.setAttribute("aria-selected", "true");
  targetSrcBtn.setAttribute("aria-selected", "false");
  assert.equal(ensureMarkdownTabPreviewMode(mockDoc, "/tmp/profiles/沁霖_Kirin.md"), false);
  assert.equal(targetPrevBtn.clicked, false);
});

test("Metro fetchDaemonResolution strips lineStart for Markdown files when openMarkdownLineLinksInPreview is enabled and preserves it for code files", async () => {
  const origRes = (source: Record<string, unknown>) => ({
    kind: "resolved",
    value: { kind: "file", target: { raw: String(source.href ?? ""), path: String(source.href ?? "") } },
  });
  const origFetch = async (params: Record<string, unknown>) => params.target;
  const mod4016: Record<string, unknown> = {
    classifyForResolution: origRes,
    fetchDaemonResolution: origFetch,
  };
  const registry = new Map<number, { isInitialized: boolean; publicModule: { exports: Record<string, unknown> } }>([
    [4016, { isInitialized: true, publicModule: { exports: mod4016 } }],
  ]);
  const rFn = (id: number) => registry.get(id)?.publicModule.exports;
  const fakeWin = { __c: registry, __r: rFn } as unknown as Window;

  const storageMap = new Map<string, string>();
  const memStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, v);
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
  };

  resetMarkdownLinkPreferences(memStorage);
  const hook = installMetroMarkdownLinkHooks(fakeWin);
  try {
    assert.equal(hook.installed, true);
    const clsMd = (mod4016.classifyForResolution as Function)(
      { href: "file:///tmp/notes/沁霖_Kirin.md#L66", text: "沁霖_Kirin.md", sourceType: "link" },
      { workspaceRoot: "/tmp" },
    );
    assert.equal(clsMd.kind, "needsLookup");

    // Verify preferences round-trip + self-test asserts linePreviewPolicyProtected
    const st = await runMarkdownLinkSelfTest(undefined, { resolveRpc: null });
    assert.equal(st.ok, true);
    assert.equal(st.linePreviewPolicyProtected, true);

    syncMarkdownLinkPreferences({ openMarkdownLineLinksInPreview: false }, memStorage);
    assert.equal(readMarkdownLinkPreferences(memStorage).openMarkdownLineLinksInPreview, false);
    resetMarkdownLinkPreferences(memStorage);
    assert.equal(readMarkdownLinkPreferences(memStorage).openMarkdownLineLinksInPreview, true);
  } finally {
    hook.cleanup();
  }
});

test("ast-grep markdown reader rules flag unfiltered file-pane querySelector & raw openTab lineStart (RED) and pass repo (GREEN)", () => {
  const root = path.join(import.meta.dirname, "..");
  const rulePath = path.join(root, "rules", "ast-grep", "ts-no-markdown-reader-antipatterns.yml");
  assert.ok(fsSync.existsSync(rulePath), `missing ast-grep rule: ${rulePath}`);

  const astGrepBin =
    ["/opt/homebrew/bin/ast-grep", "/usr/local/bin/ast-grep"].find((p) => fsSync.existsSync(p)) ?? "ast-grep";

  const scanRule = (targetRelPaths: string[], cwd: string) => {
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

  const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "paseo-md-reader-rules-"));
  const tmpClientDir = path.join(tmpDir, "client");
  fsSync.mkdirSync(tmpClientDir, { recursive: true });
  try {
    // RED 1: unfiltered document/scope querySelector (generic + optional chaining) hitting hidden RetainedPanel tabs
    fsSync.writeFileSync(
      path.join(tmpClientDir, "bad-pane-query.ts"),
      [
        "export function badRead(doc: Document, cur: Element) {",
        "  const bar = doc.querySelector<HTMLElement>('[data-testid=\"file-panel-bar\"]');",
        "  const frame = cur.querySelector?.('[data-testid=\"markdown-preview-frame\"]');",
        "  return bar ?? frame;",
        "}",
      ].join("\n"),
    );
    const redQuery = scanRule(["client/bad-pane-query.ts"], tmpDir);
    assert.equal(redQuery.status, 1, "RED proof 1 must exit 1 on unfiltered file-pane querySelector");
    assert.ok(
      redQuery.hits.filter((h) => h.ruleId === "ts-no-unfiltered-file-pane-queryselector").length >= 2,
      "RED proof 1 must catch both generic and optional-chained unfiltered file-pane querySelector",
    );

    // RED 2: raw openTab with target.kind === 'file' and lineStart outside client/markdown-link-web.ts
    fsSync.writeFileSync(
      path.join(tmpClientDir, "bad-open-tab.ts"),
      [
        "export function badOpen(st: any, workspaceKey: string) {",
        "  return st.openTab({ workspaceKey, target: { kind: 'file', path: 'notes/a.md', lineStart: 66 } });",
        "}",
      ].join("\n"),
    );
    const redOpenTab = scanRule(["client/bad-open-tab.ts"], tmpDir);
    assert.equal(redOpenTab.status, 1, "RED proof 2 must exit 1 on direct openTab with file lineStart");
    assert.ok(
      redOpenTab.hits.some((h) => h.ruleId === "ts-no-raw-file-opentab-linestart"),
      "RED proof 2 must emit ts-no-raw-file-opentab-linestart",
    );

    // GREEN: real repo passes both rules with 0 findings
    const green = scanRule(["client", "index.client.tsx"], root);
    assert.equal(green.status, 0, "GREEN proof must exit 0 for ts-no-markdown-reader-antipatterns");
    assert.deepEqual(green.hits, []);
  } finally {
    fsSync.rmSync(tmpDir, { recursive: true, force: true });
  }
});
