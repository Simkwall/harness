import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('starts at zero', async ({ page }) => {
  await expect(page.getByLabel('count')).toHaveText('0');
});

test('increments', async ({ page }) => {
  await page.getByRole('button', { name: '+1' }).click();
  await page.getByRole('button', { name: '+1' }).click();
  await expect(page.getByLabel('count')).toHaveText('2');
});

test('decrements below zero', async ({ page }) => {
  await page.getByRole('button', { name: '-1' }).click();
  await expect(page.getByLabel('count')).toHaveText('-1');
});

test('resets', async ({ page }) => {
  await page.getByRole('button', { name: '+1' }).click();
  await page.getByRole('button', { name: 'Reset' }).click();
  await expect(page.getByLabel('count')).toHaveText('0');
});
