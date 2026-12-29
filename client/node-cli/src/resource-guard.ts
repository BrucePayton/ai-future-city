import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { ResourceLimitPolicy } from "@aifc/protocol";

export function executable(name: string, fallback?: string) {
  const paths = (process.env.PATH ?? "")
    .split(delimiter)
    .filter(isAbsolute)
    .map((dir) => join(dir, process.platform === "win32" ? name + ".exe" : name));
  if (fallback) paths.unshift(fallback);
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      continue;
    }
  }
}

export class ResourceExceeded extends Error {
  constructor(readonly reason: "memory_limit_exceeded" | "budget_exceeded") {
    super(reason);
  }
}

export function lowerPriority(command: string, args: string[], nice?: number) {
  if (process.platform !== "win32" && nice && Number.isInteger(nice) && nice > 0 && nice <= 20) {
    const binary = executable("nice", "/usr/bin/nice");
    if (binary) return { command: binary, args: ["-n", String(nice), command, ...args] };
  }
  return { command, args };
}

export function watchMemory(pid: number | undefined, limit: number | undefined, stop: () => void) {
  if (!pid || !limit || limit <= 0 || process.platform === "win32") return () => {};
  let closed = false,
    sampling = false;
  const timer = setInterval(() => {
    if (sampling) return;
    sampling = true;
    // Include descendants of the detached shell, which may retain almost no RSS itself.
    execFile("ps", ["-axo", "pgid=,rss="], { timeout: 1000, maxBuffer: 4194304 }, (error, output) => {
      sampling = false;
      if (closed || error) return;
      let kb = 0;
      for (const line of output.trim().split("\n")) {
        const [group, rss] = line.trim().split(/\s+/).map(Number);
        if (group === pid) kb += rss;
      }
      if (kb > limit * 1024) stop();
    });
  }, 250);
  return () => {
    closed = true;
    clearInterval(timer);
  };
}

export class DailyUsage {
  private day = "";
  private total = 0;
  add(delta: number) {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.total = 0;
    }
    this.total = Math.max(0, this.total + delta);
    return this.total;
  }
}
const localUsage = new DailyUsage();

export class TokenBudgetTracker {
  tokensUsed = 0;
  private chars = 0;
  private explicit = 0;
  private hasMarker = false;
  private pending = new Map<string, number>();
  private tails = new Map<string, string>();
  constructor(
    private limits: ResourceLimitPolicy = {},
    private daily = localUsage,
  ) {}

  check() {
    const { taskTokenBudget: task, dailyTokenBudget: daily } = this.limits;
    if (
      (task && task > 0 && this.tokensUsed > task) ||
      (daily && daily > 0 && this.daily.add(0) > daily)
    )
      throw new ResourceExceeded("budget_exceeded");
  }

  record(stream: string, chunk: string, final = false) {
    const text = (this.tails.get(stream) ?? "") + chunk;
    this.chars += chunk.length;
    this.pending.delete(stream);
    let end = 0;
    for (const match of text.matchAll(
      /\[aifc:tokens=(\d+)\]|"(?:total_tokens|tokensUsed)"\s*:\s*(\d+)(?!\d)/g,
    )) {
      const next = match.index + match[0].length;
      if (!final && match[2] && next === text.length) {
        // Count the lower bound immediately, then reparse if digits span chunks.
        this.pending.set(stream, Number(match[2]));
        break;
      }
      this.explicit += Number(match[1] ?? match[2]);
      this.hasMarker = true;
      end = next;
    }
    this.tails.set(stream, final ? "" : text.slice(end).slice(-128));
    const previous = this.tokensUsed;
    this.tokensUsed = this.hasMarker || this.pending.size ? this.explicit : Math.ceil(this.chars / 4);
    for (const value of this.pending.values()) this.tokensUsed += value;
    this.daily.add(this.tokensUsed - previous);
    this.check();
  }
}
