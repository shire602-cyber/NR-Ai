/**
 * Shared page-settle helpers for the e2e crawls.
 *
 * settlePage waits for a page to settle instead of sleeping a fixed time: network quiet (when
 * networkMs is set), no busy or loading regions, no running finite entrance animation (an axe
 * contrast check run mid-fade fails at random), and content rendered. maxMs is the old fixed
 * wait and the upper bound, so a page that never settles is checked after the same delay as before.
 * Infinite animations (spinners) are ignored: they never finish.
 */

export async function settlePage(page, { networkMs = 0, maxMs }) {
  const deadline = Date.now() + maxMs;
  const left = () => Math.max(1, deadline - Date.now());
  if (networkMs > 0) {
    await page
      .waitForLoadState("networkidle", { timeout: Math.min(networkMs, left()) })
      .catch(() => {});
  }
  await page
    .waitForFunction(
      () => {
        const content = document.querySelector("main") ?? document.body;
        if (content.innerText.trim() === "") return false;
        if (
          document.querySelector(
            '[aria-busy="true"], [data-testid*="skeleton"], [data-testid$="-loading"]'
          ) !== null
        ) {
          return false;
        }
        return !document.getAnimations().some((animation) => {
          if (animation.playState !== "running") return false;
          const { endTime } = animation.effect?.getComputedTiming() ?? {};
          return Number.isFinite(endTime);
        });
      },
      undefined,
      { timeout: left(), polling: 100 }
    )
    .catch(() => {});
}

/**
 * Express onboarding (the first company, or a second one) so protected routes render.
 * expressWaitMs is how long to wait for the express button before deciding there is none:
 * use a short wait when the caller expects it to be absent.
 */
export async function finishExpressOnboarding(page, expressWaitMs = 10000) {
  const express = page.locator('[data-testid="onboarding-express"]');
  // The redirect to /onboarding can land after a fixed wait on a cold build.
  await express.waitFor({ timeout: expressWaitMs }).catch(() => undefined);
  if (!(await express.count())) return;
  await express.click();
  // WP-B: onboarding is three screens; skip the starting point, then look around.
  const skip = page.locator('[data-testid="onboarding-skip"]');
  await skip.waitFor({ timeout: 10000 }).catch(() => undefined);
  if (await skip.count()) await skip.click();
  const explore = page.locator('[data-testid="onboarding-task-explore"]');
  await explore.waitFor({ timeout: 10000 }).catch(() => undefined);
  if (await explore.count()) {
    await Promise.all([
      page
        .waitForResponse(
          (res) =>
            res.request().method() === "POST" &&
            /\/onboarding\/complete$/.test(new URL(res.url()).pathname),
          { timeout: 15000 }
        )
        .catch(() => undefined),
      explore.click(),
    ]);
  }
}
