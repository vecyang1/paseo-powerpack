import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  SITE_PATH_ROUTES,
  describeSitePathWebMatch,
  extractHttpUrls,
  inferWebUrlForSitePath,
  isSiteRelativePathToken,
} from "../shared/site-path-web-link";
import { handleResolveMarkdownLink } from "../server/markdown-link-handlers";
import {
  collectConversationContextUrls,
  collectSameTurnContextUrls,
} from "../client/markdown-link-web";

test("every SITE_PATH_ROUTES example resolves through its own route and no earlier route shadows it", () => {
  assert.ok(SITE_PATH_ROUTES.length >= 8, `expected a populated registry, got ${SITE_PATH_ROUTES.length}`);
  for (const route of SITE_PATH_ROUTES) {
    const match = inferWebUrlForSitePath(route.example);
    assert.ok(match, `${route.id}: example ${route.example} did not resolve`);
    assert.equal(match.strategy, "platform-route", route.id);
    assert.equal(match.routeId, route.id, `${route.example} was claimed by ${match.routeId}`);
    assert.equal(match.url, new URL(route.example, route.origin).toString(), route.id);
  }
  console.log(`graded ${SITE_PATH_ROUTES.length} site-path routes`);
});

test("the reported Instagram inline-code path opens the Instagram post", () => {
  const match = inferWebUrlForSitePath("/p/DbYBm_xjv78/");
  assert.ok(match);
  assert.equal(match.url, "https://www.instagram.com/p/DbYBm_xjv78/");
  assert.equal(match.routeId, "instagram-post");
  assert.match(describeSitePathWebMatch(match), /instagram\.com\/p\/DbYBm_xjv78/);

  // Backticks and angle brackets an agent wraps around the token do not change the answer
  assert.equal(inferWebUrlForSitePath("`/p/DbYBm_xjv78/`")?.url, "https://www.instagram.com/p/DbYBm_xjv78/");
  assert.equal(inferWebUrlForSitePath("</reel/DbYBm_xjv78/>")?.url, "https://www.instagram.com/reel/DbYBm_xjv78/");
});

test("a URL already in the conversation outranks the platform registry", () => {
  const sameShortcode = inferWebUrlForSitePath("/p/DbYBm_xjv78/", {
    contextUrls: ["https://example.org/unrelated", "https://www.instagram.com/reel/DbYBm_xjv78/"],
  });
  assert.ok(sameShortcode);
  assert.equal(sameShortcode.strategy, "context-url");
  assert.equal(sameShortcode.url, "https://www.instagram.com/p/DbYBm_xjv78/");
  assert.equal(sameShortcode.evidenceUrl, "https://www.instagram.com/reel/DbYBm_xjv78/");

  // An all-digit reel id is Facebook by route, and the conversation agrees
  const fbReel = inferWebUrlForSitePath("/reel/1234567890123456", {
    contextUrls: ["https://www.facebook.com/reel/1234567890123456?mibextid=abc"],
  });
  assert.equal(fbReel?.strategy, "context-url");
  assert.equal(fbReel?.url, "https://www.facebook.com/reel/1234567890123456");

  // Unknown site: the distinctive slug ties the path to the page the agent was on
  const blog = inferWebUrlForSitePath("/blog/2026-11-17-launch-notes", {
    contextUrls: ["https://example.org/blog/2026-11-17-launch-notes?utm_source=x"],
  });
  assert.equal(blog?.url, "https://example.org/blog/2026-11-17-launch-notes");

  // Exact path equality is evidence even without a distinctive segment
  const exact = inferWebUrlForSitePath("/settings", {
    contextUrls: ["https://dash.example.org/settings"],
  });
  assert.equal(exact?.url, "https://dash.example.org/settings");
});

test("query strings and fragments survive, and the route registry needs the right query", () => {
  assert.equal(
    inferWebUrlForSitePath("/watch?v=dQw4w9WgXcQ&t=42#comments")?.url,
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42#comments",
  );
  assert.equal(inferWebUrlForSitePath("/watch?list=abc"), null);
  assert.equal(
    inferWebUrlForSitePath("/reel/1234567890123456")?.routeId,
    "facebook-reel",
    "an all-digit reel id must not be claimed by Instagram",
  );
});

test("the inference says no to local paths, weak evidence, and non-site tokens", () => {
  const noes: Array<[string, string[]?]> = [
    ["/Users/me/missing.md"],
    ["/users/me/missing.md"],
    ["/tmp/foo/bar"],
    ["/private/var/folders/x"],
    // Route-shaped but under a local root: only the filesystem-root rule keeps these local
    ["/private/p/DbYBm_xjv78/"],
    [["", "Users", "status", "1234567890"].join("/")],
    ["/Applications/Paseo.app"],
    ["/api/health"],
    ["/settings", ["https://example.com/dashboard"]],
    ["/docs/intro", ["https://example.com/guide/intro"]],
    ["//cdn.example.com/p/DbYBm_xjv78/"],
    ["./p/DbYBm_xjv78/"],
    ["p/DbYBm_xjv78/"],
    ["/p/has space/"],
    ["/"],
    [""],
  ];
  for (const [token, contextUrls] of noes) {
    assert.equal(
      inferWebUrlForSitePath(token, { contextUrls }),
      null,
      `expected no web match for ${JSON.stringify(token)}`,
    );
  }
  assert.equal(isSiteRelativePathToken("/p/DbYBm_xjv78/"), true);
  assert.equal(isSiteRelativePathToken("/Users/me/x.md"), false);
  // A first segment that exists on this machine is a local path, whatever its name
  assert.equal(
    inferWebUrlForSitePath("/p/DbYBm_xjv78/", { localRootExists: (seg) => seg === "p" }),
    null,
  );
  // Non-http context entries are ignored rather than trusted
  assert.equal(
    inferWebUrlForSitePath("/settings", { contextUrls: ["file:///settings", "javascript:alert(1)"] }),
    null,
  );
});

test("extractHttpUrls stops before CJK punctuation and dedupes", () => {
  const urls = extractHttpUrls(
    "先看 https://www.instagram.com/reel/DbYBm_xjv78/。再看 https://www.instagram.com/reel/DbYBm_xjv78/ 和 (https://x.com/a/status/1234567)",
  );
  assert.deepEqual(urls, [
    "https://www.instagram.com/reel/DbYBm_xjv78/",
    "https://x.com/a/status/1234567",
  ]);
  assert.deepEqual(extractHttpUrls(""), []);
});

test("handleResolveMarkdownLink keeps local files first, then answers site paths with kind=web", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "site-path-web-"));
  try {
    const ctx = {} as never;

    const web = await handleResolveMarkdownLink(
      { rawLink: "/p/DbYBm_xjv78/", workspaceRoot: tmpRoot },
      ctx,
    );
    assert.equal(web.ok, true);
    assert.equal(web.kind, "web");
    assert.equal(web.webUrl, "https://www.instagram.com/p/DbYBm_xjv78/");
    assert.equal(web.resolvedPath, null);
    assert.equal(web.matchedStrategy, "web-platform-route:instagram-post");
    assert.match(web.message, /instagram\.com\/p\/DbYBm_xjv78/);

    const withContext = await handleResolveMarkdownLink(
      {
        rawLink: "/blog/2026-11-17-launch-notes",
        workspaceRoot: tmpRoot,
        contextUrls: ["https://example.org/blog/2026-11-17-launch-notes"],
      },
      ctx,
    );
    assert.equal(withContext.kind, "web");
    assert.equal(withContext.webUrl, "https://example.org/blog/2026-11-17-launch-notes");
    assert.equal(withContext.matchedStrategy, "web-context-url");

    const optedOut = await handleResolveMarkdownLink(
      { rawLink: "/p/DbYBm_xjv78/", workspaceRoot: tmpRoot, allowSitePathWeb: false },
      ctx,
    );
    assert.equal(optedOut.ok, false);
    assert.equal(optedOut.kind, "not-found");
    assert.equal(optedOut.message, 'No matching file found for "/p/DbYBm_xjv78/"');

    // The token matches the Instagram route AND a local note exists: the local note wins
    assert.equal(inferWebUrlForSitePath("/p/DbYBm_xjv78")?.routeId, "instagram-post");
    await fs.mkdir(path.join(tmpRoot, "p"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "p", "DbYBm_xjv78.md"), "# local\n");
    const local = await handleResolveMarkdownLink(
      { rawLink: "/p/DbYBm_xjv78", workspaceRoot: tmpRoot },
      ctx,
    );
    assert.notEqual(local.kind, "web", `local file must win, got ${local.matchedStrategy}`);
    assert.equal(local.kind, "file");
    assert.ok(local.resolvedPath?.endsWith(path.join("p", "DbYBm_xjv78.md")));

    // A missing local absolute path still reports not-found, never a web page
    const missingLocal = await handleResolveMarkdownLink(
      { rawLink: path.join(tmpRoot, "nope", "missing.md"), workspaceRoot: tmpRoot },
      ctx,
    );
    assert.equal(missingLocal.kind, "not-found");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("collectConversationContextUrls reads the clicked turn first, then earlier turns", () => {
  const MESSAGE = '[data-testid="assistant-message"], [data-testid="user-message"]';

  class FakeEl {
    children: FakeEl[] = [];
    parent: FakeEl | null = null;
    ownerDocument: FakeDoc | null = null;
    testId: string | null;
    text: string;
    href: string | null;
    constructor(testId: string | null, text = "", href: string | null = null) {
      this.testId = testId;
      this.text = text;
      this.href = href;
    }
    add(child: FakeEl): FakeEl {
      child.parent = this;
      this.children.push(child);
      return child;
    }
    get textContent(): string {
      return this.text + this.children.map((c) => c.textContent).join("");
    }
    getAttribute(name: string): string | null {
      if (name === "href") return this.href;
      if (name === "data-testid") return this.testId;
      return null;
    }
    matches(selector: string): boolean {
      if (selector === MESSAGE) {
        return this.testId === "assistant-message" || this.testId === "user-message";
      }
      if (selector === "a[href]") return this.href !== null;
      return false;
    }
    closest(selector: string): FakeEl | null {
      let cur: FakeEl | null = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parent;
      }
      return null;
    }
    querySelectorAll(selector: string): FakeEl[] {
      const out: FakeEl[] = [];
      const walk = (el: FakeEl) => {
        for (const c of el.children) {
          if (c.matches(selector)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }
  class FakeDoc {
    root: FakeEl;
    constructor(root: FakeEl) {
      this.root = root;
    }
    querySelectorAll(selector: string): FakeEl[] {
      return this.root.querySelectorAll(selector);
    }
  }

  const root = new FakeEl(null);
  const doc = new FakeDoc(root);
  const older = root.add(new FakeEl("user-message", "see https://older.example.com/a1b2c3d4"));
  const earlier = root.add(new FakeEl("assistant-message", "opened "));
  earlier.add(new FakeEl(null, "the reel", "https://www.instagram.com/reel/DbYBm_xjv78/"));
  const current = root.add(new FakeEl("assistant-message", "改用帖子详情页 "));
  const anchor = current.add(new FakeEl(null, "/p/DbYBm_xjv78/", "/p/DbYBm_xjv78/"));
  root.add(new FakeEl("assistant-message", "later https://later.example.com/z9y8x7"));
  for (const el of [root, older, earlier, current, anchor]) el.ownerDocument = doc;

  const urls = collectConversationContextUrls(anchor as never);
  assert.deepEqual(urls, [
    "https://www.instagram.com/reel/DbYBm_xjv78/",
    "https://older.example.com/a1b2c3d4",
    "https://later.example.com/z9y8x7",
  ]);
  assert.equal(
    inferWebUrlForSitePath("/p/DbYBm_xjv78/", { contextUrls: urls })?.strategy,
    "context-url",
  );
  // collectSameTurnContextUrls returns strictly URLs in the clicked turn (empty here)
  assert.deepEqual(collectSameTurnContextUrls(anchor as never), []);
});

test("regressions: blocks cross-origin slug hijack, cross-turn generic route bleed, and over-broad platform routes", () => {
  // 1. Cross-origin sharesSegment hijack (thread 70d3368): lowercase hyphenated product slug
  // must NOT graft `/go/merchant-glance` or `/merchant-glance/` onto `apps.apple.com`
  const appleStoreContext = ["https://apps.apple.com/us/app/merchant-glance/id6796377172"];
  assert.equal(
    inferWebUrlForSitePath("/go/merchant-glance", { contextUrls: appleStoreContext }),
    null,
  );
  assert.equal(
    inferWebUrlForSitePath("/merchant-glance/", { contextUrls: appleStoreContext }),
    null,
  );

  // 2. Cross-turn generic route bleed (threads 5f2ef37 & 26f1291): `/api/health` in a turn
  // about `kol.example.net` must NOT open `https://collabsend.com/api/health` from an earlier turn
  assert.equal(
    inferWebUrlForSitePath("/api/health", {
      contextUrls: ["https://kol.example.net/runs", "https://collabsend.com/api/health"],
      sameTurnContextUrls: ["https://kol.example.net/runs"],
    }),
    null,
  );
  assert.equal(
    inferWebUrlForSitePath("/api/health", {
      contextUrls: ["https://collabsend.com/api/health"],
      sameTurnContextUrls: [],
    }),
    null,
  );
  // Same-turn exact URL still resolves cleanly
  assert.equal(
    inferWebUrlForSitePath("/api/health", {
      contextUrls: ["https://collabsend.com/api/health"],
      sameTurnContextUrls: ["https://collabsend.com/api/health"],
    })?.url,
    "https://collabsend.com/api/health",
  );
  // Non-generic path with matching context URL still works
  assert.equal(
    inferWebUrlForSitePath("/boards/brands", {
      contextUrls: ["https://viralmap.example.com/boards/brands"],
    })?.url,
    "https://viralmap.example.com/boards/brands",
  );

  // 3. Over-broad platform routes must NOT produce 404 Instagram/LinkedIn/GitHub URLs
  for (const falseRoute of [
    "/posts/my-article",
    "/posts/hello-world",
    "/company/about",
    "/company/careers",
    "/in/progress",
    "/in/stock",
    "/p/b8df7f9af8db4c44b9398139ef5e851d",
    "/docs/tv/guide",
    "/blog/p/my-post-slug",
    "/api/v1/actions/run",
    "/v1/users/issues",
    "/01-characters/yaxiaochai/tree",
    "/app/dashboard/releases",
  ]) {
    assert.equal(
      inferWebUrlForSitePath(falseRoute),
      null,
      `expected platform-route rejection for ${falseRoute}`,
    );
  }

  // Real LinkedIn activity post & GitHub PR path still resolve cleanly
  assert.equal(
    inferWebUrlForSitePath("/posts/satyanadella_ai-activity-7123456789012345678-abcd")?.routeId,
    "linkedin",
  );
  assert.equal(
    inferWebUrlForSitePath("/getpaseo/paseo/pull/7493")?.routeId,
    "github",
  );
});
