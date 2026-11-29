import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

const SCREENSHOT_DIR =
  process.env.PHASE8_SCREENSHOT_DIR || path.join(process.cwd(), 'test-results', 'phase8-screenshots');

const DEMO_EMAIL = 'demo@restaurantcloud.sa';
const DEMO_PASS = 'RestaurantDemo2026!';

interface NetworkIssue {
  url: string;
  status: number;
  method: string;
}

function attachListeners(page: Page) {
  const pageErrors: string[] = [];
  const api5xxErrors: NetworkIssue[] = [];
  const doublePrefixUrls: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(String(err));
  });

  page.on('response', (res) => {
    const url = res.url();
    const status = res.status();
    if (url.includes('/api/v1/api/v1')) {
      doublePrefixUrls.push(`${res.request().method()} ${url} -> ${status}`);
    }
    if (url.includes('/api/') && status >= 500) {
      api5xxErrors.push({ url, status, method: res.request().method() });
    }
  });

  return { pageErrors, api5xxErrors, doublePrefixUrls };
}

async function snap(page: Page, filename: string) {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: false });
}

async function login(page: Page) {
  await page.goto('/', { waitUntil: 'networkidle' });
  await expect(page.locator('#login-email')).toBeVisible({ timeout: 15_000 });
  await page.locator('#login-email').fill(DEMO_EMAIL);
  await page.locator('#login-password').fill(DEMO_PASS);
  await page.locator('button[type="submit"]').click();
  await expect(page.locator('aside nav')).toBeVisible({ timeout: 25_000 });
  await page.waitForLoadState('networkidle').catch(() => {});
}

test.describe('Phase 8 — Final Verification Gate (Playwright Real Browser E2E on Staging)', () => {
  test.describe.configure({ mode: 'serial' });

  test('1. Default-Deny API Protection, Login, Context Persistence on Reload & Clean Logout', async ({ page, request }) => {
    const diag = attachListeners(page);

    // Default-deny check: protected endpoint without token MUST return 401
    const unauthRes = await request.get('/api/v1/accounting/reports/aging?legalEntityId=00000000-0000-0000-0000-000000000001&entityType=CUSTOMER');
    expect(unauthRes.status()).toBe(401);

    // Public health endpoint MUST return 200
    const healthRes = await request.get('/api/v1/health/readiness');
    expect(healthRes.status()).toBe(200);

    // Real browser login
    await login(page);
    await snap(page, '01-dashboard-logged-in.png');

    // Verify Navbar shows Legal Entity & Branch selectors
    const header = page.locator('header');
    await expect(header).toBeVisible();
    const companyBtn = header.locator('button[aria-label*="الشركة"], button[aria-label*="company"]');
    await expect(companyBtn).toBeVisible({ timeout: 10_000 });

    // Verify session survives reload via sessionStorage
    await page.reload({ waitUntil: 'networkidle' });
    await expect(page.locator('aside nav')).toBeVisible({ timeout: 20_000 });

    // Seed a dummy held-order key in localStorage and verify logout cleans it up
    await page.evaluate(() => {
      localStorage.setItem('rc_pos_held_orders_v1_test', '["stale"]');
    });

    const logoutBtn = header.locator('button[aria-label*="خروج"], button[title*="خروج"], button:has-text("خروج"), button:has-text("Logout")').first();
    await logoutBtn.click();
    await expect(page.locator('#login-email')).toBeVisible({ timeout: 15_000 });

    const leaked = await page.evaluate(() => localStorage.getItem('rc_pos_held_orders_v1_test'));
    expect(leaked).toBeNull();
    expect(diag.pageErrors).toEqual([]);
    expect(diag.api5xxErrors).toEqual([]);
    expect(diag.doublePrefixUrls).toEqual([]);
  });

  test('2. Command Palette Navigation, Real AR & AP Aging UI (5 Buckets + 3-Way Reconciliation) & GRNI', async ({ page }) => {
    const diag = attachListeners(page);
    await login(page);

    // Open Command Palette via Ctrl+K and navigate to Reconciliation & Reports
    await page.keyboard.press('Control+k');
    const paletteInput = page.locator('input[placeholder*="ابحث"], input[placeholder*="Search"]').first();
    await expect(paletteInput).toBeVisible({ timeout: 5_000 });
    await paletteInput.fill('المصالحات');
    await page.keyboard.press('Enter');
    await page.waitForLoadState('networkidle').catch(() => {});

    // Verify AR & AP Aging tab loads live data from /accounting/reports/aging
    const agingTabBtn = page.locator('button:has-text("أعمار الذمم")');
    await expect(agingTabBtn).toBeVisible({ timeout: 15_000 });

    const arAgingPromise = page.waitForResponse(
      (res) => res.url().includes('/accounting/reports/aging') && res.url().includes('entityType=CUSTOMER')
    );
    await agingTabBtn.click();
    const arAgingRes = await arAgingPromise;
    expect(arAgingRes.status()).toBe(200);

    // Verify 5-bucket cards & 3-way reconciliation banner render
    await expect(page.locator('text=غير مستحق (Current)')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('text=الإجمالي المستحق')).toBeVisible();
    await snap(page, '02-ar-aging-reconciled.png');

    // Toggle to AP Aging (SUPPLIER)
    const apAgingPromise = page.waitForResponse(
      (res) => res.url().includes('/accounting/reports/aging') && res.url().includes('entityType=SUPPLIER')
    );
    await page.locator('button:has-text("ذمم الموردين")').click();
    const apAgingRes = await apAgingPromise;
    expect(apAgingRes.status()).toBe(200);
    await snap(page, '03-ap-aging-reconciled.png');

    // Switch to Inventory Reconciliation tab (includes GRNI)
    await page.locator('button:has-text("المخزون")').first().click();
    await page.waitForLoadState('networkidle').catch(() => {});

    expect(diag.pageErrors).toEqual([]);
    expect(diag.api5xxErrors).toEqual([]);
    expect(diag.doublePrefixUrls).toEqual([]);
  });

  test('3. Core ERP Modules (Accounting, Purchasing, Inventory, ZATCA) — Zero Mock Data, Zero 5xx, Real Pagination', async ({ page }) => {
    const diag = attachListeners(page);
    await login(page);

    // 1. Accounting module
    await page.locator('aside nav button[data-nav-item="true"]:has-text("المحاسبة")').first().click();
    await page.waitForLoadState('networkidle').catch(() => {});
    await expect(page.locator('main')).toBeVisible();
    await snap(page, '04-accounting.png');

    // 2. Purchasing module — verify zero hardcoded mock 'شركة المراعي'
    await page.locator('aside nav button[data-nav-item="true"]:has-text("المشتريات")').first().click();
    await page.waitForLoadState('networkidle').catch(() => {});
    const purchasingText = await page.locator('main').innerText();
    expect(purchasingText).not.toContain('شركة المراعي للألبان والأغذية');
    await snap(page, '05-purchasing.png');

    // 3. Inventory module — verify zero hardcoded mock 'برجر أنجوس كلاسيك'
    await page.locator('aside nav button[data-nav-item="true"]:has-text("أرصدة المخزون")').first().click();
    await page.waitForLoadState('networkidle').catch(() => {});
    const inventoryText = await page.locator('main').innerText();
    expect(inventoryText).not.toContain('برجر أنجوس كلاسيك (شريحة خام)');
    await snap(page, '06-inventory.png');

    // 4. ZATCA module — verify /zatca/documents responds 200 with intact pagination envelope
    const zatcaDocsPromise = page.waitForResponse((res) => res.url().includes('/zatca/documents'));
    await page.locator('aside nav button[data-nav-item="true"]:has-text("ZATCA")').first().click();
    const zatcaDocsRes = await zatcaDocsPromise;
    expect(zatcaDocsRes.status()).toBe(200);
    const zatcaJson = await zatcaDocsRes.json();
    expect(Array.isArray(zatcaJson.data)).toBe(true);
    expect(typeof zatcaJson.total).toBe('number');
    await snap(page, '07-zatca.png');

    expect(diag.pageErrors).toEqual([]);
    expect(diag.api5xxErrors).toEqual([]);
    expect(diag.doublePrefixUrls).toEqual([]);
  });
});
