/**
 * Pure, zero-Node, Hermes-safe SSOT sanitizer for Antigravity leaked `<SYSTEM_MESSAGE>`
 * turn-boundary blocks inside `assistant_message` (`PLANNER_RESPONSE`) text.
 *
 * Root cause: in long multi-step Antigravity sessions with frequent background tasks
 * (`gemini-4-neon-xhigh`, `gemini-4-hydrogen-xhigh`, etc.), the model occasionally fails to
 * emit `<end_of_turn>` after a short status line and generates a synthetic `user` turn
 * boundary + Antigravity `<SYSTEM_MESSAGE>` task-completion envelope (sometimes truncated
 * mid-stream without `</SYSTEM_MESSAGE>`, repeated back-to-back, or followed by simulated
 * post-task commentary).
 *
 * Design invariants:
 * - Zero regex lookbehind (`(?<=...)`) so the bundle runs cleanly on mobile Hermes runtimes.
 * - O(1) fast-path skip for 99.99% of normal messages lacking `SYSTEM_MESSAGE>`.
 * - Fenced Markdown code blocks (` ``` ` / `~~~`) and prose mentions of `<SYSTEM_MESSAGE>`
 *   are preserved verbatim (zero false positives).
 * - Shared by client wire sanitizer (`client/web.ts`), live store shield
 *   (`client/timeline-history-shield-web.ts`), disk replay (`server/agent-history-handlers.ts`),
 *   and turn-timing fingerprint matching (`server/antigravity-step-timestamps.ts`).
 */

export type LeakedSystemMessageMatchKind =
  | "none"
  | "user_turn_boundary"
  | "preamble_envelope"
  | "bare_envelope";

export interface SanitizeAssistantMessageResult {
  text: string;
  changed: boolean;
  strippedCount: number;
  truncatedTail: boolean;
  matchKind: LeakedSystemMessageMatchKind;
}

const PREAMBLE_TEXT =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";

// Hermes-safe (ES2015, no lookbehind) detectors:
// Group 1 preserves a valid boundary prefix (newline or sentence punctuation) when present.
const USER_PREAMBLE_BOUNDARY_RE =
  /(^|\r?\n|[。！？.!?…」』)）\]])[ \t]*[uU]ser[ \t]*\r?\n[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s*It is provided by the system as important information to pay attention to\./g;

const USER_ENVELOPE_BOUNDARY_RE =
  /(^|\r?\n|[。！？.!?…」』)）\]])[ \t]*[uU]ser[ \t]*\r?\n[ \t]*<SYSTEM_MESSAGE>[ \t]*\r?\n(?:\[Message\]\s+timestamp=\S+\s+sender=|Reminder:\s+work efficiently\.|Stop hook blocked termination:|Task id ")/g;

const BARE_PREAMBLE_RE =
  /(^|\r?\n)[ \t]*The following is a <SYSTEM_MESSAGE> not actually sent by the user\.\s*It is provided by the system as important information to pay attention to\./g;

const BARE_ENVELOPE_RE =
  /(^|\r?\n)[ \t]*<SYSTEM_MESSAGE>[ \t]*\r?\n(?:\[Message\]\s+timestamp=\S+\s+sender=\S+\s+priority=\S+|Reminder:\s+work efficiently\.|Stop hook blocked termination:)/g;

const CLOSE_TAG = "</SYSTEM_MESSAGE>";

interface CharRange {
  start: number;
  end: number;
}

function findFencedCodeRanges(text: string): CharRange[] {
  const ranges: CharRange[] = [];
  if (!text.includes("```") && !text.includes("~~~")) return ranges;

  let pos = 0;
  const len = text.length;
  let openFenceChar = "";
  let openFenceLen = 0;
  let openStart = -1;

  while (pos < len) {
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = len;
    const rawLine = text.slice(pos, lineEnd).replace(/\r$/, "");
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);

    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const rest = fenceMatch[2] ?? "";
      const ch = marker[0]!;
      if (!openFenceChar) {
        // Opening backtick fences cannot contain backticks in their info string (CommonMark).
        if (ch === "~" || !rest.includes("`")) {
          openFenceChar = ch;
          openFenceLen = marker.length;
          openStart = pos;
        }
      } else if (ch === openFenceChar && marker.length >= openFenceLen && rest.trim() === "") {
        ranges.push({ start: openStart, end: lineEnd < len ? lineEnd + 1 : len });
        openFenceChar = "";
        openFenceLen = 0;
        openStart = -1;
      }
    }

    pos = lineEnd + 1;
  }

  if (openStart >= 0) {
    ranges.push({ start: openStart, end: len });
  }
  return ranges;
}

function isInsideRanges(index: number, ranges: readonly CharRange[]): boolean {
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i]!;
    if (index >= r.start && index < r.end) return true;
  }
  return false;
}

function findFirstOutsideFences(
  text: string,
  pattern: RegExp,
  fencedRanges: readonly CharRange[],
): { cutIndex: number; matchEnd: number } | null {
  pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    const prefix = m[1] ?? "";
    const keepPrefixLen = prefix === "\n" || prefix === "\r\n" ? 0 : prefix.length;
    const cutIndex = m.index + keepPrefixLen;
    if (!isInsideRanges(cutIndex, fencedRanges)) {
      return { cutIndex, matchEnd: m.index + m[0].length };
    }
  }
  return null;
}

function stripEnvelopeSpanFrom(
  text: string,
  cutIndex: number,
  afterTriggerIndex: number,
): { nextText: string; truncatedTail: boolean } {
  const closeIdx = text.indexOf(CLOSE_TAG, afterTriggerIndex);
  if (closeIdx === -1) {
    return {
      nextText: text.slice(0, cutIndex).trimEnd(),
      truncatedTail: true,
    };
  }
  let endIdx = closeIdx + CLOSE_TAG.length;
  while (endIdx < text.length && (text[endIdx] === " " || text[endIdx] === "\t")) {
    endIdx += 1;
  }
  if (text[endIdx] === "\r" && text[endIdx + 1] === "\n") endIdx += 2;
  else if (text[endIdx] === "\n") endIdx += 1;

  const before = text.slice(0, cutIndex).trimEnd();
  let after = text.slice(endIdx).replace(/^(?:[ \t]*\r?\n)+/, "");
  // Discard stray closing JSON delimiters abutting `</SYSTEM_MESSAGE>}` at EOF (observed in e21dea9f L79).
  if (/^[}\]\s]+$/.test(after)) {
    after = "";
  }
  if (!before) return { nextText: after.trim(), truncatedTail: false };
  if (!after) return { nextText: before, truncatedTail: false };
  return { nextText: `${before}\n\n${after}`, truncatedTail: false };
}

/** Quick O(1)-prefiltered check used by hot loops before allocating cleaned text. */
export function hasLeakedAntigravitySystemMessage(text: unknown): boolean {
  if (typeof text !== "string" || !text) return false;
  if (!text.includes("SYSTEM_MESSAGE>") && !text.includes(PREAMBLE_TEXT)) {
    return false;
  }
  return sanitizeLeakedAntigravitySystemMessages(text).changed;
}

/**
 * Strips leaked Antigravity turn-boundary / `<SYSTEM_MESSAGE>` blocks from an assistant message.
 * Preserves legitimate preceding text, fenced code examples, and prose mentions of `<SYSTEM_MESSAGE>`.
 */
export function sanitizeLeakedAntigravitySystemMessages(
  rawText: string,
): SanitizeAssistantMessageResult {
  if (
    typeof rawText !== "string" ||
    !rawText ||
    (!rawText.includes("SYSTEM_MESSAGE>") && !rawText.includes(PREAMBLE_TEXT))
  ) {
    return {
      text: typeof rawText === "string" ? rawText : "",
      changed: false,
      strippedCount: 0,
      truncatedTail: false,
      matchKind: "none",
    };
  }

  let current = rawText;
  let strippedCount = 0;
  let truncatedTail = false;
  let firstKind: LeakedSystemMessageMatchKind = "none";

  // Bounded loop handles multiple leaked blocks in a single assistant message (e.g. bb050c04 L521).
  for (let pass = 0; pass < 16; pass += 1) {
    if (!current.includes("SYSTEM_MESSAGE>") && !current.includes(PREAMBLE_TEXT)) {
      break;
    }
    const fencedRanges = findFencedCodeRanges(current);

    // 1. Fake `user` turn boundary followed by Antigravity preamble or machine `<SYSTEM_MESSAGE>`.
    // Everything after a hallucinated `user` turn boundary belongs to the simulated continuation.
    const hitUserPreamble = findFirstOutsideFences(current, USER_PREAMBLE_BOUNDARY_RE, fencedRanges);
    const hitUserEnvelope = findFirstOutsideFences(current, USER_ENVELOPE_BOUNDARY_RE, fencedRanges);
    const earliestUserHit =
      hitUserPreamble && hitUserEnvelope
        ? hitUserPreamble.cutIndex <= hitUserEnvelope.cutIndex
          ? hitUserPreamble
          : hitUserEnvelope
        : (hitUserPreamble ?? hitUserEnvelope);

    if (earliestUserHit) {
      const next = current.slice(0, earliestUserHit.cutIndex).trimEnd();
      strippedCount += 1;
      truncatedTail = true;
      if (firstKind === "none") firstKind = "user_turn_boundary";
      current = next;
      break;
    }

    // 2. Bare Antigravity preamble (no preceding `user\n` line).
    const hitBarePreamble = findFirstOutsideFences(current, BARE_PREAMBLE_RE, fencedRanges);
    if (hitBarePreamble) {
      const res = stripEnvelopeSpanFrom(current, hitBarePreamble.cutIndex, hitBarePreamble.matchEnd);
      strippedCount += 1;
      if (res.truncatedTail) truncatedTail = true;
      if (firstKind === "none") firstKind = "preamble_envelope";
      if (res.nextText === current) break;
      current = res.nextText;
      continue;
    }

    // 3. Bare machine `<SYSTEM_MESSAGE>` block (e.g. `[Message] timestamp=... sender=...`).
    const hitBareEnvelope = findFirstOutsideFences(current, BARE_ENVELOPE_RE, fencedRanges);
    if (hitBareEnvelope) {
      const res = stripEnvelopeSpanFrom(current, hitBareEnvelope.cutIndex, hitBareEnvelope.matchEnd);
      strippedCount += 1;
      if (res.truncatedTail) truncatedTail = true;
      if (firstKind === "none") firstKind = "bare_envelope";
      if (res.nextText === current) break;
      current = res.nextText;
      continue;
    }

    break;
  }

  return {
    text: current,
    changed: strippedCount > 0 && current !== rawText,
    strippedCount,
    truncatedTail,
    matchKind: firstKind,
  };
}
