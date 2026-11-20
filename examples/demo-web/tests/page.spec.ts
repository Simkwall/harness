import { expect, test } from '@playwright/test';

test('has a title', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Demo Counter');
});

test('has a heading', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Demo Counter');
});
