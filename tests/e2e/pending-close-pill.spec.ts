import { expect, test, type Page } from '@playwright/test';

declare global {
  interface Window {
    __pendingCloseFixture: {
      captureBaseline(): void;
      closePoint(): { x: number; y: number };
      closeRequests: number;
      compare(): {
        changedPixels: number;
        baselineLine: number[];
        pendingLine: number[];
        baselineBadge: number[];
        pendingBadge: number[];
      };
    };
  }
}

const pageErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/tests/e2e/pending-close-pill-fixture.html');
  await page.waitForFunction(() => !!window.__pendingCloseFixture);
  await paint(page);
});

test.afterEach(async ({ page }, info) => {
  const errors = pageErrors.get(page) ?? [];
  if (info.status !== info.expectedStatus || errors.length)
    await page.screenshot({ path: info.outputPath('failure.png') });
  expect(errors).toEqual([]);
});

async function paint(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('pending cancel grays the order pill but leaves its price line unchanged', async ({ page }, info) => {
  await page.evaluate(() => window.__pendingCloseFixture.captureBaseline());
  const closePoint = await page.evaluate(() => window.__pendingCloseFixture.closePoint());
  await page.mouse.click(closePoint.x, closePoint.y);
  await page.mouse.move(1, 1);
  await paint(page);

  expect(await page.evaluate(() => window.__pendingCloseFixture.closeRequests)).toBe(1);
  const result = await page.evaluate(() => window.__pendingCloseFixture.compare());
  expect(result.changedPixels).toBeGreaterThan(500);
  expect(result.pendingLine).toEqual(result.baselineLine);
  const saturation = ([r, g, b]: number[]) => Math.max(r, g, b) - Math.min(r, g, b);
  expect(saturation(result.baselineBadge)).toBeGreaterThan(15);
  expect(saturation(result.pendingBadge)).toBeLessThan(8);
  await page.screenshot({ path: info.outputPath('pending-cancel-pill.png') });
});
