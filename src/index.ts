#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { closeManagedBrowser, DEFAULT_PROJECT_URL, isCdpUp, setBusyChecker } from "./chrome.js";
import {
  downloadImageAsset,
  getFlowState,
  listImageAssets,
  runImageGeneration,
  trashImageAsset,
} from "./flow.js";
import { JobQueue, type Job } from "./queue.js";

const PATIENCE_MS = 45_000;
const WAIT_CAP_MS = 50_000;

const queue = new JobQueue(runImageGeneration);
setBusyChecker(() => queue.busy);
const server = new McpServer({ name: "flow-image-mcp", version: "0.2.0" });

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const err = (e: unknown) => ({ content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }], isError: true });
const wrap = (fn: () => Promise<unknown>) => fn().then(ok, err);

async function workspaceBase(): Promise<string> {
  if (server.server.getClientCapabilities()?.roots) {
    const res = await server.server.listRoots(undefined, { timeout: 1000 }).catch(() => null);
    const fileRoot = res?.roots?.find((r) => r.uri.startsWith("file://"));
    if (fileRoot) return fileURLToPath(fileRoot.uri);
  }
  return process.cwd();
}

export async function resolveOutputDir(outputDir?: string, project?: string): Promise<{ root: string; dir: string }> {
  const base = await workspaceBase();
  const root = process.env.FLOW_IMAGE_OUT ? resolve(process.env.FLOW_IMAGE_OUT) : join(base, "flow_image_output");
  if (outputDir) return { root, dir: isAbsolute(outputDir) ? resolve(outputDir) : resolve(base, outputDir) };
  const sub = project?.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "");
  return { root, dir: sub ? join(root, sub) : root };
}

function nextImageStem(outputDir: string): string {
  let max = 0;
  if (existsSync(outputDir)) {
    for (const f of readdirSync(outputDir)) {
      const n = Number(f.match(/^img-(\d+)/)?.[1] ?? 0);
      if (n > max) max = n;
    }
  }
  for (const j of queue.list()) {
    if (resolve(j.params.output_dir) === resolve(outputDir)) {
      const n = Number(j.params.file_stem.match(/\d+/)?.[0] ?? 0);
      if (n > max) max = n;
    }
  }
  return `img-${String(max + 1).padStart(3, "0")}`;
}

const jobView = (j: Job) => ({
  id: j.id,
  status: j.status,
  file_stem: j.params.file_stem,
  output_dir: j.params.output_dir,
  files: j.files,
  credits: j.credits,
  progress: j.progress,
  error: j.error,
  createdAt: j.createdAt,
  finishedAt: j.finishedAt,
});

server.registerTool(
  "flow_image_generate",
  {
    description:
      "Generate 1-4 images in Google Flow (models, aspect ratios, resolution 1k/2k, thinking level, up to 3 reference images, credit guard) and auto-download to <workspace>/flow_image_output.",
    inputSchema: {
      prompt: z.string().min(1).describe("Image generation prompt."),
      output_dir: z.string().optional().describe("Output directory (defaults to <workspace>/flow_image_output)."),
      project: z.string().optional().describe("Optional subfolder under flow_image_output."),
      file_stem: z.string().optional().describe("Output filename stem without extension (default: auto-numbered img-001...)."),
      aspect_ratio: z.string().optional().describe("Aspect ratio (e.g. '16:9', '1:1', '9:16', '4:3', '21:9'; auto-validated against Flow's live options)."),
      model: z.string().optional().describe("Model name (defaults to latest non-Lite Nano Banana; call flow_image_status(detailed=true) for live models)."),
      resolution: z.string().optional().describe("Generation resolution (e.g. '1k', '2k', or 'highest'; auto-validated against Flow's live options)."),
      thinking_level: z.string().optional().describe("Thinking depth (e.g. 'Low', 'Medium', 'High'; auto-validated against Flow's live options)."),
      variants: z.number().int().min(1).max(4).optional().default(1).describe("Number of variants (1-4)."),
      reference_images: z.array(z.string()).max(3).optional().describe("Up to 3 local paths or 'asset:<name>' references."),
      download_quality: z.enum(["original", "upscaled", "4k", "8k"]).optional().default("original").describe("Download quality: original (fast native), upscaled, 4k, or 8k."),
      max_credits: z.number().int().min(0).optional().default(20).describe("Abort before generating if quote exceeds this limit."),
      retries: z.number().int().min(0).max(3).optional().default(1).describe("Auto-retry count on transient Flow error tiles."),
      wait: z.boolean().optional().default(true).describe("Wait up to 45s for completion; if still running, returns job_id."),
      project_url: z.string().url().optional().describe(`Target Flow project URL (default: ${DEFAULT_PROJECT_URL}).`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  (args) =>
    wrap(async () => {
      const { dir } = await resolveOutputDir(args.output_dir, args.project);
      mkdirSync(dir, { recursive: true });
      const stem = args.file_stem?.replace(/[^\w.-]+/g, "_") || nextImageStem(dir);
      const job = queue.add({
        prompt: args.prompt,
        project_url: args.project_url ?? DEFAULT_PROJECT_URL,
        max_credits: args.max_credits,
        model: args.model,
        aspect_ratio: args.aspect_ratio,
        resolution: args.resolution,
        thinking_level: args.thinking_level,
        variants: args.variants,
        reference_images: args.reference_images,
        retries: args.retries,
        download_quality: args.download_quality,
        output_dir: dir,
        file_stem: stem,
      });
      if (!args.wait) return { queued: true, job_id: job.id, output_dir: dir, file_stem: stem };
      const res = await queue.waitFor([job.id], PATIENCE_MS);
      const cur = res.jobs[0] ?? job;
      return {
        finished: res.finished,
        job: jobView(cur),
        note: res.finished ? undefined : `Still running. Call flow_image_status(action="wait", job_ids=["${job.id}"]).`,
      };
    }),
);

server.registerTool(
  "flow_image_status",
  {
    description:
      "Check Flow login/credits/queue status and dynamically discover live options (models, aspect ratios, resolutions, thinking levels) when detailed=true, or wait/cancel/retry jobs.",
    inputSchema: {
      action: z.enum(["status", "wait", "cancel", "retry"]).optional().default("status"),
      detailed: z.boolean().optional().default(false).describe("Read plan, credit balance, and live Flow options (models/resolutions/thinking levels/ratios) when idle."),
      job_ids: z.array(z.string()).optional().describe("Job IDs for wait/cancel/retry (omit on wait to wait for all)."),
      job_id: z.string().optional().describe("Single job ID alias for cancel/retry."),
      timeout_seconds: z.number().min(5).max(300).optional().default(45).describe("Wait timeout in seconds (capped at 50s/call)."),
      project_url: z.string().url().optional().describe(`Target Flow project URL (default: ${DEFAULT_PROJECT_URL}).`),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  (args) =>
    wrap(async () => {
      const ids = args.job_ids?.length ? args.job_ids : args.job_id ? [args.job_id] : undefined;
      if (args.action === "wait") {
        const ms = Math.min(WAIT_CAP_MS, Math.max(5000, args.timeout_seconds * 1000));
        const res = await queue.waitFor(ids, ms);
        return { finished: res.finished, jobs: res.jobs.map(jobView) };
      }
      if (args.action === "cancel" || args.action === "retry") {
        if (!ids?.length) throw new Error(`job_id or job_ids is required for action="${args.action}".`);
        const updated = ids.map((id) => {
          const j = args.action === "cancel" ? queue.cancel(id) : queue.retry(id);
          if (!j) throw new Error(`No job "${id}".`);
          return jobView(j);
        });
        return { jobs: updated };
      }
      const { root } = await resolveOutputDir();
      const url = args.project_url ?? DEFAULT_PROJECT_URL;
      const flow = queue.busy
        ? { url, signedIn: true, inProject: true, busy: true }
        : !args.detailed && !(await isCdpUp())
          ? { url, sleeping: true, note: "Browser asleep; launches silently in background on demand." }
          : await queue.exclusive(() => getFlowState(args.detailed, url));
      return { flow, default_project_url: DEFAULT_PROJECT_URL, output_root: root, jobs: queue.list().map(jobView) };
    }),
);

server.registerTool(
  "flow_image_assets",
  {
    description: "List, free-download (original 2K or upscaled 4K/8K), or trash existing image assets in the Google Flow project.",
    inputSchema: {
      action: z.enum(["list", "download", "trash"]).optional().default("list"),
      name: z.string().min(1).optional().describe("Image title/prefix (for download) or exact title (for trash)."),
      id: z.string().optional().describe("Exact Flow media ID (disambiguates duplicate titles)."),
      quality: z.enum(["original", "upscaled", "4k", "8k"]).optional().default("original").describe("Download quality: original (fast native), upscaled, 4k, or 8k."),
      output_dir: z.string().optional().describe("Output directory (defaults to <workspace>/flow_image_output)."),
      project: z.string().optional().describe("Optional subfolder under flow_image_output."),
      file_stem: z.string().optional().describe("Optional filename stem without extension."),
      limit: z.number().int().min(1).max(500).optional().default(100).describe("Max assets to return when listing."),
      project_url: z.string().url().optional().describe(`Target Flow project URL (default: ${DEFAULT_PROJECT_URL}).`),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  (args) =>
    wrap(async () => {
      const projectUrl = args.project_url ?? DEFAULT_PROJECT_URL;
      if (args.action === "list") {
        return queue.exclusive(() => listImageAssets(projectUrl, args.limit));
      }
      if (!args.name && !args.id) throw new Error(`name or id is required for action="${args.action}".`);
      if (args.action === "trash") {
        return queue.exclusive(() => trashImageAsset({ name: args.name, id: args.id, projectUrl }));
      }
      const { dir } = await resolveOutputDir(args.output_dir, args.project);
      mkdirSync(dir, { recursive: true });
      const stem = join(dir, args.file_stem?.replace(/[^\w.-]+/g, "_") || nextImageStem(dir));
      const files = await queue.exclusive(() =>
        downloadImageAsset({ name: args.name, id: args.id, targetStem: stem, quality: args.quality, projectUrl }),
      );
      return { dir, files };
    }),
);

// Only start stdio MCP transport when executed directly (allows unit tests to import helpers).
const isEntry = (() => {
  try {
    if (!process.argv[1]) return false;
    const entry = realpathSync(process.argv[1]);
    const self = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
  } catch {
    return false;
  }
})();
if (isEntry) {
  const shutdown = async () => {
    await closeManagedBrowser().catch(() => {});
    process.exit(0);
  };
  process.stdin.once("close", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  await server.connect(new StdioServerTransport());
}
