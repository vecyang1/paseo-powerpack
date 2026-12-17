/** Console report of the sidebar stability check, and its exit verdict. */
import type { Result } from "./recorder.mts";

export function printResult(result: Result, extra: Record<string, unknown>): void {
  const { checkpoints: _checkpoints, stuck: _stuck, governor, ...shown } = extra as any;
  console.log(
    `${result.failed.length ? "FAIL" : result.inconclusive ? "INCONCLUSIVE" : "PASS"}  ${result.id} ${result.name}\n` +
      `      frames=${result.frames} maxFrameGap=${result.maxFrameGapMs}ms flaps=${result.flaps} maxMissing=${result.maxMissingMs}ms lost=${result.lost.length} rowSizeDelta=${result.maxHeightDeltaPx}px fontChanged=${result.fontChanged} legacyRows=${result.maxLegacyRows} styleRewrites=${result.styleRewrites} removals=${result.rebuilds} suspendedFrames=${result.suspendedFrames} stuck=${Boolean(result.stuckSuspended)}\n` +
      `      excused: dataChanged=${result.flapsDataChanged} rowRemounted=${result.flapsRowRemounted} kinds=${JSON.stringify(result.flapKinds)} variants=${JSON.stringify(result.variants)}\n` +
      `      page: ${result.seconds}s mutations/s=${result.mutationsPerSec} sidebarRenders=${result.renders} decorDips=${JSON.stringify(result.decorDips)}\n` +
      `      recorder added: ${JSON.stringify(result.recorderAdded)}\n` +
      `      events added: ${JSON.stringify((result as any).recorderEvents)}  conflict after: ${(result as any).conflictAfter}\n` +
      `      extra=${JSON.stringify(shown)}` +
      (governor ? `\n      governor=${JSON.stringify(governor)}` : "") +
      (["S0", "S11"].includes(result.id) ? `\n      top mutated: ${result.topMutated.map(([k, n]) => `${n}x ${k}`).join("; ")}` : ""),
  );
}

/** 0 all stable, 1 something failed, 2 nothing measured or a stimulus proved nothing. */
export function summarize(results: Result[], decorations: number, rows: number, kinds: Record<string, number>): number {
  console.log(`\ndenominator: stimuli=${results.length} trackedRows=${rows} decorations=${decorations} ${JSON.stringify(kinds)}`);
  const footerRun = results.find((r) => r.id === "T1");
  const footer = footerRun?.extra as any;
  console.log(`turn footer: ${footer ? JSON.stringify({ decorated: footer.decorated ?? false, frames: footer.footerFrames ?? 0, checkpoints: footer.checkpoints?.length ?? 0 }) : "not run"}`);
  if (!results.length || !decorations || !rows) {
    console.log("INCONCLUSIVE: nothing was measured");
    return 2;
  }
  const failed = results.filter((r) => r.failed.length);
  const unproven = results.filter((r) => !r.failed.length && r.inconclusive);
  console.log(`${results.length - failed.length - unproven.length}/${results.length} stimuli stable${failed.length ? `; failing: ${failed.map((r) => `${r.id}[${r.failed.join(",")}]`).join(" ")}` : ""}${unproven.length ? `; inconclusive: ${unproven.map((r) => `${r.id} (${r.inconclusive})`).join(", ")}` : ""}`);
  return failed.length ? 1 : unproven.length ? 2 : 0;
}
