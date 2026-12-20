import { expect, test } from '../../fixtures/test.fixture';

test.use({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });

test('nests a branch under a childless grandchild with a touch drag', async ({
  page,
  workViewPage,
  taskPage,
}) => {
  await workViewPage.waitForTaskList();
  await workViewPage.addTask('Nested root');
  const root = taskPage.getTaskByText('Nested root');
  await workViewPage.addSubTask(root, 'Nested child');
  const child = taskPage.getTaskByText('Nested child').last();
  await workViewPage.addSubTask(child, 'Nested grandchild');
  await workViewPage.addSubTask(root, 'Move into grandchild');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() =>
    window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' })),
  );
  const mover = taskPage.getTaskByText('Move into grandchild').last();
  const target = taskPage.getTaskByText('Nested grandchild').last();
  const sourceLine = mover.locator('.first-line').first();
  const targetLine = target.locator('.first-line').first();
  await expect(sourceLine).toBeVisible();
  await expect(targetLine).toBeVisible();
  const sourceBox = await sourceLine.boundingBox();
  if (!sourceBox) throw new Error('No source row');
  const x = sourceBox.x + 50;
  const sourceHalfHeight = sourceBox.height / 2;
  const y = sourceBox.y + sourceHalfHeight;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    // Wait for the same long-press threshold used by Android task dragging.
    await page.waitForTimeout(650);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: y - 16 }],
    });
    await expect(page.locator('.cdk-drag-preview')).toHaveCount(1);
    const targetBox = await targetLine.boundingBox();
    if (!targetBox) throw new Error('No target row');
    const targetHalfHeight = targetBox.height / 2;
    const targetY = targetBox.y + targetHalfHeight;
    const targetRightOffset = targetBox.width * 0.85;
    const targetX = targetBox.x + targetRightOffset;
    // Move toward the row, then right to request nesting instead of reordering.
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: targetX, y: targetY }],
    });
    await expect(target).toHaveClass(/nest-drop-target/);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
  await expect(target.locator('.sub-tasks task')).toHaveCount(1);
  await expect(target.locator('.sub-tasks task-title')).toContainText(
    'Move into grandchild',
  );
  await page.reload();
  await workViewPage.waitForTaskList();
  await expect(target.locator('.sub-tasks task-title')).toContainText(
    'Move into grandchild',
  );
});
