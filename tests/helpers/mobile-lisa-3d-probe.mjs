import assert from 'node:assert/strict';

/** Judge measured rendering, never a CDP throttle multiplier. */
export function assessMeasuredFallback(snapshot, { requireSlow = false } = {}) {
  const windows = snapshot.fallbackStats?.performanceWindows || snapshot.performanceWindows || [];
  assert(windows.length > 0, 'No rendering windows observed');
  let consecutive = 0;
  let conditionReached = false;
  for (const window of windows) {
    assert(window.elapsedMs >= 4000 && Number.isFinite(window.fps) && Number.isInteger(window.intervals) && window.intervals >= 0, 'Incomplete rendering window');
    assert(Math.abs(window.fps - window.intervals * 1000 / window.elapsedMs) < 0.001, 'FPS differs from measured frames/time');
    consecutive = window.eligible && window.fps < 12 ? consecutive + 1 : 0;
    if (consecutive >= 2) conditionReached = true;
  }
  assert.equal(snapshot.failed, conditionReached, conditionReached
    ? 'Two measured slow windows did not trigger 2D'
    : '2D triggered without two measured slow windows');
  if (requireSlow) assert(conditionReached, 'QA workload did not produce two slow windows; no product failure inferred');
  return { conditionReached, windows, failed: snapshot.failed };
}

export async function observeRendering(page, timeout = 30000) {
  // Three completed windows cover warm-up followed by two eligible windows.
  await page.waitForFunction(() => {
    const snapshot = window.CodeBuddyLisa3D.snapshot();
    return snapshot.failed || snapshot.performanceWindows?.length >= 3;
  }, null, { timeout });
  return page.evaluate(() => window.CodeBuddyLisa3D.snapshot());
}

export async function startRenderingLoad(page, blockMs = 140) {
  assert(blockMs >= 100 && blockMs <= 250, 'QA load must stay bounded');
  await page.evaluate(blockMs => {
    const load = { active: true, handle: 0, ticks: 0, blockMs };
    window.__lisaQaLoad = load;
    function burnFrame() {
      if (!load.active) return;
      const deadline = performance.now() + load.blockMs;
      // Actual bounded main-thread work: neither RAF timestamps nor product
      // state/FPS are replaced. Even a fast host must spend this wall time.
      while (performance.now() < deadline) { /* Busy by design in this QA page. */ }
      load.ticks++;
      load.handle = requestAnimationFrame(burnFrame);
    }
    load.handle = requestAnimationFrame(burnFrame);
  }, blockMs);
}

export async function stopRenderingLoad(page) {
  return page.evaluate(() => {
    const load = window.__lisaQaLoad;
    if (!load) return null;
    load.active = false;
    cancelAnimationFrame(load.handle);
    return { active: load.active, ticks: load.ticks, blockMs: load.blockMs };
  });
}
