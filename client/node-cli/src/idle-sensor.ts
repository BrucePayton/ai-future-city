import { execFileSync } from "node:child_process";
import { loadavg, freemem, totalmem } from "node:os";
import type { NodeIdleTelemetry } from "@aifc/protocol";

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
      // WSL can query the interactive Windows session via the native host.
      const script = `Add-Type -TypeDefinition @'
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
      const output = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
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
export function sample(
  threshold = 300,
  window?: string,
  preemptCount = 0,
  idle = hidSeconds(),
): NodeIdleTelemetry {
  return {
    hidIdleSec: idle ?? threshold,
    cpuLoad1m: loadavg()[0],
    memoryFreePct: (100 * freemem()) / totalmem(),
    inAllowedWindow: inWindow(window),
    userActive: idle !== undefined && idle < threshold,
    preemptCount,
  };
}
