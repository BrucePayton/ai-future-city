import { execFile, execFileSync } from "node:child_process";
import { loadavg, freemem, totalmem } from "node:os";
import { promisify } from "node:util";
import type { NodeIdleTelemetry } from "@aifc/protocol";

const execFileAsync = promisify(execFile);

const winIdleScript = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class IdleTime {
  [StructLayout(LayoutKind.Sequential)]
  struct Info { public uint size; public uint tick; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Info info);
  public static uint Milliseconds() {
    Info i = new Info { size = (uint)Marshal.SizeOf(typeof(Info)) };
    if (!GetLastInputInfo(ref i)) throw new InvalidOperationException();
    return unchecked((uint)Environment.TickCount - i.tick);
  }
}
'@
[IdleTime]::Milliseconds()`;

export function inWindow(window?: string, date = new Date()) {
  if (!window) return true;
  if (!/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(window))
    throw Error("Expected HH:MM-HH:MM");
  const [from, to] = window.split("-").map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const now = date.getHours() * 60 + date.getMinutes();
  return from < to ? now >= from && now < to : now >= from || now < to;
}

export function hidSeconds() {
  try {
    if (process.platform === "darwin") {
      const output = execFileSync("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-d", "1"], {
        encoding: "utf8",
        timeout: 1500,
      });
      const value = output.match(/"HIDIdleTime"\s*=\s*(\d+)/);
      if (value) return Number(value[1]) / 1e9;
    } else if (process.platform === "win32" || process.env.WSL_INTEROP) {
      const output = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", winIdleScript],
        { encoding: "utf8", timeout: 1800, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (/^[0-9]+$/.test(output)) return Number(output) / 1000;
    } else if (process.platform === "linux") {
      const ms = Number(
        execFileSync("xprintidle", {
          encoding: "utf8",
          timeout: 1000,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
      if (Number.isFinite(ms)) return ms / 1000;
    }
  } catch {
    /* Headless host */
  }
}

export async function hidSecondsAsync(): Promise<number | undefined> {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync(
        "/usr/sbin/ioreg",
        ["-c", "IOHIDSystem", "-r", "-d", "1"],
        { timeout: 1500, maxBuffer: 262144 },
      );
      const value = stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
      if (value) return Number(value[1]) / 1e9;
    } else if (process.platform === "win32" || process.env.WSL_INTEROP) {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", winIdleScript],
        { timeout: 1800, windowsHide: true, maxBuffer: 65536 },
      );
      const trimmed = stdout.trim();
      if (/^[0-9]+$/.test(trimmed)) return Number(trimmed) / 1000;
    } else if (process.platform === "linux") {
      const { stdout } = await execFileAsync("xprintidle", [], {
        timeout: 1000,
        maxBuffer: 16384,
      });
      const ms = Number(stdout.trim());
      if (Number.isFinite(ms)) return ms / 1000;
    }
  } catch {
    /* Headless host */
  }
}

export type IdleReader = () => number | undefined | Promise<number | undefined>;

export function createIdleSampler(readIdle?: IdleReader, cacheMs = readIdle ? 0 : 1000) {
  let latest: number | undefined;
  let sampledAt = 0;
  let inflight: Promise<number | undefined> | undefined;
  const reader = readIdle ?? hidSecondsAsync;

  async function read(): Promise<number | undefined> {
    const now = Date.now();
    if (sampledAt > 0 && cacheMs > 0 && now - sampledAt < cacheMs) return latest;
    if (inflight) return inflight;
    const p = Promise.resolve()
      .then(() => reader())
      .then(
        (val) => {
          latest = val;
          sampledAt = Date.now();
          return val;
        },
        () => {
          latest = undefined;
          sampledAt = Date.now();
          return undefined;
        },
      )
      .finally(() => {
        if (inflight === p) inflight = undefined;
      });
    inflight = p;
    return p;
  }

  return {
    last: () => latest,
    read,
    async sample(threshold = 300, window?: string, preemptCount = 0): Promise<NodeIdleTelemetry> {
      const idle = await read();
      return sample(threshold, window, preemptCount, idle);
    },
  };
}

export function sample(
  threshold?: number,
  window?: string,
  preemptCount?: number,
  idle?: number,
): NodeIdleTelemetry;
export function sample(
  threshold = 300,
  window?: string,
  preemptCount = 0,
  ...idleArg: [idle?: number]
): NodeIdleTelemetry {
  const idle = idleArg.length > 0 ? idleArg[0] : hidSeconds();
  return {
    hidIdleSec: idle ?? threshold,
    cpuLoad1m: loadavg()[0],
    memoryFreePct: (100 * freemem()) / totalmem(),
    inAllowedWindow: inWindow(window),
    userActive: idle !== undefined && idle < threshold,
    preemptCount,
  };
}

const defaultIdleSampler = createIdleSampler();

export async function sampleAsync(
  threshold = 300,
  window?: string,
  preemptCount = 0,
  readIdle?: IdleReader,
): Promise<NodeIdleTelemetry> {
  const idle = readIdle
    ? await Promise.resolve()
        .then(readIdle)
        .catch(() => undefined)
    : await defaultIdleSampler.read();
  return sample(threshold, window, preemptCount, idle);
}
