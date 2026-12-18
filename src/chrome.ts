import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

export const DEFAULT_PROJECT_URL = process.env.FLOW_IMAGE_PROJECT_URL ?? "https://flow.google.com/";
export const HOME_DIR = process.env.FLOW_IMAGE_HOME ?? join(homedir(), ".flow-image-mcp");
export const PROFILE_DIR = join(HOME_DIR, "chrome-profile");
export const CDP_PORT = Number(process.env.FLOW_IMAGE_CDP_PORT ?? 9334);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
const DEFAULT_IDLE_MS = 10 * 60_000;

const CHROME_PATHS = [
  process.env.FLOW_IMAGE_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;
let managedChild: ChildProcess | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let isBusyCheck: () => boolean = () => false;

/** Forces ?hl=en so Flow UI selectors stay in English regardless of Google account locale. */
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};

export function chromeExecutable(): string {
  const found = CHROME_PATHS.find((p) => existsSync(p));
  if (!found) throw new Error("Google Chrome not found. Set FLOW_IMAGE_CHROME to your Chrome executable path.");
  return found;
}

export function isCdpUp(): Promise<boolean> {
  return fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
}

export function idleTimeoutMs(): number {
  const raw = process.env.FLOW_IMAGE_IDLE_MS ?? (process.env.FLOW_IMAGE_IDLE_MIN ? String(Number(process.env.FLOW_IMAGE_IDLE_MIN) * 60_000) : undefined);
  if (raw === undefined) return DEFAULT_IDLE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IDLE_MS;
}

export function setBusyChecker(fn: () => boolean): void {
  isBusyCheck = fn;
}

/** Resets the 10-minute idle auto-shutdown timer for any Chrome instance launched by this process. */
export function touchBrowserActivity(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const ms = idleTimeoutMs();
  if (!managedChild || ms <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (isBusyCheck()) {
      touchBrowserActivity();
      return;
    }
    void closeManagedBrowser();
  }, ms);
  idleTimer.unref();
}

/** Gracefully closes Chrome only if this process launched it (never kills a user's manual window). */
export async function closeManagedBrowser(): Promise<boolean> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const child = managedChild;
  const b = browser;
  managedChild = null;
  browser = null;
  if (!child) return false;

  if (b?.isConnected()) {
    try {
      const cdp = await b.newBrowserCDPSession();
      await Promise.race([cdp.send("Browser.close"), new Promise((r) => setTimeout(r, 2000))]);
    } catch {
      // Fallback to process kill below.
    }
    await b.close().catch(() => {});
  }
  if (child.exitCode === null && !child.killed) {
    try {
      child.kill();
    } catch {}
  }
  return true;
}

export interface BrowserOptions {
  headless?: boolean;
}

async function getBrowser(startUrl = DEFAULT_PROJECT_URL, opts: BrowserOptions = {}): Promise<Browser> {
  if (browser?.isConnected()) {
    touchBrowserActivity();
    return browser;
  }
  const headless = opts.headless ?? process.env.FLOW_IMAGE_HEADLESS !== "0";
  if (!(await isCdpUp())) {
    mkdirSync(PROFILE_DIR, { recursive: true });
    const args = [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-mode",
      ...(headless ? ["--headless=new", "--disable-gpu"] : []),
      inEnglish(startUrl),
    ];
    const child = spawn(chromeExecutable(), args, { detached: true, stdio: "ignore" });
    child.unref();
    managedChild = child;
    child.once("exit", () => {
      if (managedChild === child) managedChild = null;
    });
    for (let i = 0; i < 40 && !(await isCdpUp()); i++) await new Promise((r) => setTimeout(r, 250));
    if (!(await isCdpUp())) {
      await closeManagedBrowser();
      throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
    }
  }
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (e) {
    if (!/context management is not supported/i.test(String(e))) throw e;
    await fetch(`${CDP_URL}/json/new?${inEnglish(startUrl)}`, { method: "PUT" }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1500));
    browser = await chromium.connectOverCDP(CDP_URL);
  }
  browser.on("disconnected", () => {
    browser = null;
  });
  touchBrowserActivity();
  return browser;
}

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
};

/** Returns the active Flow tab, launching Chrome (headless by default) or navigating when needed. */
export async function getFlowPage(targetProjectUrl = DEFAULT_PROJECT_URL, opts: BrowserOptions = {}): Promise<Page> {
  const b = await getBrowser(targetProjectUrl, opts);
  const ctx = b.contexts()[0];
  if (!ctx) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");

  const only = process.env.FLOW_IMAGE_TAB;
  let page = ctx.pages().find((p) => !p.isClosed() && FLOW_HOSTS.test(p.url()) && (!only || p.url().includes(only)));
  if (only && !page) throw new Error(`No Flow tab whose address contains "${only}" (FLOW_IMAGE_TAB).`);

  if (!page) {
    page = await ctx.newPage();
    await page.goto(inEnglish(targetProjectUrl), { waitUntil: "domcontentloaded" });
  } else if (!/\/about|accounts\.google\.com/.test(page.url()) && targetProjectUrl) {
    const want = pathOf(targetProjectUrl);
    if (want.startsWith("/project/") && pathOf(page.url()) !== want) {
      await page.goto(inEnglish(targetProjectUrl), { waitUntil: "domcontentloaded" });
    }
  }

  if (/^https:\/\/flow\.google\.com\//.test(page.url())) {
    const lang = await page.evaluate(() => document.documentElement.lang).catch(() => "");
    if (lang && !/^en\b/i.test(lang)) {
      await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 10_000 }).catch(() => {});
      const after = await page.evaluate(() => document.documentElement.lang).catch(() => "");
      if (after && !/^en\b/i.test(after)) {
        throw new Error(`Flow is showing in "${after}" instead of English; set ?hl=en or Google account language to English.`);
      }
    }
  }
  touchBrowserActivity();
  return page;
}
