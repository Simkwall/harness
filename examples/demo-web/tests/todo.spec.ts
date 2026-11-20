import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('adds a todo', async ({ page }) => {
  await page.getByLabel('new todo').fill('buy milk');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.getByRole('listitem')).toHaveText(['buy milk']);
});

test('clears the input after adding', async ({ page }) => {
  await page.getByLabel('new todo').fill('walk');
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.getByLabel('new todo')).toHaveValue('');
});

test('toggles done on click', async ({ page }) => {
  await page.getByLabel('new todo').fill('read');
  await page.getByRole('button', { name: 'Add' }).click();
  await page.getByRole('listitem').click();
  await expect(page.getByRole('listitem')).toHaveClass(/done/);
});
