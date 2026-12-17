import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  FLAP_LEDGER_DISPLAY_PATH,
  FLAP_REPORT_FAIL_BASE_BACKOFF_MS,
  FLAP_REPORT_FAIL_MAX_BACKOFF_MS,
  FLAP_REPORT_HEARTBEAT_INTERVAL_MS,
  FLAP_REPORT_MIN_CHANGE_INTERVAL_MS,
  FLAP_REPORT_RPC_TIMEOUT_MS,
  FlapReportSchema,
  computeFlapReportBackoffMs,
  detectClientKind,
  flapReportSignature,
  formatFlapEventKeyLabel,
  sanitizeFlapEvidenceToken,
  sanitizeRegistrationErrorFirstLine,
  shouldSendFlapReport,
  type FlapReport,
} from "../shared/flap-report";
import { recordFlapReport } from "../server/flap-report";

function makeSampleReport(overrides?: Partial<FlapReport>): FlapReport {
  return {
    instanceId: "win-alpha",
    role: "leader",
    protocol: 2,
    version: "1.9.7",
    buildId: "a1b2c3d4",
    clientKind: "electron",
    sidebarConflictMode: "active",
    registeredCount: 2,
    legacyPeerDetected: false,
    evidence: [],
    bucketWindowMs: 10_000,
    totalFlaps: 2,
    last10mTotal: 2,
    counts: {
      "sidebar-child-sessions|tab-block|remove|unknown": 1,
      "session-time|turn-footer|revert|native": 1,
    },
    last10mCounts: {
      "sidebar-child-sessions|tab-block|remove|unknown": 1,
      "session-time|turn-footer|revert|native": 1,
    },
    eventCounts: {},
    last10mEventCounts: {},
    lastFlapAt: "2026-12-14T08:00:00.000Z",
    ...overrides,
  };
}

test("FlapReportSchema validates bounds, clientKind, sidebarConflictMode, and rejects oversized or invalid payloads (RA-M7)", () => {
  const r1 = makeSampleReport();
  assert.doesNotThrow(() => FlapReportSchema.parse(r1));
  assert.equal(FLAP_LEDGER_DISPLAY_PATH, "~/.paseo/file-inspector-finder/flaps.json");

  assert.equal(detectClientKind("Mozilla/5.0 Electron/35.0.0 Chrome/134.0"), "electron");
  assert.equal(detectClientKind("Mozilla/5.0 HeadlessChrome/134.0"), "headless");
  // N5b: non-HeadlessChrome headless automation UAs
  assert.equal(detectClientKind("Mozilla/5.0 Playwright/1.50.0 Chrome/134.0"), "headless");
  assert.equal(detectClientKind("Mozilla/5.0 Puppeteer/24.0.0 Chrome/134.0"), "headless");
  assert.equal(detectClientKind("Mozilla/5.0 PhantomJS/2.1.1"), "headless");
  // N5c: Electron driven by headless / webdriver must report headless (not electron)
  assert.equal(detectClientKind("Mozilla/5.0 Electron/35.0.0 HeadlessChrome/134.0"), "headless");
  assert.equal(
    detectClientKind("Mozilla/5.0 Electron/35.0.0 Chrome/134.0", { navigator: { webdriver: true } }),
    "headless",
  );
  assert.equal(detectClientKind("Mozilla/5.0 Chrome/134.0", { navigator: { webdriver: true } }), "headless");
  assert.equal(detectClientKind("Mozilla/5.0 Safari/605.1.15"), "browser");

  const r2 = makeSampleReport({ lastFlapAt: "2026-12-14T08:05:00.000Z" });
  assert.equal(flapReportSignature(r1), flapReportSignature(r2));

  const r3 = makeSampleReport({ sidebarConflictMode: "stood-down" });
  assert.notEqual(flapReportSignature(r1), flapReportSignature(r3));

  // Wave 3.1 Item 7: failedInstallers additive field (max 16, affects signature)
  const rFailed = makeSampleReport({ failedInstallers: ["smart-clipboard-copy"] });
  assert.doesNotThrow(() => FlapReportSchema.parse(rFailed));
  assert.notEqual(flapReportSignature(r1), flapReportSignature(rFailed));
  assert.throws(() =>
    FlapReportSchema.parse(
      makeSampleReport({
        failedInstallers: Array.from({ length: 17 }, (_, i) => `inst-${i}`),
      }),
    ),
  );

  // Hotfix round 2 (M2): fallback registrationMode + sanitized first-line registrationError
  const rFallback = makeSampleReport({
    registrationMode: "fallback-single",
    registrationError: "TypeError: failed at [path]",
  });
  assert.doesNotThrow(() => FlapReportSchema.parse(rFallback));
  assert.notEqual(flapReportSignature(r1), flapReportSignature(rFallback));
  const cleanedErr = sanitizeRegistrationErrorFirstLine(
    new Error("boom at /Users/user/secret.ts for bob@example.com\nsecond line detail"),
  );
  assert.match(cleanedErr, /^Error: redacted#[0-9a-f]{8}$/, `D24: expected redacted hash, got: ${cleanedErr}`);
  assert.ok(!cleanedErr.includes("/Users/user"), `path leaked: ${cleanedErr}`);
  assert.ok(!cleanedErr.includes("bob@example.com"), `email leaked: ${cleanedErr}`);
  assert.ok(!cleanedErr.includes("second line"), `second line leaked: ${cleanedErr}`);

  // RA-M7: reject > 64 keys in counts
  const tooManyCounts: Record<string, number> = {};
  for (let i = 0; i < 65; i += 1) tooManyCounts[`m${i}|s|remove|unknown`] = 1;
  assert.throws(() => FlapReportSchema.parse(makeSampleReport({ counts: tooManyCounts })));

  // RA-M7: reject non-ISO-datetime lastFlapAt
  assert.throws(() => FlapReportSchema.parse(makeSampleReport({ lastFlapAt: "not-a-timestamp " + "x".repeat(500) })));

  // Sanitizer strips paths, usernames, and emails (RA-L5)
  const cleaned = sanitizeFlapEvidenceToken("/Users/user/secret/path/file.ts bob@example.com");
  assert.ok(!cleaned.includes("/Users/"), `expected path stripped, got: ${cleaned}`);
  assert.ok(!cleaned.includes("secret"), `expected path segment stripped, got: ${cleaned}`);
  assert.ok(!cleaned.includes("bob@example.com"), `expected email stripped, got: ${cleaned}`);
});

test("recordFlapReport sanitizes input on disk (kills M4), caps windows at 32 (RA-M7), and trims flaps.jsonl atomically", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-flap-report-"));
  try {
    const t0 = new Date("2026-12-14T08:00:00.000Z");

    // M4 killer: pass unsanitized paths/emails/spaces into recordFlapReport and assert persisted files are sanitized!
    const dirty = makeSampleReport({
      instanceId: "win /Users/user/id",
      evidence: ["replaced:/Users/user/secret.ts", "email:bob@example.com"],
      failedInstallers: [
        "bad /Users/user/mod.ts",
        "mail:bob@example.com",
        ...Array.from({ length: 20 }, (_, i) => `extra-${i}`),
      ],
      counts: { "mod /Users/user|surf|remove|unknown": 1 },
      last10mCounts: { "mod /Users/user|surf|remove|unknown": 1 },
    });
    const res1 = await recordFlapReport(dirty, { now: t0, dir: tmpDir });
    assert.equal(res1.ok, true);

    const latestText = await fs.readFile(path.join(tmpDir, "flaps.json"), "utf8");
    const jsonlText = await fs.readFile(path.join(tmpDir, "flaps.jsonl"), "utf8");
    for (const rawText of [latestText, jsonlText]) {
      assert.ok(!rawText.includes("/Users/user"), `M4: unsanitized path persisted: ${rawText}`);
      assert.ok(!rawText.includes("bob@example.com"), `M4: unsanitized email persisted: ${rawText}`);
    }
    const firstParsed = JSON.parse(latestText) as { windows: Array<FlapReport> };
    assert.ok(Array.isArray(firstParsed.windows[0].failedInstallers));
    assert.equal(
      firstParsed.windows[0].failedInstallers!.length,
      16,
      "failedInstallers must be capped at 16 entries on disk",
    );

    // RA-M7: write 40 distinct windows within 24h -> flaps.json must cap at <= 32 windows
    for (let i = 0; i < 40; i += 1) {
      await recordFlapReport(
        makeSampleReport({
          instanceId: `win-${i}`,
          clientKind: i % 2 === 0 ? "electron" : "headless",
          sidebarConflictMode: i === 39 ? "stood-down" : "active",
          totalFlaps: i,
          counts: { "mod|surf|remove|unknown": i },
        }),
        {
          now: new Date(t0.getTime() + (i + 1) * 1000),
          dir: tmpDir,
          maxBytes: 2_400,
          keepLines: 5,
        },
      );
    }

    const latestParsed = JSON.parse(await fs.readFile(path.join(tmpDir, "flaps.json"), "utf8")) as {
      updatedAt: string;
      windows: Array<FlapReport & { reportedAt: string }>;
    };
    assert.ok(
      latestParsed.windows.length <= 32,
      `RA-M7: expected <= 32 windows in flaps.json, got ${latestParsed.windows.length}`,
    );
    assert.equal(latestParsed.windows[0].instanceId, "win-39");
    assert.equal(latestParsed.windows[0].sidebarConflictMode, "stood-down");
    assert.equal(latestParsed.windows[0].clientKind, "headless");

    const jsonlAfterTrim = (await fs.readFile(path.join(tmpDir, "flaps.jsonl"), "utf8"))
      .trim()
      .split("\n");
    assert.ok(
      jsonlAfterTrim.length <= 6,
      `expected trimmed ledger <= 6 lines, got ${jsonlAfterTrim.length}`,
    );
    const lastRow = JSON.parse(jsonlAfterTrim[jsonlAfterTrim.length - 1]) as FlapReport;
    assert.equal(lastRow.totalFlaps, 39);

    // Ensure no leftover .tmp files in dir after atomic writes/trims
    const entries = await fs.readdir(tmpDir);
    assert.equal(entries.filter((e) => e.endsWith(".tmp")).length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("F8 allowlist error scrub, F9 mixed-version missing clientKind -> unknown, and Item 9 heartbeat/backoff math", async () => {
  // --- F8: Review A5 Q5 tricky shapes MUST ALL be redacted by allowlist ---
  const vectors: Array<[unknown, string[]]> = [
    [new TypeError("Cannot read properties of undefined (reading 'set')"), []],
    ["boom at /Users/user name/project/file.ts", ["user", "name", "project", "file.ts"]],
    ["boom at /Users/user middle name/x.js", ["user", "middle", "name"]],
    ["failed reading C:/Users/user/AppData/file.js", ["user", "AppData", "C:/"]],
    [`failed reading ${["C:", "Users", "user name", "file.js"].join("\\")}`, ["user", "name", "C:\\"]],
    ["unc \\\\corp-nas\\share\\secret\\doc.txt", ["corp-nas", "share", "secret"]],
    ["disk /Volumes/Backup SSD/private/db.sqlite", ["Backup", "SSD", "private"]],
    ["encoded %2FUsers%2Falice%2Fsecret and alice%40example.com", ["alice", "example", "%2F", "%40"]],
    ["tilde ~alice/secret/config", ["alice", "secret"]],
    ["local email name@localhost", ["name", "localhost"]],
    ['quoted title "Secret Session Alpha" failed', ["Secret", "Alpha"]],
    ["Cannot open 秘密会话标题 <script> alert", ["秘密会话标题", "<script>"]],
    ["failed at relative/secret/file.ts and file:///etc/passwd", ["relative", "secret", "file.ts", "passwd"]],
  ];
  for (const [input, forbidden] of vectors) {
    const out = sanitizeRegistrationErrorFirstLine(input);
    assert.ok(out.length > 0 && out.length <= 160, `unexpected length for ${String(input)}: ${out}`);
    for (const bad of forbidden) {
      assert.ok(!out.includes(bad), `F8 leaked "${bad}" from "${String(input)}" -> "${out}"`);
    }
  }
  const typeErrOut = sanitizeRegistrationErrorFirstLine(
    new TypeError("Cannot read properties of undefined (reading 'set')"),
  );
  assert.ok(
    typeErrOut.includes("TypeError") && typeErrOut.includes("reading 'set'"),
    `F8 must preserve safe JS error class & identifier: ${typeErrOut}`,
  );

  // --- F9: Mixed-version Wave-2 payload missing clientKind is accepted & stored as "unknown" (never "browser") ---
  const wave2Payload = makeSampleReport({
    registrationMode: "fallback-single",
    registrationError: "TypeError: boom at /Users/user name/project/file.ts 秘密标题",
  });
  delete (wave2Payload as Partial<FlapReport>).clientKind;
  const parsedWave2 = FlapReportSchema.parse(wave2Payload);
  assert.equal(parsedWave2.clientKind, undefined);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-flap-f9-"));
  try {
    await recordFlapReport(parsedWave2, { dir: tmpDir });
    const latest = JSON.parse(await fs.readFile(path.join(tmpDir, "flaps.json"), "utf8")) as {
      windows: Array<FlapReport>;
    };
    assert.equal(
      latest.windows[0].clientKind,
      "unknown",
      "F9: missing clientKind from Wave-2 client must be recorded as 'unknown', never 'browser'",
    );
    const persistedErr = latest.windows[0].registrationError ?? "";
    assert.ok(
      !persistedErr.includes("Jane") && !persistedErr.includes("Doe") && !persistedErr.includes("秘密标题"),
      `F8 server-side scrub must share allowlist sanitizer, got: ${persistedErr}`,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // --- Item 9: Heartbeat interval & exponential backoff without retry storms ---
  assert.ok(FLAP_REPORT_HEARTBEAT_INTERVAL_MS >= 60_000 && FLAP_REPORT_HEARTBEAT_INTERVAL_MS <= 10 * 60_000);
  assert.equal(FLAP_REPORT_MIN_CHANGE_INTERVAL_MS, 30_000);
  assert.equal(computeFlapReportBackoffMs(0), 0);
  assert.equal(computeFlapReportBackoffMs(1), FLAP_REPORT_FAIL_BASE_BACKOFF_MS);
  assert.ok(computeFlapReportBackoffMs(2) > computeFlapReportBackoffMs(1));
  assert.equal(computeFlapReportBackoffMs(20), FLAP_REPORT_FAIL_MAX_BACKOFF_MS);

  // Unchanged signature: skipped before heartbeat interval, sent at/after heartbeat interval
  const t0 = 1_700_000_000_000;
  assert.equal(
    shouldSendFlapReport({
      sig: "s1",
      lastSentSig: "s1",
      lastSentAtMs: t0,
      nowMs: t0 + FLAP_REPORT_HEARTBEAT_INTERVAL_MS - 1,
      inFlight: false,
      consecutiveFailures: 0,
      nextRetryAtMs: 0,
    }),
    false,
  );
  assert.equal(
    shouldSendFlapReport({
      sig: "s1",
      lastSentSig: "s1",
      lastSentAtMs: t0,
      nowMs: t0 + FLAP_REPORT_HEARTBEAT_INTERVAL_MS,
      inFlight: false,
      consecutiveFailures: 0,
      nextRetryAtMs: 0,
    }),
    true,
    "Item 9: unchanged signature must send heartbeat once FLAP_REPORT_HEARTBEAT_INTERVAL_MS elapses",
  );
  // Consecutive failure backoff suppresses retry storms even when signature changed
  assert.equal(
    shouldSendFlapReport({
      sig: "s2",
      lastSentSig: "s1",
      lastSentAtMs: t0,
      nowMs: t0 + 10_000,
      inFlight: false,
      consecutiveFailures: 2,
      nextRetryAtMs: t0 + 60_000,
    }),
    false,
    "Item 9: consecutive failure backoff must block retries until nextRetryAtMs",
  );
});

test("Round 4 D24 (R8): error class + fixed vocabulary scrub (no free text, secrets, hosts, IP, (at), full-width) & client/server parity", async () => {
  assert.equal(FLAP_REPORT_RPC_TIMEOUT_MS, 30_000);

  // Real JS engine error MUST stay verbatim and readable
  const realEngineErr = sanitizeRegistrationErrorFirstLine(
    new TypeError("Cannot read properties of undefined (reading 'set')"),
  );
  assert.equal(
    realEngineErr,
    "TypeError: Cannot read properties of undefined (reading 'set')",
    "D24: known V8 TypeError must stay verbatim",
  );

  // Known engine error with non-identifier quoted segment MUST NOT match -> redacted + short hash
  const badIdentErr = sanitizeRegistrationErrorFirstLine(
    new TypeError("Cannot read properties of undefined (reading 'secret/path')"),
  );
  assert.match(
    badIdentErr,
    /^TypeError: redacted#[0-9a-f]{8}$/,
    `D24: non-identifier quoted segment must fall back to redacted#<hash>, got: ${badIdentErr}`,
  );

  // Custom / private error class name MUST be normalized to "Error"
  class PrivateHostError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "PrivateHostError";
    }
  }
  const customClassOut = sanitizeRegistrationErrorFirstLine(new PrivateHostError("Cannot read properties of undefined (reading 'set')"));
  assert.equal(
    customClassOut,
    "Error: Cannot read properties of undefined (reading 'set')",
    `D24: unknown error class must become 'Error', got: ${customClassOut}`,
  );

  // Assemble secret-shaped tokens from fragments (never real or full literal credentials)
  const tokA = ["sk", "live", "AbCdEf987654"].join("-");
  const tokJwt = ["eyJ", "hbGciOiJIUzI1NiJ9", ".eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0", ".abcDef123"].join("");
  const fwSlash = "\uFF0F";
  const fwBackslash = "\uFF3C";

  // All Review A6 R8 leak shapes MUST collapse to `<Class>: redacted#<8hex>` with zero fragment leaks
  const leakVectors: Array<[unknown, string[]]> = [
    ["Secret Session Alpha crashed unexpectedly", ["Secret", "Session", "Alpha", "crashed"]],
    [new Error(`auth header rejected ${tokA} and ${tokJwt}`), ["sk", "live", "AbCdEf", "eyJ", "zdWI", "auth"]],
    ["connect refused by studio-box.local", ["studio", "box", "local"]],
    ["dial tcp 192.168.1.42:8080 refused", ["192", "168", "8080", "dial"]],
    ["owner alice(at)example.org unreachable", ["alice", "example", "org", "(at)"]],
    [`open ${fwSlash}Users${fwSlash}jane${fwSlash}doc`, ["Users", "sers", "jane", "doc"]],
    [`open C:${fwBackslash}Users${fwBackslash}jane`, ["Users", "jane"]],
    [new RangeError("custom internal free text for bob"), ["custom", "internal", "bob"]],
  ];
  for (const [input, forbidden] of leakVectors) {
    const out = sanitizeRegistrationErrorFirstLine(input);
    const expectedClass = input instanceof RangeError ? "RangeError" : "Error";
    assert.match(
      out,
      new RegExp(`^${expectedClass}: redacted#[0-9a-f]{8}$`),
      `D24: leak vector "${String(input)}" must become "${expectedClass}: redacted#<8hex>", got: "${out}"`,
    );
    for (const bad of forbidden) {
      assert.ok(!out.includes(bad), `D24 leaked "${bad}" from "${String(input)}" -> "${out}"`);
    }
    // Idempotency: server re-sanitizing client output must return the exact same string (same hash!)
    assert.equal(
      sanitizeRegistrationErrorFirstLine(out),
      out,
      `D24: sanitizer must be idempotent across client -> server boundary, got "${sanitizeRegistrationErrorFirstLine(out)}" vs "${out}"`,
    );
  }

  // Distinct unrecognized messages produce distinct short hashes
  const h1 = sanitizeRegistrationErrorFirstLine("unrecognized alpha");
  const h2 = sanitizeRegistrationErrorFirstLine("unrecognized beta");
  assert.notEqual(h1, h2, "D24: distinct unknown messages should produce distinct short hashes");

  // Server side uses the exact same function on persisted ledger rows
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-flap-d24-"));
  try {
    const rawHostErr = "connect refused by studio-box.local";
    const expected = sanitizeRegistrationErrorFirstLine(rawHostErr);
    await recordFlapReport(
      makeSampleReport({
        registrationMode: "fallback-single",
        registrationError: rawHostErr,
      }),
      { dir: tmpDir },
    );
    const latest = JSON.parse(await fs.readFile(path.join(tmpDir, "flaps.json"), "utf8")) as {
      windows: Array<FlapReport>;
    };
    assert.equal(latest.windows[0].registrationError, expected);
    assert.ok(!String(latest.windows[0].registrationError).includes("studio"));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Round 4 Item 7: B event keys (sync-cap, sync-backoff, foreign) persist verbatim & Settings labels handle known + unknown keys", async () => {
  const keys = [
    "session-time|turn-footer|sync-cap|self",
    "session-time|turn-footer|sync-backoff|foreign",
    "session-time|turn-footer|native-refresh|foreign",
  ] as const;

  const eventCounts: Record<string, number> = {
    [keys[0]]: 2,
    [keys[1]]: 1,
    [keys[2]]: 3,
  };
  const payload = makeSampleReport({
    eventCounts,
    last10mEventCounts: { ...eventCounts },
  });
  const parsed = FlapReportSchema.parse(payload);
  for (const k of keys) {
    assert.equal(parsed.eventCounts?.[k], eventCounts[k]);
    assert.equal(parsed.last10mEventCounts?.[k], eventCounts[k]);
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-flap-item7-"));
  try {
    await recordFlapReport(parsed, { dir: tmpDir });
    const latest = JSON.parse(await fs.readFile(path.join(tmpDir, "flaps.json"), "utf8")) as {
      windows: Array<FlapReport>;
    };
    const jsonlLine = (await fs.readFile(path.join(tmpDir, "flaps.jsonl"), "utf8")).trim().split("\n").pop()!;
    const jsonlRow = JSON.parse(jsonlLine) as FlapReport;
    for (const row of [latest.windows[0], jsonlRow]) {
      for (const k of keys) {
        assert.equal(row.eventCounts?.[k], eventCounts[k], `server must persist ${k} verbatim`);
        assert.equal(row.last10mEventCounts?.[k], eventCounts[k], `server must persist last10m ${k} verbatim`);
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Known labels (en + zh-CN) and raw-key fallback for unrecognized kind or writer (never blank!)
  const enLabels = {
    kinds: {
      "sync-cap": "sync frame cap",
      "sync-backoff": "sync backoff",
      "native-refresh": "native refresh",
    },
    writers: {
      self: "this copy",
      foreign: "other writer",
      native: "host",
    },
  };
  const zhLabels = {
    kinds: {
      "sync-cap": "同帧上限回退",
      "sync-backoff": "同帧退避",
      "native-refresh": "宿主刷新",
    },
    writers: {
      self: "本副本",
      foreign: "外部写入者",
      native: "宿主",
    },
  };

  const enCap = formatFlapEventKeyLabel(keys[0], enLabels);
  assert.ok(enCap.includes("sync frame cap") && enCap.includes("this copy"), `unexpected en sync-cap: ${enCap}`);
  const enBackoff = formatFlapEventKeyLabel(keys[1], enLabels);
  assert.ok(enBackoff.includes("sync backoff") && enBackoff.includes("other writer"), `unexpected en sync-backoff: ${enBackoff}`);
  const zhBackoff = formatFlapEventKeyLabel(keys[1], zhLabels);
  assert.ok(zhBackoff.includes("同帧退避") && zhBackoff.includes("外部写入者"), `unexpected zh sync-backoff: ${zhBackoff}`);

  // Unrecognized kind or writer MUST display the raw key verbatim (never blank)
  const unknownKindKey = "session-time|turn-footer|future-event|self";
  const unknownWriterKey = "session-time|turn-footer|sync-backoff|mystery-writer";
  const malformedKey = "raw-unstructured-key";
  assert.equal(formatFlapEventKeyLabel(unknownKindKey, enLabels), unknownKindKey);
  assert.equal(formatFlapEventKeyLabel(unknownWriterKey, enLabels), unknownWriterKey);
  assert.equal(formatFlapEventKeyLabel(malformedKey, enLabels), malformedKey);

  // Verify client/i18n.ts defines en + zh-CN strings for Item 7 + D22/D23 Settings tags
  const i18nPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../client/i18n.ts");
  const i18nSrc = await fs.readFile(i18nPath, "utf8");
  for (const needle of [
    'windowStabilityLegacyFormatTag: "older format"',
    'windowStabilityLegacyFormatTag: "旧格式"',
    'windowStabilityStopFailedTag: "stop failed"',
    'windowStabilityStopFailedTag: "停止失败"',
    'windowStabilityEventKindSyncCap: "sync frame cap"',
    'windowStabilityEventKindSyncCap: "同帧上限回退"',
    'windowStabilityEventKindSyncBackoff: "sync backoff"',
    'windowStabilityEventKindSyncBackoff: "同帧退避"',
    'windowStabilityEventWriterForeign: "other writer"',
    'windowStabilityEventWriterForeign: "外部写入者"',
  ]) {
    assert.ok(i18nSrc.includes(needle), `client/i18n.ts missing required label: ${needle}`);
  }
});

test("Round 5 N4: D24 vocabulary anchors (^/$) and identifier length cap (kills review A7 M10, M11, M12, M18)", () => {
  // Placeholder fragments assembled dynamically (no real values or full real-shaped literals)
  const fakePath = ["", "opt", "demo-dir", "notes.txt"].join("/");
  const fakeHost = ["demo", "host", "local"].join(".");
  const fakeMail = ["demo-user", "example.invalid"].join("@");
  const fakeTok = ["tok", "demo", "xyz987"].join("-");
  const longIdent = "a".repeat(120);

  // 1. Known pattern followed by trailing free text (kills M10: dropping `$` from `(reading '...')`)
  const trailingProbe = new TypeError(
    `Cannot read properties of undefined (reading 'set') at ${fakePath} SampleTitle`,
  );
  const trailingOut = sanitizeRegistrationErrorFirstLine(trailingProbe);
  assert.match(
    trailingOut,
    /^TypeError: redacted#[0-9a-f]{8}$/,
    `N4 (M10): trailing text after known pattern must redact, got: ${trailingOut}`,
  );
  assert.ok(!trailingOut.includes("SampleTitle") && !trailingOut.includes("demo-dir"));

  // 2. Leading free text before known pattern (kills M11: dropping `^` from `is not a function`)
  const leadingProbe = new TypeError(`SampleTitle at ${fakeHost}: foo is not a function`);
  const leadingOut = sanitizeRegistrationErrorFirstLine(leadingProbe);
  assert.match(
    leadingOut,
    /^TypeError: redacted#[0-9a-f]{8}$/,
    `N4 (M11): leading text before known pattern must redact, got: ${leadingOut}`,
  );
  assert.ok(!leadingOut.includes("SampleTitle") && !leadingOut.includes("demo"));

  // 3. Free text followed by `redacted#deadbeef` (kills M12: dropping `^` from `^redacted#[0-9a-f]{8}$`)
  const smuggledRedactedProbe = `${fakeMail} ${fakeTok} redacted#deadbeef`;
  const smuggledOut = sanitizeRegistrationErrorFirstLine(smuggledRedactedProbe);
  assert.match(
    smuggledOut,
    /^Error: redacted#[0-9a-f]{8}$/,
    `N4 (M12): free text before redacted# token must redact, got: ${smuggledOut}`,
  );
  assert.notEqual(
    smuggledOut,
    "Error: redacted#deadbeef",
    "N4 (M12): smuggled trailing redacted#deadbeef must not be accepted as canonical",
  );
  assert.ok(!smuggledOut.includes("demo-user") && !smuggledOut.includes("xyz987"));

  // 4. 120-character identifier in quoted and member-chain slots (kills M18: removing 40-char cap)
  const longReadingOut = sanitizeRegistrationErrorFirstLine(
    new TypeError(`Cannot read properties of undefined (reading '${longIdent}')`),
  );
  assert.match(
    longReadingOut,
    /^TypeError: redacted#[0-9a-f]{8}$/,
    `N4 (M18): 120-char identifier in reading slot must redact, got: ${longReadingOut}`,
  );
  assert.ok(!longReadingOut.includes("aaaaaaaaaa"));

  const longFnOut = sanitizeRegistrationErrorFirstLine(
    new TypeError(`${longIdent} is not a function`),
  );
  assert.match(
    longFnOut,
    /^TypeError: redacted#[0-9a-f]{8}$/,
    `N4 (M18): 120-char identifier in function slot must redact, got: ${longFnOut}`,
  );
  assert.ok(!longFnOut.includes("aaaaaaaaaa"));
});
