/** 启动真实 Chromium；CI 用 Playwright 安装的构建，本地显式指定已安装浏览器也能复现。 */
import { chromium } from 'playwright';
export function launchTestBrowser() {
  return chromium.launch({
    headless: true,
    ...(process.env.DSH_PET_TEST_BROWSER ? { executablePath: process.env.DSH_PET_TEST_BROWSER } : {}),
  });
}
