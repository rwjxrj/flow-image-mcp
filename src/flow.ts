import { execFileSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { DEFAULT_PROJECT_URL, getFlowPage, HOME_DIR, inEnglish } from "./chrome.js";
import type { Job, DownloadQuality } from "./queue.js";

export type { DownloadQuality };
export interface FlowImageOptions {
  models: string[];
  aspect_ratios: string[];
  resolutions: string[];
  thinking_levels: string[];
  variants: string[];
  active?: {
    model?: string;
    aspect_ratio?: string;
    resolution?: string;
    thinking_level?: string;
    variants?: string;
  };
}
export interface FlowState {
  url: string;
  signedIn: boolean;
  inProject: boolean;
  plan?: string;
  credits_remaining?: number;
  composer?: string;
  options?: FlowImageOptions;
  hint?: string;
}
export interface FlowImageAsset {
  name: string;
  id?: string;
}

export const IMAGE_ASPECTS = ["21:9", "16:9", "4:3", "3:2", "5:4", "4:1", "8:1", "9:16", "3:4", "2:3", "4:5", "1:4", "1:8", "1:1"] as const;
export const CLASSIC_ASPECTS = ["16:9", "9:16", "4:3", "3:4", "1:1"];
const LEGACY_MODEL = /^\s*(nano banana( 2)?|latest)?\s*$/i;
const POLICY = /polic|prominent|public figure|celebrit|violat|safety|guideline/i;
const DOWNLOAD_DIR = join(HOME_DIR, "downloads");

const settingsTrigger = (p: Page) => p.getByRole("button", { name: "Settings trigger" });
const composerBox = (p: Page) => p.locator("flow-project-page flow-prompt-box .ProseMirror").first();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const visible = (l: Locator, ms = 300) => l.waitFor({ state: "visible", timeout: ms }).then(() => true, () => false);

/** Picks the highest-version non-Lite Nano Banana model index from Flow's model menu. */
export function newestNanoBanana(names: string[]): number {
  const ver = (n: string) => /nano banana\s+(\d+(?:\.\d+)*)/i.exec(n)?.[1]?.split(".").map(Number);
  let best = -1;
  names.forEach((n, i) => {
    const v = ver(n);
    if (!v || /\blite\b/i.test(n)) return;
    const b = best < 0 ? undefined : ver(names[best])!;
    if (!b || v.some((x, k) => x !== (b[k] ?? 0) && v.slice(0, k).every((y, j) => y === (b[j] ?? 0)) && x > (b[k] ?? 0))) best = i;
  });
  return best;
}

/** Picks the highest numeric resolution (e.g. "1k", "2k", "4k") from live Flow options. */
export function highestResolution(resolutions: string[]): number {
  let best = -1;
  let bestNum = -1;
  resolutions.forEach((r, i) => {
    const n = Number(/^(\d+)k$/i.exec(r.trim())?.[1] ?? NaN);
    if (!Number.isNaN(n) && n > bestNum) {
      bestNum = n;
      best = i;
    }
  });
  return best;
}

/** Matches a requested resolution (e.g. "2k", "2", "highest") against live Flow options. */
export function matchResolution(requested: string, available: string[]): string | undefined {
  const clean = requested.trim().toLowerCase();
  if (/^(highest|max|latest)$/.test(clean)) {
    const idx = highestResolution(available);
    return idx >= 0 ? available[idx] : undefined;
  }
  const normalized = /^\d+$/.test(clean) ? `${clean}k` : clean;
  return available.find((r) => r.trim().toLowerCase() === normalized);
}

/** Detects image/archive file extension from magic bytes. */
export function extensionOf(fileOrBuf: string | Buffer): string {
  let head: Buffer;
  if (Buffer.isBuffer(fileOrBuf)) {
    head = fileOrBuf.subarray(0, 12);
  } else {
    head = Buffer.alloc(12);
    const fd = openSync(fileOrBuf, "r");
    try {
      readSync(fd, head, 0, 12, 0);
    } finally {
      closeSync(fd);
    }
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  return ".bin";
}

function moveFile(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    copyFileSync(src, dest);
    unlinkSync(src);
  }
}

function extractZip(zip: string, dest: string): string[] {
  mkdirSync(dest, { recursive: true });
  try {
    execFileSync("tar", ["-xf", zip, "-C", dest], { stdio: "ignore" });
  } catch {
    execFileSync("unzip", ["-o", "-q", zip, "-d", dest], { stdio: "ignore" });
  }
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      if (f.startsWith(".") || f === "__MACOSX") continue;
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dest);
  return out;
}

async function dismissOverlays(page: Page): Promise<void> {
  const dirty = await page.evaluate(() => ({
    modal: !!document.querySelector("flow-change-log-modal"),
    backdrop: document.querySelectorAll(".cdk-overlay-backdrop-showing").length,
    agentPanel: !!document.querySelector("flow-agent-panel .agent-panel-header"),
  }));
  if (!dirty.modal && !dirty.backdrop && !dirty.agentPanel) return;

  const back = page.getByRole("button", { name: "Back to project" });
  if (await visible(back, 200)) await back.click().catch(() => {});

  if (dirty.modal) {
    const modal = page.locator("flow-change-log-modal");
    const start = modal.getByRole("button", { name: "Get started" });
    const slides = modal.frameLocator("iframe");
    for (let i = 0; i < 15 && !(await start.isEnabled().catch(() => false)); i++) {
      const next = slides.getByRole("button", { name: "Next" }).locator("visible=true").first();
      if (await next.count().catch(() => 0)) await next.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(300);
    }
    if (await start.isEnabled().catch(() => false)) await start.click().catch(() => {});
    else await page.keyboard.press("Escape").catch(() => {});
    await modal.waitFor({ state: "detached", timeout: 4000 }).catch(() => {});
  }

  if (dirty.agentPanel) {
    await page.locator("flow-agent-panel .agent-panel-header").getByRole("button", { name: "Close", exact: true }).click().catch(() => {});
  }
  await page.keyboard.press("Escape").catch(() => {});
  const closePanel = page.getByRole("button", { name: "Close account panel" });
  if (await visible(closePanel, 200)) await closePanel.click().catch(() => {});

  const showing = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing");
  for (let i = 0; i < 4 && (await showing.count().catch(() => 0)); i++) {
    await showing.last().click({ force: true, timeout: 2000 }).catch(() => {});
  }
}

async function prepProjectPage(page: Page, clearFilters = false): Promise<void> {
  await dismissOverlays(page);
  const root = page.url().match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0];
  if (root && new URL(page.url()).pathname.replace(/\/+$/, "") !== new URL(root).pathname) {
    await page.goto(inEnglish(root), { waitUntil: "domcontentloaded" });
  }
  const allMedia = page.locator("flow-project-page").getByRole("button", { name: "All media", exact: true });
  if ((await visible(allMedia, 200)) && (await allMedia.getAttribute("aria-pressed").catch(() => null)) !== "true") {
    await allMedia.click().catch(() => {});
  } else if (clearFilters) {
    const filter = page.getByRole("button", { name: "Filtering and sorting options" });
    if (await visible(filter, 200)) {
      await filter.click().catch(() => {});
      const menu = page.locator(".cdk-overlay-container");
      if (await menu.locator("input[type=checkbox]:checked").count().catch(() => 0)) {
        await page.getByRole("button", { name: "Clear all filters" }).click().catch(() => {});
      }
      await page.keyboard.press("Escape");
    }
  }
  await page.evaluate(() => document.querySelectorAll(".page-container").forEach((e) => (e.scrollTop = 0)));
}

async function ensureInProject(page: Page): Promise<void> {
  if (/\/project\//.test(page.url()) || /\/about|accounts\.google\.com/.test(page.url())) return;
  const existing = page.locator('a[href*="/project/"]').first();
  const createBtn = page.getByRole("button", { name: /new project/i }).first();
  await Promise.race([
    existing.waitFor({ state: "visible", timeout: 10_000 }),
    createBtn.waitFor({ state: "visible", timeout: 10_000 }),
  ]).catch(() => {});
  if (await visible(existing, 200)) await existing.click();
  else if (await visible(createBtn, 200)) await createBtn.click();
  else return;
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { timeout: 30_000 }).catch(() => {});
}

function assertSignedIn(page: Page, projectUrl: string): FlowState {
  const url = page.url();
  const signedIn = !/\/about|accounts\.google\.com/.test(url);
  const inProject = /\/project\//.test(url);
  if (!signedIn) return { url, signedIn, inProject, hint: "Not signed in. Run `npm run login` and sign in to Google in the Flow Chrome window." };
  if (!inProject) return { url, signedIn, inProject, hint: `Signed in, but could not open a Flow project from ${projectUrl}` };
  return { url, signedIn, inProject };
}

/** Reads live radiogroups (mode, resolution, thinking level, variants) from the open Flow settings popover. */
async function readPopoverGroups(page: Page) {
  return page.locator(".cdk-overlay-pane:has(.credit-cost-label)").evaluate((el) => {
    const groups = [...el.querySelectorAll('[role="radiogroup"]')].map((g) =>
      [...g.querySelectorAll('[role="radio"]')].map((r) => ({
        text: (r.textContent ?? "").replace(/\s+/g, " ").trim(),
        checked: r.getAttribute("aria-checked") === "true",
      })),
    );
    const out: {
      resolutions: string[];
      thinking_levels: string[];
      variants: string[];
      aspect_ratios: string[];
      active: Record<string, string | undefined>;
    } = { resolutions: [], thinking_levels: [], variants: [], aspect_ratios: [], active: {} };

    for (const opts of groups) {
      const texts = opts.map((o) => o.text).filter(Boolean);
      const checked = opts.find((o) => o.checked)?.text;
      if (!texts.length) continue;
      if (texts.some((t) => /^(image|videocam)?\s*(image|video)$/i.test(t))) continue;
      if (texts.every((t) => /^\d+k$/i.test(t))) {
        out.resolutions = texts;
        out.active.resolution = checked;
      } else if (texts.every((t) => /^x\d+$/i.test(t))) {
        out.variants = texts;
        out.active.variants = checked;
      } else if (texts.every((t) => /^\d+:\d+$/.test(t))) {
        out.aspect_ratios = texts;
        out.active.aspect_ratio = checked;
      } else {
        out.thinking_levels = texts;
        out.active.thinking_level = checked;
      }
    }
    return out;
  });
}

async function openSettingsPopover(page: Page): Promise<void> {
  const trigger = settingsTrigger(page);
  const classic = page.getByRole("radio", { name: "Image", exact: true });
  const xRadio = page.locator(".cdk-overlay-pane").getByRole("radio", { name: /^x[1-4]$/ }).first();
  if (!(await visible(classic, 100)) && !(await visible(xRadio, 100))) {
    await trigger.click();
    await Promise.race([classic.waitFor({ state: "visible", timeout: 3000 }), xRadio.waitFor({ state: "visible", timeout: 3000 })]).catch(() => {});
  }
}

async function closeSettingsPopover(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  await page.keyboard.press("Escape");
  if (await page.locator(".cdk-overlay-pane:has(.credit-cost-label)").count()) await settingsTrigger(page).click().catch(() => {});
}

/** Dynamically inspects Flow's live UI to return currently available models, ratios, resolutions, and thinking levels. */
export async function discoverImageOptions(page: Page): Promise<FlowImageOptions> {
  await openSettingsPopover(page);
  try {
    const imgRadio = page.getByRole("radio", { name: "Image", exact: true }).first();
    if ((await visible(imgRadio, 200)) && !(await imgRadio.isChecked())) await imgRadio.click();

    const groups = await readPopoverGroups(page);
    let models: string[] = [];
    let activeModel: string | undefined;
    const modelBtn = page.getByRole("button", { name: "Select model family" });
    if (await visible(modelBtn, 200)) {
      activeModel = (await modelBtn.innerText()).replace(/\s*arrow_drop_down\s*$/i, "").replace(/\s+/g, " ").trim();
      await modelBtn.click();
      const items = page.getByRole("menuitem");
      if (await visible(items.first(), 2500)) {
        models = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
      }
      await page.keyboard.press("Escape");
    } else {
      const shown = (await settingsTrigger(page).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (shown) activeModel = shown;
    }

    let aspectRatios = groups.aspect_ratios;
    let activeAspect = groups.active.aspect_ratio;
    const aspectBtn = page.getByRole("button", { name: /^Aspect ratio:/ }).first();
    if (await visible(aspectBtn, 200)) {
      activeAspect = (await aspectBtn.getAttribute("aria-label"))?.replace(/^Aspect ratio:\s*/, "").trim();
      await aspectBtn.click();
      const items = page.getByRole("menuitemradio");
      if (await visible(items.first(), 2500)) {
        aspectRatios = (await items.allInnerTexts()).map((t) => t.trim().split(/\s+/)[0]).filter(Boolean);
      }
      await page.keyboard.press("Escape");
    }

    return {
      models,
      aspect_ratios: aspectRatios,
      resolutions: groups.resolutions,
      thinking_levels: groups.thinking_levels,
      variants: groups.variants,
      active: {
        model: activeModel,
        aspect_ratio: activeAspect,
        resolution: groups.active.resolution,
        thinking_level: groups.active.thinking_level,
        variants: groups.active.variants,
      },
    };
  } finally {
    await closeSettingsPopover(page);
  }
}

/** Checks login status, active project URL, plan, remaining credits, and live generation options. */
export async function getFlowState(detailed = false, projectUrl = DEFAULT_PROJECT_URL): Promise<FlowState> {
  const page = await getFlowPage(projectUrl);
  await ensureInProject(page);
  const state = assertSignedIn(page, projectUrl);
  if (!state.signedIn || !state.inProject || !detailed) return state;

  await dismissOverlays(page);
  state.plan = await page.getByRole("button", { name: "Account details" }).innerText().then((t) => t.trim().split("\n")[0], () => undefined);
  state.composer = await settingsTrigger(page).innerText().then((t) => t.replace(/\s+/g, " ").trim(), () => undefined);
  await page.getByRole("button", { name: "Account details" }).click({ timeout: 4000 });
  try {
    const link = page.getByRole("link", { name: /Google Flow credits/ });
    await link.waitFor({ state: "visible", timeout: 4000 });
    const n = Number((await link.innerText()).replace(/,/g, "").match(/\d+/)?.[0] ?? NaN);
    if (!Number.isNaN(n)) state.credits_remaining = n;
  } finally {
    await dismissOverlays(page);
  }
  state.options = await discoverImageOptions(page).catch(() => undefined);
  return state;
}

async function applySettings(page: Page, job: Job, direct: boolean): Promise<number> {
  const s = job.params;
  const trigger = settingsTrigger(page);
  await openSettingsPopover(page);

  const pickRadio = async (name: string) => {
    const r = page.getByRole("radio", { name, exact: true }).first();
    if (!(await visible(r, 1500))) throw new Error(`Flow has no "${name}" option for the current mode/model.`);
    if (!(await r.isChecked())) await r.click();
  };

  if (!direct) await pickRadio("Image");

  const model = LEGACY_MODEL.test(s.model ?? "") ? "latest" : s.model!;
  const modelBtn = page.getByRole("button", { name: "Select model family" });
  if (await visible(modelBtn, 200)) {
    const cur = (await modelBtn.innerText()).toLowerCase();
    if (model === "latest" || !cur.includes(model.toLowerCase())) {
      await modelBtn.click();
      const items = page.getByRole("menuitem");
      await items.first().waitFor({ state: "visible", timeout: 4000 });
      const names = (await items.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
      const idx = model === "latest" ? newestNanoBanana(names) : names.findIndex((n) => n.toLowerCase().includes(model.toLowerCase()));
      if (idx < 0 || (model === "latest" && cur.includes(names[idx].toLowerCase()))) {
        await page.keyboard.press("Escape");
        if (idx < 0 && model !== "latest") throw new Error(`Model "${model}" not found. Available: ${names.join(", ")}`);
      } else {
        await items.nth(idx).click();
      }
    }
  } else if (model !== "latest") {
    const shown = (await trigger.innerText().catch(() => "")).toLowerCase();
    if (!shown.includes(model.toLowerCase())) throw new Error(`Flow offers no model choice here (currently "${shown}").`);
  }

  if (s.aspect_ratio) {
    const aspectBtn = page.getByRole("button", { name: /^Aspect ratio:/ }).first();
    if (await visible(aspectBtn, 200)) {
      const cur = (await aspectBtn.getAttribute("aria-label"))?.replace(/^Aspect ratio:\s*/, "").trim();
      if (cur !== s.aspect_ratio) {
        await aspectBtn.click();
        const item = page.getByRole("menuitemradio", { name: new RegExp(`^${escapeRe(s.aspect_ratio)}(\\s|$)`) }).first();
        if (!(await visible(item, 3000))) {
          const offered = (await page.getByRole("menuitemradio").allInnerTexts().catch(() => []))
            .map((t) => t.trim().split(/\s+/)[0])
            .filter(Boolean);
          await page.keyboard.press("Escape");
          throw new Error(`Flow does not support aspect ratio ${s.aspect_ratio} here. Live options: ${offered.join(", ")}`);
        }
        await item.click();
      }
    } else {
      await pickRadio(s.aspect_ratio);
    }
  }

  if (s.resolution || s.thinking_level) {
    const groups = await readPopoverGroups(page);
    if (s.resolution) {
      if (!groups.resolutions.length) throw new Error("Flow exposes no resolution options for this model/mode.");
      const target = matchResolution(s.resolution, groups.resolutions);
      if (!target) throw new Error(`Resolution "${s.resolution}" is not available. Live options: ${groups.resolutions.join(", ")}`);
      await pickRadio(target);
    }
    if (s.thinking_level) {
      if (!groups.thinking_levels.length) throw new Error("Flow exposes no Thinking level options for this model/mode.");
      const want = s.thinking_level.trim().toLowerCase();
      const target = groups.thinking_levels.find((t) => t.toLowerCase() === want);
      if (!target) throw new Error(`Thinking level "${s.thinking_level}" is not available. Live options: ${groups.thinking_levels.join(", ")}`);
      await pickRadio(target);
    }
  }

  await pickRadio(`x${s.variants ?? 1}`);
  const quote = page.getByRole("link", { name: /^\d[\d,]*\s+credits?$/ }).first();
  await quote.waitFor({ state: "visible", timeout: 3000 });
  const cost = Number((await quote.innerText()).replace(/,/g, "").match(/\d+/)?.[0] ?? NaN);
  await closeSettingsPopover(page);
  if (Number.isNaN(cost)) throw new Error("Could not read credit cost from Flow.");
  return cost;
}

async function uploadAndAttach(page: Page, job: Job, refs: string[], direct: boolean): Promise<void> {
  const uploaded: string[] = [];
  for (const [i, ref] of refs.entries()) {
    if (ref.startsWith("asset:")) {
      uploaded.push(ref.slice(6).trim());
      continue;
    }
    if (!existsSync(ref)) throw new Error(`Reference image not found: ${ref}`);
    const name = `fm-${job.id}-r${i + 1}${extname(ref).toLowerCase()}`;
    const dir = mkdtempSync(join(tmpdir(), "flow-img-"));
    try {
      const staged = join(dir, name);
      copyFileSync(ref, staged);
      const chooser = page.waitForEvent("filechooser", { timeout: 10_000 });
      const menu = page.getByRole("button", { name: "Add media menu" });
      if (await visible(menu, 200)) {
        await menu.click();
        await page.getByRole("menuitem", { name: "Upload", exact: true }).click();
      } else {
        await page.getByRole("button", { name: "Add ingredients to the prompt box" }).click({ timeout: 5000 });
        await page.getByRole("button", { name: "Upload media", exact: true }).click({ timeout: 5000 });
      }
      await (await chooser).setFiles(staged);
      const tile = page.locator(`flow-grid-tile-container[aria-label="${name.replace(/"/g, '\\"')}"]:has([data-media-id])`).first();
      await tile.waitFor({ state: "attached", timeout: 90_000 });
      if (await visible(page.getByRole("button", { name: "Upload media", exact: true }), 200)) await page.keyboard.press("Escape");
      uploaded.push(name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (direct) {
    const remove = page.getByRole("button", { name: "Remove command" });
    if (await visible(remove, 200)) await remove.click();
    await composerBox(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("/");
    const opt = page.getByRole("listbox", { name: "Commands" }).getByRole("option", { name: /^\/image\b/ });
    await opt.waitFor({ state: "visible", timeout: 4000 });
    await opt.click();
    await remove.waitFor({ state: "visible", timeout: 4000 });
  }

  const opener = page.getByRole("button", { name: "Add ingredients to the prompt box" });
  const list = page.getByRole("listbox", { name: "Asset list" });
  for (const name of uploaded) {
    await opener.click();
    await list.waitFor({ state: "visible", timeout: 6000 });
    const allTab = page.getByRole("tab", { name: "All", exact: true });
    if ((await visible(allTab, 200)) && (await allTab.getAttribute("aria-selected")) !== "true") await allTab.click();
    let option = list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();
    if (!(await visible(option, 800))) {
      for (const tab of ["Uploads", "Characters", "Avatars"]) {
        const t = page.getByRole("tab", { name: tab, exact: true });
        if (!(await visible(t, 200))) continue;
        await t.click();
        option = list.getByRole("option", { name: new RegExp(`^${escapeRe(name)}`, "i") }).first();
        if (await visible(option, 1000)) break;
      }
    }
    await option.waitFor({ state: "visible", timeout: 8000 });
    await option.click();
    const add = page.getByRole("button", { name: "Add to prompt", exact: true });
    if (await visible(add, 600)) await add.click().catch(() => {});
    await list.waitFor({ state: "hidden", timeout: 6000 });
  }
  if (uploaded.length) {
    const attached = await page.getByRole("button", { name: "Ingredient" }).count();
    if (attached < uploaded.length) throw new Error(`Only ${attached} of ${uploaded.length} reference image(s) attached; nothing was generated.`);
  }
}

async function readGridSnapshot(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("flow-grid-tile-container")].map((t) => {
      const img = t.querySelector("img");
      const media = t.querySelector("img[data-media-id], video[data-media-id], img[src], video[src]");
      const src = media?.getAttribute("src") ?? "";
      const id = media?.getAttribute("data-media-id") || src.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0] || "";
      const label = t.getAttribute("aria-label") ?? "";
      const text = (t as HTMLElement).innerText ?? "";
      return {
        id: id || (label ? `title:${label}` : ""),
        label,
        isImage: !!t.querySelector("flow-image-tile") && !t.querySelector("flow-collection-tile"),
        isError: !!t.querySelector("flow-error-tile"),
        errorText: t.querySelector("flow-error-tile .error-message-text")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        pct: text.match(/\d+%/)?.[0] ?? "",
        ready: !!img && img.complete && img.naturalWidth > 0 && !!img.src,
        src: img?.getAttribute("src") ?? "",
      };
    }),
  );
}

async function waitForNewImages(page: Page, beforeIds: Set<string>, count: number, job: Job): Promise<string[]> {
  const deadline = Date.now() + 180_000;
  let retriesLeft = job.params.retries ?? 1;
  while (Date.now() < deadline) {
    await page.waitForTimeout(250);
    const tiles = await readGridSnapshot(page);
    const fresh = tiles.filter((t) => t.id && !beforeIds.has(t.id) && !t.label.startsWith("fm-") && t.isImage && !t.pct && t.ready);
    const ids = [...new Set(fresh.map((t) => t.id))];
    if (ids.length >= count) return ids.slice(0, count);

    const activePct = tiles.slice(0, 8).map((t) => t.pct).filter(Boolean);
    job.progress = activePct.join(", ") || undefined;
    if (activePct.length) continue;

    const firstOld = tiles.findIndex((t) => t.id && beforeIds.has(t.id));
    const head = firstOld >= 0 ? tiles.slice(0, firstOld) : tiles;
    const newErrors = head.filter((t) => t.isError);
    if (newErrors.length <= 0) continue;

    const errTile = page.locator("flow-grid-tile-container:has(flow-error-tile)").first();
    const reason = newErrors[0]?.errorText || "unknown error";
    if (POLICY.test(reason)) throw new Error(`Flow refused this generation on policy grounds: "${reason}". Nothing was charged.`);
    if (retriesLeft > 0) {
      retriesLeft--;
      job.progress = "Flow failed, retrying";
      const retryBtn = errTile.getByRole("button", { name: "Retry" });
      if (await visible(retryBtn, 1000)) {
        await retryBtn.click().catch(() => {});
        await page.waitForTimeout(500);
        continue;
      }
    }
    if (ids.length) return ids;
    throw new Error(`Flow failed image generation ("${reason}"). Nothing was charged.`);
  }
  throw new Error("Timed out after 180s waiting for Flow image generation.");
}

const tileLocator = (page: Page, id: string) =>
  page
    .locator(
      id.startsWith("title:")
        ? `flow-grid-tile-container[aria-label="${id.slice(6).replace(/"/g, '\\"')}"]`
        : `flow-grid-tile-container:has([data-media-id="${id}"]), flow-grid-tile-container:has([src*="${id}"])`,
    )
    .first();

/** Direct in-browser FIFE =s0 fetch: ~100ms, full native resolution, zero UI menus or disk polling. */
async function fetchOriginalDirect(page: Page, tile: Locator, targetStem: string): Promise<string | null> {
  const src = await tile.locator("img").first().getAttribute("src").catch(() => null);
  if (!src || !src.includes("flow.google.com/asb/")) return null;
  const base = src.split("?")[0];
  const fullUrl = /=[^=/]+$/.test(base) ? base.replace(/=[^=/]+$/, "=s0") : `${base}=s0`;
  const b64 = await page.evaluate(async (u) => {
    const r = await fetch(u);
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }, fullUrl);
  if (!b64) return null;
  const buf = Buffer.from(b64, "base64");
  const dest = `${targetStem}${extensionOf(buf)}`;
  writeFileSync(dest, buf);
  return dest;
}

/** Fallback / Upscaled (4K/8K) downloader via Flow's tile menu + isolated CDP download folder. */
async function downloadViaMenu(page: Page, tile: Locator, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  mkdirSync(DOWNLOAD_DIR, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: DOWNLOAD_DIR, eventsEnabled: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const before = new Set(readdirSync(DOWNLOAD_DIR));
        await tile.scrollIntoViewIfNeeded();
        await tile.hover();
        const more = tile.getByRole("button", { name: "More options" });
        if (await visible(more, 2000)) await more.click();
        else await tile.click({ button: "right" });

        const dlItem = page.getByRole("menuitem", { name: "Download", exact: true });
        if (!(await visible(dlItem, 5000))) throw new Error("Flow's tile menu did not open.");
        await dlItem.hover();
        const orig = page.getByRole("menuitem", { name: /original/i }).first();
        if (await visible(orig, 2500)) {
          const enabled = '[role="menuitem"]:not([aria-disabled="true"]):not([disabled])';
          const up =
            quality === "4k" || quality === "8k"
              ? page.locator(enabled).filter({ hasText: new RegExp(`\\b${quality}\\b`, "i") }).first()
              : page.locator(enabled).filter({ hasText: /upscaled/i }).first();
          if (quality !== "original") {
            if (!(await visible(up, 300))) throw new Error(`Download quality "${quality}" is not available or disabled on this tile.`);
            await up.click();
          } else {
            await orig.click();
          }
        } else {
          await dlItem.click();
        }

        const deadline = Date.now() + (quality === "upscaled" ? 600_000 : 120_000);
        const sizes = new Map<string, number>();
        let downloaded = "";
        while (Date.now() < deadline && !downloaded) {
          await page.waitForTimeout(150);
          for (const f of readdirSync(DOWNLOAD_DIR)) {
            if (before.has(f) || f.endsWith(".crdownload") || f.startsWith(".")) continue;
            const p = join(DOWNLOAD_DIR, f);
            const sz = statSync(p).size;
            if (sz > 0 && sizes.get(p) === sz) {
              downloaded = p;
              break;
            }
            sizes.set(p, sz);
          }
        }
        if (!downloaded) throw new Error("Download timed out in Flow download directory.");
        await page.keyboard.press("Escape").catch(() => {});

        const kind = extensionOf(downloaded);
        if (kind !== ".zip") {
          const dest = `${targetStem}${kind}`;
          moveFile(downloaded, dest);
          return [dest];
        }
        const work = mkdtempSync(join(tmpdir(), "flow-zip-"));
        try {
          const takes = extractZip(downloaded, work).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
          const out = takes.map((p, i) => {
            const dest = `${targetStem}${i ? `-v${i + 1}` : ""}${extensionOf(p)}`;
            moveFile(p, dest);
            return dest;
          });
          moveFile(downloaded, `${targetStem}-takes.zip`);
          if (!out.length) throw new Error("Flow sent an empty ZIP.");
          return out;
        } finally {
          rmSync(work, { recursive: true, force: true });
        }
      } catch (err) {
        await page.keyboard.press("Escape").catch(() => {});
        if (attempt === 2) throw err;
        await page.waitForTimeout(600);
      }
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
  return [];
}

async function saveTile(page: Page, tile: Locator, targetStem: string, quality: DownloadQuality): Promise<string[]> {
  if (quality === "original") {
    const direct = await fetchOriginalDirect(page, tile, targetStem).catch(() => null);
    if (direct) return [direct];
  }
  return downloadViaMenu(page, tile, targetStem, quality);
}

/** Runs one image generation job (or resumes download if images were already generated). */
export async function runImageGeneration(job: Job): Promise<string[]> {
  const s = job.params;
  const page = await readyPage(s.project_url);

  await prepProjectPage(page);
  mkdirSync(s.output_dir, { recursive: true });

  // Resume download directly if retry was called after images were already produced in Flow.
  if (!job.generatedIds?.length) {
    const direct = await page.getByRole("textbox", { name: /for direct prompting/ }).isVisible().catch(() => false);
    if (!direct) {
      const agent = page.getByRole("button", { name: /^(Flow )?Agent$/ });
      if ((await agent.getAttribute("aria-pressed").catch(() => null)) === "true") await agent.click().catch(() => {});
    }
    const clear = page.getByRole("button", { name: "Clear prompt" });
    if (await visible(clear, 150)) await clear.click();

    const beforeSnap = await readGridSnapshot(page);
    const beforeIds = new Set(beforeSnap.map((t) => t.id).filter(Boolean));

    if (s.reference_images?.length) await uploadAndAttach(page, job, s.reference_images, direct);
    else if (direct) {
      const remove = page.getByRole("button", { name: "Remove command" });
      if (await visible(remove, 150)) await remove.click();
    }

    job.credits = await applySettings(page, job, direct);
    if (job.credits > s.max_credits) {
      throw new Error(`Flow quotes ${job.credits} credits, above max_credits=${s.max_credits}. Nothing was generated.`);
    }

    await composerBox(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(s.prompt.replace(/\s*\n+\s*/g, " ").trim());

    const start = page.getByRole("button", { name: "Start generation" });
    if (!(await start.isEnabled())) throw new Error("Flow's Start generation button is disabled; prompt or inputs were not accepted.");
    await start.click();

    job.generatedIds = await waitForNewImages(page, beforeIds, s.variants ?? 1, job);
    job.progress = undefined;
  }

  const quality = s.download_quality ?? "original";
  const ids = job.generatedIds;
  if (quality === "original") {
    const settled = await Promise.all(
      ids.map((id, i) => saveTile(page, tileLocator(page, id), join(s.output_dir, ids.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem), quality)),
    );
    return settled.flat();
  }
  const files: string[] = [];
  for (const [i, id] of ids.entries()) {
    files.push(...(await saveTile(page, tileLocator(page, id), join(s.output_dir, ids.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem), quality)));
  }
  return files;
}

async function scanGrid(page: Page, opts: { limit?: number; match?: (a: FlowImageAsset) => boolean } = {}): Promise<FlowImageAsset[]> {
  await prepProjectPage(page);
  const seen = new Map<string, FlowImageAsset>();
  for (let step = 0; step < 150; step++) {
    const batch = await page.evaluate(() =>
      [...document.querySelectorAll("flow-grid-tile-container")]
        .filter((t) => t.querySelector("flow-image-tile") && !t.querySelector("flow-collection-tile"))
        .map((t) => {
          const media = t.querySelector("img[data-media-id], img[src]");
          const id = media?.getAttribute("data-media-id") || media?.getAttribute("src")?.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0];
          return { name: t.getAttribute("aria-label") ?? "", id };
        }),
    );
    for (const a of batch) {
      if (!a.name) continue;
      const key = a.id || a.name;
      if (!seen.has(key)) seen.set(key, a);
      if (opts.match?.(a)) return [...seen.values()];
      if (opts.limit && seen.size >= opts.limit) return [...seen.values()];
    }
    const moved = await page.evaluate(() => {
      const el = document.querySelector(".page-container");
      if (!el) return false;
      const prev = el.scrollTop;
      el.scrollTop = prev + el.clientHeight * 0.85;
      return el.scrollTop > prev;
    });
    if (!moved) break;
    await page.waitForTimeout(120);
  }
  return [...seen.values()];
}

async function readyPage(projectUrl = DEFAULT_PROJECT_URL): Promise<Page> {
  const page = await getFlowPage(projectUrl);
  await ensureInProject(page);
  const state = assertSignedIn(page, projectUrl);
  if (!state.signedIn || !state.inProject) throw new Error(state.hint);
  return page;
}

async function findAssetTile(page: Page, opts: { name?: string; id?: string; exact?: boolean }): Promise<{ asset: FlowImageAsset; tile: Locator }> {
  const match = (a: FlowImageAsset) =>
    opts.id
      ? a.id === opts.id
      : Boolean(opts.name && (opts.exact ? a.name === opts.name : a.name.toLowerCase().startsWith(opts.name.toLowerCase())));
  const found = (await scanGrid(page, { match })).find(match);
  if (!found) throw new Error(`No matching image found (${opts.id ?? opts.name}). Call flow_image_assets first.`);
  const tile = found.id
    ? tileLocator(page, found.id)
    : page.locator(`flow-grid-tile-container[aria-label="${found.name.replace(/"/g, '\\"')}"]`).first();
  return { asset: found, tile };
}

export async function listImageAssets(projectUrl = DEFAULT_PROJECT_URL, limit = 100): Promise<FlowImageAsset[]> {
  return scanGrid(await readyPage(projectUrl), { limit });
}

export async function downloadImageAsset(
  opts: { name?: string; id?: string; targetStem: string; quality?: DownloadQuality; projectUrl?: string },
): Promise<string[]> {
  const page = await readyPage(opts.projectUrl);
  const { tile } = await findAssetTile(page, opts);
  return saveTile(page, tile, opts.targetStem, opts.quality ?? "original");
}

export async function trashImageAsset(opts: { name?: string; id?: string; projectUrl?: string }): Promise<{ trashed: string; id?: string }> {
  const page = await readyPage(opts.projectUrl);
  const { asset, tile } = await findAssetTile(page, { ...opts, exact: true });
  await tile.scrollIntoViewIfNeeded();
  await tile.hover();
  await tile.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "Move to trash", exact: true }).click();
  await tile.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  if (await tile.count()) throw new Error(`"${asset.name}" is still in the project; Flow did not move it to Trash.`);
  return { trashed: asset.name, id: asset.id };
}
