import { randomUUID } from "node:crypto";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export type DownloadQuality = "original" | "upscaled" | "4k" | "8k";

export interface ImageJobParams {
  prompt: string;
  project_url?: string;
  max_credits: number;
  model?: string;
  aspect_ratio?: string;
  resolution?: string;
  thinking_level?: string;
  variants?: number;
  reference_images?: string[];
  retries?: number;
  download_quality?: DownloadQuality;
  output_dir: string;
  file_stem: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: ImageJobParams;
  files: string[];
  generatedIds?: string[];
  attempts: number;
  credits?: number;
  progress?: string;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

const isDone = (j: Job) => j.status === "done" || j.status === "failed" || j.status === "cancelled";

/**
 * Serializes all Flow browser automation (generation jobs + exclusive utility calls)
 * and wakes waiters immediately on state transitions.
 */
export class JobQueue {
  private jobs = new Map<string, Job>();
  private lock: Promise<void> = Promise.resolve();
  private waiters = new Set<() => void>();
  private working = false;
  private lastFinished = 0;

  constructor(private runner: (job: Job) => Promise<string[]>) {}

  /** Serializes non-generation browser actions with running jobs so they never collide on one Chrome tab. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn, fn);
    this.lock = run.then(() => undefined, () => undefined);
    return run;
  }

  add(params: ImageJobParams): Job {
    const job: Job = { id: randomUUID().slice(0, 8), status: "queued", params, files: [], attempts: 0, createdAt: new Date().toISOString() };
    this.jobs.set(job.id, job);
    void this.drain();
    return job;
  }

  get busy(): boolean {
    return this.list().some((j) => j.status === "running");
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job?.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
      this.notify();
    }
    return job;
  }

  retry(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      this.notify();
      void this.drain();
    }
    return job;
  }

  async waitFor(ids?: string[], timeoutMs = 45_000): Promise<{ jobs: Job[]; finished: boolean }> {
    const wanted = new Set(ids?.length ? ids : this.list().map((j) => j.id));
    const relevant = () => this.list().filter((j) => wanted.has(j.id));
    const deadline = Date.now() + timeoutMs;

    while (!relevant().every(isDone)) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(wake);
          resolve();
        }, left);
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        this.waiters.add(wake);
      });
    }
    const jobs = relevant();
    return { jobs, finished: jobs.every(isDone) };
  }

  private notify(): void {
    for (const wake of [...this.waiters]) wake();
  }

  private async drain(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const next = this.list().find((j) => j.status === "queued");
        if (!next) break;
        const minMs = Number(process.env.FLOW_IMAGE_PAUSE_MIN_S ?? 0) * 1000;
        const maxMs = Number(process.env.FLOW_IMAGE_PAUSE_MAX_S ?? 0) * 1000;
        if (this.lastFinished && maxMs > 0) {
          const wait = Math.max(0, this.lastFinished + minMs + Math.random() * Math.max(0, maxMs - minMs) - Date.now());
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        }
        if (next.status !== "queued") continue;
        next.status = "running";
        next.attempts += 1;
        this.notify();
        await this.exclusive(async () => {
          try {
            next.files = await this.runner(next);
            next.status = "done";
          } catch (err) {
            next.status = "failed";
            next.error = err instanceof Error ? err.message : String(err);
          } finally {
            next.progress = undefined;
            next.finishedAt = new Date().toISOString();
            this.lastFinished = Date.now();
            this.notify();
          }
        });
      }
    } finally {
      this.working = false;
    }
  }
}
