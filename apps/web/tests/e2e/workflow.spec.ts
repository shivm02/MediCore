import { test, expect } from '@playwright/test';

test('login page renders accessible form and validates input', async ({ page }) => {
  await page.goto('http://localhost:3000');
  await expect(page.getByRole('heading', { name: 'MediCore Portal' })).toBeVisible();
  await page.getByLabel('Email').fill('invalid-email');
  await page.getByLabel('Password').fill('short');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
});
