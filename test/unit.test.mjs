import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { DEFAULT_PROJECT_URL, idleTimeoutMs, inEnglish } from "../dist/chrome.js";
import { CLASSIC_ASPECTS, extensionOf, highestResolution, IMAGE_ASPECTS, matchResolution, newestNanoBanana } from "../dist/flow.js";
import { resolveOutputDir } from "../dist/index.js";
import { JobQueue } from "../dist/queue.js";

test("DEFAULT_PROJECT_URL points to Flow home", () => {
  assert.equal(DEFAULT_PROJECT_URL, "https://flow.google.com/");
});

test("idleTimeoutMs defaults to 10 minutes and honors env overrides", () => {
  const prevMs = process.env.FLOW_IMAGE_IDLE_MS;
  const prevMin = process.env.FLOW_IMAGE_IDLE_MIN;
  delete process.env.FLOW_IMAGE_IDLE_MS;
  delete process.env.FLOW_IMAGE_IDLE_MIN;
  try {
    assert.equal(idleTimeoutMs(), 600_000);
    process.env.FLOW_IMAGE_IDLE_MIN = "5";
    assert.equal(idleTimeoutMs(), 300_000);
    process.env.FLOW_IMAGE_IDLE_MS = "0";
    assert.equal(idleTimeoutMs(), 0);
  } finally {
    if (prevMs === undefined) delete process.env.FLOW_IMAGE_IDLE_MS;
    else process.env.FLOW_IMAGE_IDLE_MS = prevMs;
    if (prevMin === undefined) delete process.env.FLOW_IMAGE_IDLE_MIN;
    else process.env.FLOW_IMAGE_IDLE_MIN = prevMin;
  }
});

test("inEnglish preserves path and forces hl=en", () => {
  const out = inEnglish("https://flow.google.com/project/00000000-0000-0000-0000-000000000000?hl=zh-CN");
  assert.equal(out, "https://flow.google.com/project/00000000-0000-0000-0000-000000000000?hl=en");
});

test("newestNanoBanana picks highest non-Lite version", () => {
  assert.equal(newestNanoBanana(["Nano Banana Pro", "Nano Banana 2 Lite", "Nano Banana 2.1", "Nano Banana 3"]), 3);
  assert.equal(newestNanoBanana(["Nano Banana 2 Lite", "Nano Banana 2.1"]), 1);
  assert.equal(newestNanoBanana(["Imagen 3"]), -1);
});

test("resolution helpers adapt to dynamic live options", () => {
  assert.equal(highestResolution(["1k", "2k", "4k"]), 2);
  assert.equal(matchResolution("2", ["1k", "2k"]), "2k");
  assert.equal(matchResolution("2K", ["1k", "2k"]), "2k");
  assert.equal(matchResolution("highest", ["1k", "2k", "4k"]), "4k");
  assert.equal(matchResolution("8k", ["1k", "2k"]), undefined);
});

test("extensionOf detects image and zip magic bytes", () => {
  assert.equal(extensionOf(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), ".jpeg");
  assert.equal(extensionOf(Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1")), ".png");
  assert.equal(extensionOf(Buffer.from("RIFF0000WEBP", "latin1")), ".webp");
  assert.equal(extensionOf(Buffer.from("GIF89a000000", "latin1")), ".gif");
  assert.equal(extensionOf(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0])), ".zip");
});

test("aspect ratio constants include classic and extended ratios", () => {
  for (const r of CLASSIC_ASPECTS) assert.ok(IMAGE_ASPECTS.includes(r));
  assert.ok(IMAGE_ASPECTS.includes("21:9"));
});

test("resolveOutputDir defaults to <cwd>/flow_image_output", async () => {
  const prev = process.env.FLOW_IMAGE_OUT;
  delete process.env.FLOW_IMAGE_OUT;
  try {
    const def = await resolveOutputDir();
    assert.equal(def.dir, join(process.cwd(), "flow_image_output"));

    const sub = await resolveOutputDir(undefined, "hero-art");
    assert.equal(sub.dir, join(process.cwd(), "flow_image_output", "hero-art"));

    const rel = await resolveOutputDir("custom/dir");
    assert.equal(rel.dir, resolve(process.cwd(), "custom/dir"));
  } finally {
    if (prev !== undefined) process.env.FLOW_IMAGE_OUT = prev;
  }
});

test("JobQueue executes serially, wakes instantly, and preserves generatedIds on retry", async () => {
  let runs = 0;
  const queue = new JobQueue(async (job) => {
    runs++;
    if (!job.generatedIds?.length) {
      job.generatedIds = ["media-123"];
    }
    if (job.params.prompt === "fail-download-once" && job.attempts === 1) {
      throw new Error("transient download error");
    }
    return [`${job.params.output_dir}/${job.params.file_stem}.jpeg`];
  });

  const t0 = Date.now();
  const j1 = queue.add({ prompt: "fail-download-once", max_credits: 10, output_dir: "/tmp/out", file_stem: "img-001" });
  const j2 = queue.add({ prompt: "cancel-me", max_credits: 10, output_dir: "/tmp/out", file_stem: "img-002" });
  queue.cancel(j2.id);

  const res1 = await queue.waitFor([j1.id, j2.id], 2000);
  assert.equal(res1.finished, true);
  assert.equal(j1.status, "failed");
  assert.deepEqual(j1.generatedIds, ["media-123"]);
  assert.equal(j2.status, "cancelled");

  queue.retry(j1.id);
  const res2 = await queue.waitFor([j1.id], 2000);
  assert.equal(res2.finished, true);
  assert.equal(j1.status, "done");
  assert.equal(runs, 2);
  assert.deepEqual(j1.files, ["/tmp/out/img-001.jpeg"]);
  assert.ok(Date.now() - t0 < 500, "Queue should complete and wake in <500ms without artificial delays");
});

test("JobQueue.exclusive serializes concurrent calls", async () => {
  const queue = new JobQueue(async () => []);
  const order = [];
  await Promise.all([
    queue.exclusive(async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 20));
      order.push("end-1");
    }),
    queue.exclusive(async () => {
      order.push("start-2");
      order.push("end-2");
    }),
  ]);
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
});

test("MCP stdio server initializes and exposes 3 consolidated tools", async () => {
  const child = spawn(process.execPath, [resolve("dist/index.js")], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    const lines = [];
    let buf = "";
    let stderr = "";
    let exitInfo = null;
    const waiters = new Set();
    const notify = () => {
      for (const fn of waiters) fn();
    };

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code, signal) => {
      exitInfo = { code, signal };
      notify();
    });
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let nl; (nl = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) lines.push(JSON.parse(line));
      }
      notify();
    });

    const waitFor = (pred, label, timeoutMs = 10_000) =>
      new Promise((resolveWait, rejectWait) => {
        const check = () => {
          const hit = lines.find(pred);
          if (hit) {
            cleanup();
            resolveWait(hit);
            return true;
          }
          if (exitInfo) {
            cleanup();
            rejectWait(new Error(`Server exited early (code=${exitInfo.code}, signal=${exitInfo.signal}) while waiting for ${label}\n${stderr}`));
            return true;
          }
          return false;
        };
        const timer = setTimeout(() => {
          cleanup();
          rejectWait(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}\n${stderr}`));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    });
    const initResp = await waitFor((m) => m.id === 1, "initialize response");
    assert.equal(initResp.result?.serverInfo?.name, "flow-image-mcp");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const toolsResp = await waitFor((m) => m.id === 2, "tools/list response");

    const names = toolsResp?.result?.tools?.map((t) => t.name) ?? [];
    assert.deepEqual(names, ["flow_image_generate", "flow_image_status", "flow_image_assets"]);
  } finally {
    child.kill();
  }
});
