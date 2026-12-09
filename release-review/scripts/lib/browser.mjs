// 冒烟测试：确认本地库前缀下 Playwright 自带 Chromium 可在 1280x800 启动。
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REVIEW_ROOT = path.resolve(__dirname, '..', '..');
export const SYSDEPS_ROOT = path.join(REVIEW_ROOT, 'sysdeps', 'root');

// 收集本地解压的 Debian 库目录（arm64 多架构路径 + 常规 lib 路径）。
export function localLibraryPath() {
  const dirs = [];
  for (const base of [
    path.join(SYSDEPS_ROOT, 'usr', 'lib'),
    path.join(SYSDEPS_ROOT, 'lib'),
  ]) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base, { withFileTypes: true })) {
      if (name.isDirectory() && /^aarch64-linux-gnu$/.test(name.name)) {
        dirs.push(path.join(base, name.name));
      }
    }
    dirs.push(base);
  }
  return [...new Set(dirs)].join(':');
}

export function browserEnv(extra = {}) {
  return {
    ...process.env,
    LD_LIBRARY_PATH: `${localLibraryPath()}${process.env.LD_LIBRARY_PATH ? `:${process.env.LD_LIBRARY_PATH}` : ''}`,
    ...extra,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const browser = await chromium.launch({
    headless: true,
    env: browserEnv(),
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
  });
  const version = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto('about:blank');
  const ua = await page.evaluate(() => navigator.userAgent);
  console.log(JSON.stringify({ ok: true, playwrightChromium: version, userAgent: ua, viewport: page.viewportSize() }, null, 2));
  await browser.close();
}
