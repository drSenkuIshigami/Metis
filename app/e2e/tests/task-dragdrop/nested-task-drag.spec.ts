import { expect, test } from '../../fixtures/test.fixture';

test('nests a task under a childless grandchild with a desktop drag', async ({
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
  const mover = taskPage.getTaskByText('Move into grandchild').last();
  const target = taskPage.getTaskByText('Nested grandchild').last();
  const sourceLine = mover.locator('.first-line').first();
  const targetLine = target.locator('.first-line').first();
  await expect(sourceLine).toBeVisible();
  await expect(targetLine).toBeVisible();
  const sourceBox = await sourceLine.boundingBox();
  if (!sourceBox) throw new Error('No source row');
  const sourceHalfHeight = sourceBox.height / 2;
  const x = sourceBox.x + 50;
  const y = sourceBox.y + sourceHalfHeight;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 16, { steps: 4 });
  await expect(page.locator('.cdk-drag-preview')).toHaveCount(1);
  const targetBox = await targetLine.boundingBox();
  if (!targetBox) throw new Error('No target row');
  const targetRightOffset = targetBox.width * 0.85;
  const targetHalfHeight = targetBox.height / 2;
  await page.mouse.move(targetBox.x + targetRightOffset, targetBox.y + targetHalfHeight, {
    steps: 12,
  });
  await expect(target).toHaveClass(/nest-drop-target/);
  await page.mouse.up();
  await expect(target.locator('.sub-tasks task-title')).toContainText(
    'Move into grandchild',
  );
  await page.reload();
  await workViewPage.waitForTaskList();
  await expect(target.locator('.sub-tasks task-title')).toContainText(
    'Move into grandchild',
  );
});
