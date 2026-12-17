import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearSessionDirectoryForTests,
  collectVisibleMessageReferencedTokens,
  enhanceTimelineAgentMentions,
  ingestSessionLineageResponse,
  openLineageTarget,
  registerExternalConversationDrawerOpener,
  resolveSessionReference,
  syncSessionDirectoryFromMetro,
} from "../client/session-lineage-web";
import {
  handleManageSessionLineage,
  resolveExternalAntigravityConversationNode,
} from "../server/agent-history-handlers";

function createDomStubs() {
  class StubElement {
    tagName: string;
    attrs = new Map<string, string>();
    style: Record<string, string> = {};
    children: Array<StubElement | StubText> = [];
    parentNode: StubElement | null = null;
    listeners = new Map<string, Array<(ev: unknown) => void>>();

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }

    get parentElement(): StubElement | null {
      return this.parentNode;
    }

    get firstChild(): StubElement | StubText | null {
      return this.children[0] ?? null;
    }

    get childNodes(): Array<StubElement | StubText> {
      return this.children;
    }

    get nodeType(): number {
      return 1;
    }

    get textContent(): string {
      return this.children.map((c) => c.textContent).join("");
    }

    set textContent(val: string) {
      this.children = val ? [new StubText(val, this)] : [];
    }

    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }

    getAttribute(k: string): string | null {
      return this.attrs.get(k) ?? null;
    }

    hasAttribute(k: string): boolean {
      return this.attrs.has(k);
    }

    removeAttribute(k: string) {
      this.attrs.delete(k);
    }

    appendChild<T extends StubElement | StubText>(node: T): T {
      node.parentNode = this;
      this.children.push(node);
      return node;
    }

    insertBefore<T extends StubElement | StubText>(node: T, ref: StubElement | StubText | null): T {
      node.parentNode = this;
      if (!ref) {
        this.children.push(node);
        return node;
      }
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }

    addEventListener(type: string, cb: (ev: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }

    dispatchClick() {
      for (const cb of this.listeners.get("click") ?? []) {
        cb({ preventDefault() {}, stopPropagation() {} });
      }
    }

    matchesSelector(sel: string): boolean {
      for (const part of sel.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (part === "a[href]") {
          if (this.tagName === "A" && this.attrs.has("href")) return true;
        } else if (part === "code" || part === "pre" || part === "a" || part === "button") {
          if (this.tagName === part.toUpperCase()) return true;
        } else if (part.startsWith("[") && part.endsWith("]")) {
          const inner = part.slice(1, -1);
          const eqIdx = inner.indexOf("=");
          if (eqIdx > 0) {
            const attrName = inner.slice(0, eqIdx).replace(/\^$/, "");
            const attrVal = inner.slice(eqIdx + 1).replace(/^"|"$/g, "");
            const actual = this.attrs.get(attrName);
            if (actual !== undefined) {
              if (inner.includes("^=")) {
                if (actual.startsWith(attrVal)) return true;
              } else if (actual === attrVal) {
                return true;
              }
            }
          } else if (this.attrs.has(inner)) {
            return true;
          }
        }
      }
      return false;
    }

    closest(sel: string): StubElement | null {
      let cur: StubElement | null = this;
      while (cur) {
        if (cur.matchesSelector(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll(sel: string): StubElement[] {
      const out: StubElement[] = [];
      const walk = (el: StubElement) => {
        for (const ch of el.children) {
          if (ch instanceof StubElement) {
            if (ch.matchesSelector(sel)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }

    querySelector(sel: string): StubElement | null {
      return this.querySelectorAll(sel)[0] ?? null;
    }

    getClientRects() {
      return [{ left: 0, right: 100, top: 0, bottom: 20 }];
    }
  }

  class StubText {
    nodeValue: string;
    parentNode: StubElement | null;
    constructor(val: string, parent: StubElement | null = null) {
      this.nodeValue = val;
      this.parentNode = parent;
    }
    get nodeType(): number {
      return 3;
    }
    get textContent(): string {
      return this.nodeValue;
    }
  }

  const root = new StubElement("body");
  const doc = {
    body: root,
    documentElement: new StubElement("html"),
    createElement: (tag: string) => new StubElement(tag),
    createTextNode: (t: string) => new StubText(t),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    querySelector: (sel: string) => root.querySelector(sel),
  };

  return { StubElement, StubText, root, doc };
}

test("referenced sessions 1: resolveExternalAntigravityConversationNode extracts clean title from transcript & summary", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ext-conv-"));
  try {
    const cidIde = "11112222-3333-4444-5555-666677778888";
    const logsDir = path.join(tmpHome, ".gemini", "antigravity", "brain", cidIde, ".system_generated", "logs");
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(
      path.join(logsDir, "transcript.jsonl"),
      `${JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST> <system starter prompt in paseo> blah </system>\n<user prompt>: Compare ManyChat alternatives for IG DM </USER_REQUEST>",
      })}\n`,
      "utf8",
    );

    const resolvedFull = await resolveExternalAntigravityConversationNode(cidIde, { homeDir: tmpHome });
    assert.ok(resolvedFull);
    assert.equal(resolvedFull.agentId, cidIde);
    assert.equal(resolvedFull.externalSource, "antigravity-ide");
    assert.equal(resolvedFull.workspaceId, "");
    assert.ok(resolvedFull.agentTitle.includes("Compare ManyChat alternatives for IG DM"));

    const resolvedPrefix = await resolveExternalAntigravityConversationNode("11112222", { homeDir: tmpHome });
    assert.equal(resolvedPrefix?.agentId, cidIde);

    const cidCli = "aaaa1111-2222-3333-4444-555566667777";
    const cliDir = path.join(tmpHome, ".gemini", "antigravity-cli", "conversation_vault", "transcript_shelf", cidCli);
    await fs.mkdir(cliDir, { recursive: true });
    await fs.writeFile(path.join(cliDir, "summary.md"), "# Social Tracker Integration\nDetails...", "utf8");

    const resolvedSummary = await resolveExternalAntigravityConversationNode("aaaa1111", { homeDir: tmpHome });
    assert.ok(resolvedSummary);
    assert.equal(resolvedSummary.externalSource, "antigravity-cli");
    assert.equal(resolvedSummary.agentTitle, "Social Tracker Integration");
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("referenced sessions 2: handleManageSessionLineage resolves older Paseo sessions past 260 cap and external IDE conversations", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-ref-lineage-"));
  const prevHome = process.env.HOME;
  const prevPaseoHome = process.env.PASEO_HOME;

  const olderAgentId = "a1b2c3d4-0000-4000-8000-000000000271";
  const olderConvId = "f00d1234-0000-4000-8000-000000000271";
  const olderWorkspaceId = "wks_older_target_001";
  const externalIdeCid = "e5f6a7b8-0000-4000-8000-000000000999";

  try {
    const paseoDir = path.join(tmpHome, ".paseo");
    const agentsRoot = path.join(paseoDir, "agents");
    const projectsDir = path.join(paseoDir, "projects");
    await fs.mkdir(projectsDir, { recursive: true });

    // Create 265 synthetic newer agent directories so the target older session ranks strictly past the 260 directory cap
    const baseMs = Date.parse("2026-12-16T10:00:00.000Z");
    const syntheticCount = 265;
    await Promise.all(
      Array.from({ length: syntheticCount }, async (_, idx) => {
        const padded = String(idx + 1).padStart(4, "0");
        const agentId = `00000000-0000-4000-8000-00000000${padded}`;
        const bucketDir = path.join(agentsRoot, `synth-dir-${padded}`);
        await fs.mkdir(bucketDir, { recursive: true });
        const ts = new Date(baseMs + idx * 1000).toISOString();
        await fs.writeFile(
          path.join(bucketDir, `${agentId}.json`),
          JSON.stringify({
            id: agentId,
            workspaceId: `wks_synth_${padded}`,
            provider: "antigravity",
            title: `Synthetic session ${padded}`,
            lastStatus: "idle",
            createdAt: ts,
            updatedAt: ts,
            lastActivityAt: ts,
          }),
          "utf8",
        );
      }),
    );

    // Target older Paseo session strictly older than all 265 synthetic sessions
    const olderBucketDir = path.join(agentsRoot, "older-target-dir");
    await fs.mkdir(olderBucketDir, { recursive: true });
    await fs.writeFile(
      path.join(olderBucketDir, `${olderAgentId}.json`),
      JSON.stringify({
        id: olderAgentId,
        workspaceId: olderWorkspaceId,
        provider: "antigravity",
        title: "Older architecture docs thread",
        lastStatus: "idle",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:00:00.000Z",
        persistence: {
          sessionId: `plugin:${JSON.stringify({ version: 1, data: { conversationId: olderConvId } })}`,
        },
      }),
      "utf8",
    );

    await fs.writeFile(
      path.join(projectsDir, "workspaces.json"),
      JSON.stringify([{ id: olderWorkspaceId, title: "Older architecture docs thread" }]),
      "utf8",
    );

    // External Antigravity IDE conversation transcript under isolated tmpHome
    const ideLogsDir = path.join(
      tmpHome,
      ".gemini",
      "antigravity",
      "brain",
      externalIdeCid,
      ".system_generated",
      "logs",
    );
    await fs.mkdir(ideLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(ideLogsDir, "transcript.jsonl"),
      `${JSON.stringify({
        type: "USER_INPUT",
        content: "<USER_REQUEST> Evaluate calendar sync integrations for team workflow </USER_REQUEST>",
      })}\n`,
      "utf8",
    );

    process.env.HOME = tmpHome;
    process.env.PASEO_HOME = paseoDir;

    const mockCtx = {
      paseo: {
        workspaces: {
          ref: () => ({ setTitle: async () => {} }),
        },
      },
    } as never;
    const res = await handleManageSessionLineage(
      {
        action: "inspect",
        referencedIds: [olderConvId, externalIdeCid],
      },
      mockCtx,
    );

    assert.equal(res.ok, true);
    const baseDirectory = (res.directory ?? []).slice(0, 260);
    assert.equal(
      baseDirectory.some((n) => n.agentId === olderAgentId),
      false,
      "Older target session must sit strictly beyond the 260 directory cap before reference resolution",
    );

    const refs = res.referencedNodes ?? [];
    const paseoRef = refs.find((n) => n.providerSessionId === olderConvId);
    assert.ok(paseoRef, "Older Paseo session beyond 260 directory cap must resolve in referencedNodes");
    assert.equal(paseoRef.agentId, olderAgentId);
    assert.equal(paseoRef.workspaceId, olderWorkspaceId);

    const ideRef = refs.find((n) => n.agentId === externalIdeCid);
    assert.ok(ideRef, "External Antigravity IDE conversation must resolve in referencedNodes");
    assert.equal(ideRef.externalSource, "antigravity-ide");
    assert.ok(ideRef.agentTitle.includes("Evaluate calendar sync integrations"));
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("referenced sessions 3: upgrades conversation:// links into inline session pills, preserves subagent links, and routes external vs Paseo clicks", async () => {
  clearSessionDirectoryForTests();
  const { StubElement, StubText, root, doc } = createDomStubs();

  const currentNode = {
    agentId: "7f2cef4c-0000-4000-8000-000000000001",
    shortId: "7f2cef4",
    agentTitle: "Compare ManyChat alternatives",
    workspaceId: "wks_manychat",
    workspaceTitle: "Compare ManyChat alternatives",
    projectId: null,
    projectName: "Workspace Hub",
    status: "done",
    provider: "antigravity",
    model: "gemini-4-carbon-high",
    providerSessionId: "2165150f-0000-4000-8000-000000000001",
    createdAt: null,
    updatedAt: null,
    briefPath: null,
    reportPath: null,
    reportExists: false,
    notionUrl: null,
    notionTaskId: null,
  };

  const paseoPeer = {
    ...currentNode,
    agentId: "a1b2c3d4-0000-4000-8000-000000000271",
    shortId: "a1b2c3d4",
    agentTitle: "build solution work with docs in instead of in chat history",
    workspaceId: "wks_older_target_001",
    workspaceTitle: "build solution work with docs in instead of in chat history",
    providerSessionId: "f00d1234-0000-4000-8000-000000000271",
    relationKind: "referenced" as const,
  };

  const externalIdePeer = {
    ...currentNode,
    agentId: "e5f6a7b8-0000-4000-8000-000000000999",
    shortId: "e5f6a7b8",
    agentTitle: "do i need? https://example.org/blog/integrations",
    workspaceId: "",
    workspaceTitle: "do i need? https://example.org/blog/integrations",
    projectName: "Antigravity IDE",
    provider: "antigravity-ide",
    providerSessionId: "e5f6a7b8-0000-4000-8000-000000000999",
    externalSource: "antigravity-ide" as const,
    relationKind: "referenced" as const,
  };

  ingestSessionLineageResponse({
    ok: true,
    action: "inspect",
    current: currentNode,
    parent: null,
    siblings: [],
    children: [],
    directory: [currentNode],
    referencedNodes: [paseoPeer, externalIdePeer],
    reconcileSummary: {
      untitledFound: 0,
      renamedCount: 0,
      unlinkedFound: 0,
      linkedCount: 0,
      renamedWorkspaces: [],
    },
    message: "ok",
    durationMs: 1,
  });

  const msg = new StubElement("div");
  msg.setAttribute("data-testid", "assistant-message");

  const linkIde = new StubElement("a");
  linkIde.setAttribute("href", "conversation://e5f6a7b8-0000-4000-8000-000000000999");
  linkIde.appendChild(new StubText("e5f6a7b8", linkIde));
  // Simulate pre-existing badge from subagents-tree-web so we prove it gets deduped cleanly
  const staleBadge = new StubElement("span");
  staleBadge.setAttribute("data-testid", "paseo-finder-conv-link-badge");
  staleBadge.appendChild(new StubText(" ↗", staleBadge));
  linkIde.appendChild(staleBadge);

  const linkPaseo = new StubElement("a");
  linkPaseo.setAttribute("href", "conversation://f00d1234-0000-4000-8000-000000000271");
  linkPaseo.appendChild(new StubText("f00d1234", linkPaseo));

  const linkSub = new StubElement("a");
  linkSub.setAttribute("href", "conversation://subagent-1111-2222");
  linkSub.setAttribute("data-vec-subagent-cid", "subagent-1111-2222");
  linkSub.appendChild(new StubText("DeepInvestigator", linkSub));

  msg.appendChild(linkIde);
  msg.appendChild(linkPaseo);
  msg.appendChild(linkSub);
  root.appendChild(msg);

  const collected = collectVisibleMessageReferencedTokens(doc as unknown as Document, {
    navigator: { language: "zh-CN" },
  } as unknown as Window, currentNode.agentId);
  assert.ok(collected.includes("e5f6a7b8-0000-4000-8000-000000000999"));
  assert.ok(collected.includes("f00d1234-0000-4000-8000-000000000271"));

  const navigated: string[] = [];
  const openedExternal: string[] = [];
  registerExternalConversationDrawerOpener((cid) => openedExternal.push(cid));

  const mockWin = {
    navigator: { language: "zh-CN" },
    sessionStorage: new Map<string, string>(),
    __c: new Map([
      [
        1,
        {
          isInitialized: true,
          publicModule: {
            exports: {
              navigateToAgent: (opts: { agentId: string }) => navigated.push(opts.agentId),
              useSessionStore: {
                getState: () => ({
                  sessions: {
                    srv_local: {
                      agents: new Map([
                        [
                          "deadbeef-0000-4000-8000-000000000001",
                          {
                            id: "deadbeef-0000-4000-8000-000000000001",
                            workspaceId: "wks_metro",
                            title: "Metro Session",
                            persistence: {
                              sessionId:
                                'plugin:{"version":1,"data":{"conversationId":"cafe1234-0000-4000-8000-000000000002"}}',
                            },
                          },
                        ],
                      ]),
                      workspaces: new Map([["wks_metro", { title: "Metro Session" }]]),
                      projects: new Map(),
                    },
                  },
                }),
              },
            },
          },
        },
      ],
    ]),
  } as unknown as Window;

  syncSessionDirectoryFromMetro(mockWin);
  assert.equal(
    resolveSessionReference("cafe1234")?.agentId,
    "deadbeef-0000-4000-8000-000000000001",
    "syncSessionDirectoryFromMetro must index providerSessionId",
  );

  const refs = enhanceTimelineAgentMentions(null, doc as unknown as Document, mockWin);
  assert.equal(refs.length, 2, "Both Paseo and external IDE referenced sessions must be returned for the lineage bar");

  // Subagent link untouched
  assert.equal(linkSub.hasAttribute("data-vec-session-pill"), false);

  // IDE link upgraded into rich session pill without duplicate ↗
  assert.equal(linkIde.getAttribute("data-vec-session-pill"), externalIdePeer.agentId);
  assert.equal(linkIde.querySelector('[data-testid="paseo-finder-conv-link-badge"]'), null);
  assert.ok(linkIde.querySelector("[data-vec-session-pill-dot]"));
  const ideMeta = linkIde.querySelector("[data-vec-session-pill-meta]");
  assert.ok(ideMeta?.textContent.includes("do i need?"));
  assert.ok(ideMeta?.textContent.endsWith("↗"));

  // Paseo link upgraded into rich session pill
  assert.equal(linkPaseo.getAttribute("data-vec-session-pill"), paseoPeer.agentId);
  const paseoMeta = linkPaseo.querySelector("[data-vec-session-pill-meta]");
  assert.ok(paseoMeta?.textContent.includes("build solution work"));

  // Click routing: external IDE -> drawer opener; Paseo -> navigateToAgent
  linkIde.dispatchClick();
  assert.deepEqual(openedExternal, [externalIdePeer.agentId]);

  linkPaseo.dispatchClick();
  assert.ok(navigated.includes(paseoPeer.agentId));

  // openLineageTarget helper respects externalSource
  assert.equal(openLineageTarget(externalIdePeer, doc as unknown as Document, mockWin), true);
  assert.equal(openedExternal.length, 2);
});
