import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  handleInspectScheduleRuns,
  invalidateScheduleRunsCache,
  resetScheduleRunsCacheForTesting,
} from "../server/schedule-runs-handlers.ts";

async function makeTempSchedulesDir(): Promise<{
  root: string;
  schedulesDir: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sched-swr-"));
  const schedulesDir = path.join(root, "schedules");
  await fs.mkdir(schedulesDir, { recursive: true });
  await fs.mkdir(path.join(root, "projects"), { recursive: true });
  await fs.writeFile(
    path.join(root, "projects", "workspaces.json"),
    "[]",
    "utf8",
  );
  await fs.writeFile(
    path.join(schedulesDir, "sched-1.json"),
    JSON.stringify({
      id: "sched-1",
      name: "Daily Meta",
      status: "active",
      cadence: { expression: "0 3 * * *", timezone: "Asia/Tokyo" },
      runs: [
        {
          id: "run-1",
          status: "succeeded",
          startedAt: "2026-11-17T00:00:00Z",
          endedAt: "2026-11-17T00:01:00Z",
        },
      ],
    }),
    "utf8",
  );
  return { root, schedulesDir };
}

test("handleInspectScheduleRuns skips workspaces.list on compact polls, coalesces concurrent calls, and serves SWR", async () => {
  resetScheduleRunsCacheForTesting();
  const { root, schedulesDir } = await makeTempSchedulesDir();
  try {
    let fakeNow = 1_000_000;
    let workspacesListCalls = 0;
    let agentsListCalls = 0;
    let releaseSecondAgentsCall: (() => void) | null = null;

    const context = {
      paseo: {
        workspaces: {
          list: async () => {
            workspacesListCalls += 1;
            return { entries: [] };
          },
        },
        agents: {
          list: async () => {
            agentsListCalls += 1;
            if (agentsListCalls === 2) {
              await new Promise<void>((resolve) => {
                releaseSecondAgentsCall = resolve;
              });
            }
            return { entries: [] };
          },
        },
      },
    } as never;

    const input = {
      onlyWithRuns: false,
      includeWorkspaceNames: false,
      maxRunsPerSchedule: 2,
      compactSummary: true,
    };

    // 1. Concurrent cold calls coalesce into a single scan & never call workspaces.list
    const [r1, r2] = await Promise.all([
      handleInspectScheduleRuns(input, context, {
        schedulesDir,
        nowMs: () => fakeNow,
      }),
      handleInspectScheduleRuns(input, context, {
        schedulesDir,
        nowMs: () => fakeNow,
      }),
    ]);
    assert.equal(r1.totalSchedules, 1);
    assert.equal(r2.totalSchedules, 1);
    assert.equal(workspacesListCalls, 0);
    assert.equal(agentsListCalls, 1);

    // 2. Fresh hit (< 15s) serves from cache without scanning
    fakeNow += 5_000;
    const fresh = await handleInspectScheduleRuns(input, context, {
      schedulesDir,
      nowMs: () => fakeNow,
    });
    assert.equal(fresh.durationMs, 0);
    assert.equal(agentsListCalls, 1);

    // 3. Add a second schedule on disk, advance into SWR window (15s..120s):
    //    must return stale immediately (totalSchedules=1, durationMs=0) while triggering 1 background refresh
    await fs.writeFile(
      path.join(schedulesDir, "sched-2.json"),
      JSON.stringify({
        id: "sched-2",
        name: "Hourly Guard",
        status: "active",
        cadence: { expression: "0 * * * *", timezone: "UTC" },
        runs: [],
      }),
      "utf8",
    );
    fakeNow += 20_000;
    const stale1 = await handleInspectScheduleRuns(input, context, {
      schedulesDir,
      nowMs: () => fakeNow,
    });
    assert.equal(stale1.totalSchedules, 1);
    assert.equal(stale1.durationMs, 0);
    assert.equal(agentsListCalls, 2);

    // Second call during in-flight background refresh does not spawn a 3rd scan
    const stale2 = await handleInspectScheduleRuns(input, context, {
      schedulesDir,
      nowMs: () => fakeNow,
    });
    assert.equal(stale2.totalSchedules, 1);
    assert.equal(agentsListCalls, 2);

    // Complete background refresh -> poll until updated 2 schedules land (no fixed 20ms sleep flake)
    (releaseSecondAgentsCall as (() => void) | null)?.();
    let updated = await handleInspectScheduleRuns(input, context, {
      schedulesDir,
      nowMs: () => fakeNow,
    });
    const swrDeadline = Date.now() + 3_000;
    while (updated.totalSchedules < 2 && Date.now() < swrDeadline) {
      await new Promise((r) => setTimeout(r, 10));
      updated = await handleInspectScheduleRuns(input, context, {
        schedulesDir,
        nowMs: () => fakeNow,
      });
    }
    assert.equal(updated.totalSchedules, 2);

    // 4. invalidateScheduleRunsCache forces immediate rescan
    invalidateScheduleRunsCache();
    await handleInspectScheduleRuns(
      { ...input, includeWorkspaceNames: true },
      context,
      { schedulesDir, nowMs: () => fakeNow },
    );
    assert.equal(workspacesListCalls, 1);
    assert.equal(agentsListCalls, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
