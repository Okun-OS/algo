import { type Browser, chromium } from 'playwright';
import { type PageRenderer, resolvesToPrivateAddress } from './fetcher.js';

/**
 * Stellt Seiten im Browser dar, deren Inhalt erst per Skript entsteht. Bilder, Medien und
 * Schriften werden nicht geladen; Anfragen an private Adressen werden abgebrochen.
 */
export class BrowserRenderer implements PageRenderer {
  private browser: Promise<Browser> | undefined;

  constructor(private opts: { executablePath?: string; allowPrivateHosts?: boolean; proxy?: string } = {}) {}

  private launch(): Promise<Browser> {
    this.browser ??= chromium.launch({
      headless: true,
      ...(this.opts.executablePath ? { executablePath: this.opts.executablePath } : {}),
      ...(this.opts.proxy ? { proxy: { server: this.opts.proxy } } : {}),
    });
    return this.browser;
  }

  async render(url: string, userAgent: string, timeoutMs: number): Promise<{ html: string; finalUrl: string; httpStatus: number }> {
    const browser = await this.launch();
    const context = await browser.newContext({ userAgent, locale: 'de-DE', serviceWorkers: 'block', acceptDownloads: false });
    const hostChecks = new Map<string, Promise<boolean>>();
    try {
      const page = await context.newPage();
      await page.route('**/*', async (route) => {
        const request = route.request();
        if (['image', 'media', 'font'].includes(request.resourceType())) return route.abort();
        if (!this.opts.allowPrivateHosts) {
          let host: string;
          try {
            host = new URL(request.url()).hostname;
          } catch {
            return route.abort();
          }
          let check = hostChecks.get(host);
          if (!check) hostChecks.set(host, (check = resolvesToPrivateAddress(host)));
          if (await check) return route.abort();
        }
        return route.continue();
      });
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      await page.waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 8000) }).catch(() => undefined);
      return { html: await page.content(), finalUrl: page.url(), httpStatus: response?.status() ?? 0 };
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (!this.browser) return;
    const b = await this.browser.catch(() => undefined);
    this.browser = undefined;
    await b?.close().catch(() => undefined);
  }
}
