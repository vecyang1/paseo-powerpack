import assert from "node:assert/strict";
import test from "node:test";
import {
  hasLeakedAntigravitySystemMessage,
  sanitizeLeakedAntigravitySystemMessages,
} from "../shared/timeline-message-sanitizer";

test("Timeline Message Sanitizer 1: strips bb050c04 step 625 hallucinated user + SYSTEM_MESSAGE tail while preserving real status line", () => {
  const realLead =
    "预演校验通过（可发、无重复署名），正在向 `@tarotofnella` 排队发送 8 款真品合作页跟进邮件、触发立即投递并确认保持 `owner=ai` 自动推进。";
  const leaked = [
    realLead,
    "user",
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    '[Message] timestamp=2026-11-25T00:25:15Z sender=bb050c04-59aa-475f-a4c8-a401464ff30e/task-624 priority=MESSAGE_PRIORITY_HIGH content=Task id "bb050c04-59aa-475f-a4c8-a401464ff30e/task-624" finished with result:',
    '{"stage": "negotiating", "id": "23585942-3439-4a1d-a074-f1747755f880"}',
    "",
    "Log: file:///Users/example/.gemini/antigravity-cli/brain/bb050c04-59aa-475f-a4c8-a401464ff30e/.system_generated/tasks/task-624.log",
    "</SYSTEM_MESSAGE>",
  ].join("\n");

  assert.equal(hasLeakedAntigravitySystemMessage(leaked), true);
  const res = sanitizeLeakedAntigravitySystemMessages(leaked);
  assert.equal(res.changed, true);
  assert.equal(res.matchKind, "user_turn_boundary");
  assert.equal(res.strippedCount, 1);
  assert.equal(res.truncatedTail, true);
  assert.equal(res.text, realLead);
});

test("Timeline Message Sanitizer 2: strips space-indented user + SYSTEM_MESSAGE + hallucinated post-task monologue (c9f83f81 pattern)", () => {
  const realLead = "等待 CI 自动部署完成。";
  const leaked = [
    realLead,
    " user",
    "<SYSTEM_MESSAGE>",
    '[Message] timestamp=2026-11-17T06:47:28Z sender=c9f83f81-dc19-4a08-9642-2d8ace00484b/task-597 priority=MESSAGE_PRIORITY_HIGH content=Task id "c9f83f81-dc19-4a08-9642-2d8ace00484b/task-597" finished with result:',
    "Command exited with code 0.",
    "</SYSTEM_MESSAGE>",
    "Awesome!! `task-597` finished with exit code 0! Let's check the next step.",
  ].join("\n");

  const res = sanitizeLeakedAntigravitySystemMessages(leaked);
  assert.equal(res.changed, true);
  assert.equal(res.matchKind, "user_turn_boundary");
  assert.equal(res.text, realLead);
});

test("Timeline Message Sanitizer 3: strips punctuation-abutted `user\\n` without newline and unclosed truncated tails (3fea7d1d & bb050c04 L576)", () => {
  const leaked =
    "等待 Neon 层级与 `tier_profile` 诊断查询（`task-817`）返回。user\n" +
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n" +
    "<SYSTEM_MESSAGE>\n" +
    '[Message] timestamp=2026-11-21T08:33:16Z sender=3fea7d1d/task-817 priority=MESSAGE_PRIORITY_HIGH content={"rows": [';

  const res = sanitizeLeakedAntigravitySystemMessages(leaked);
  assert.equal(res.changed, true);
  assert.equal(res.truncatedTail, true);
  assert.equal(res.text, "等待 Neon 层级与 `tier_profile` 诊断查询（`task-817`）返回。");
});

test("Timeline Message Sanitizer 4: strips bare preamble blocks and whole-message leaks (e21dea9f & 389225b3 patterns)", () => {
  const withPrefix = [
    "等待全舰队审计任务完成中...",
    "",
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-11-09T00:32:46Z sender=e21dea9f/task-34 priority=MESSAGE_PRIORITY_HIGH content=Check task-16 status",
    "</SYSTEM_MESSAGE>",
  ].join("\n");
  const r1 = sanitizeLeakedAntigravitySystemMessages(withPrefix);
  assert.equal(r1.changed, true);
  assert.equal(r1.matchKind, "preamble_envelope");
  assert.equal(r1.text, "等待全舰队审计任务完成中...");

  const wholeMessageLeak = [
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-10-27T15:58:24Z sender=389225b3/task-861 priority=MESSAGE_PRIORITY_HIGH content=partial truncated output",
  ].join("\n");
  const r2 = sanitizeLeakedAntigravitySystemMessages(wholeMessageLeak);
  assert.equal(r2.changed, true);
  assert.equal(r2.text, "");

  const withStrayBrace = [
    "等待 Slack 通知频道纯净度审计任务完成中...",
    "",
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-11-09T00:34:14Z sender=e21dea9f/task-74 priority=MESSAGE_PRIORITY_HIGH content=ok",
    "</SYSTEM_MESSAGE>}",
  ].join("\n");
  const r3 = sanitizeLeakedAntigravitySystemMessages(withStrayBrace);
  assert.equal(r3.changed, true);
  assert.equal(r3.text, "等待 Slack 通知频道纯净度审计任务完成中...");
});

test("Timeline Message Sanitizer 5: strips multiple consecutive bare SYSTEM_MESSAGE blocks while keeping legitimate surrounding text", () => {
  const input = [
    "第一段正常结论。",
    "",
    "<SYSTEM_MESSAGE>",
    "Reminder: work efficiently. In this turn, issue in parallel every independent search.",
    "</SYSTEM_MESSAGE>",
    "",
    "<SYSTEM_MESSAGE>",
    "Stop hook blocked termination: verify tests first.",
    "</SYSTEM_MESSAGE>",
    "",
    "第二段正常结论。",
  ].join("\n");
  const res = sanitizeLeakedAntigravitySystemMessages(input);
  assert.equal(res.changed, true);
  assert.equal(res.strippedCount, 2);
  assert.equal(res.matchKind, "bare_envelope");
  assert.equal(res.text, "第一段正常结论。\n\n第二段正常结论。");
});

test("Timeline Message Sanitizer 6: preserves prose mentions and fenced code blocks verbatim (zero false positives)", () => {
  const prose =
    "Root cause: Gemini emitted a leaked `<SYSTEM_MESSAGE>` block (`</SYSTEM_MESSAGE>`) inside `PLANNER_RESPONSE`. Normal replies mentioning <SYSTEM_MESSAGE> inline must never be modified.";
  assert.equal(hasLeakedAntigravitySystemMessage(prose), false);
  assert.equal(sanitizeLeakedAntigravitySystemMessages(prose).text, prose);

  const fenced = [
    "Below is the captured raw format:",
    "```xml",
    "user",
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-11-25T00:25:15Z sender=abc/task-1 priority=MESSAGE_PRIORITY_HIGH content=ok",
    "</SYSTEM_MESSAGE>",
    "```",
    "End of report.",
  ].join("\n");
  assert.equal(hasLeakedAntigravitySystemMessage(fenced), false);
  assert.equal(sanitizeLeakedAntigravitySystemMessages(fenced).text, fenced);
});
