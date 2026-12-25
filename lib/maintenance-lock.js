/**
 * 维护操作互斥锁（源自 kingcharleslzy-ai/dsh-purge）。
 * 防止 apply / revert / one-click.sh 并发修改宿主文件；
 * 仅在 PID 已死亡或 PID 复用（进程启动时间晚于锁创建时间）时自动回收遗留锁。
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOST = os.hostname();
const SELF_BORN_MS = Date.now() - process.uptime() * 1000;

function processBirthMs(pid) {
  if (pid === process.pid) return SELF_BORN_MS;
  try {
    if (process.platform === "win32") {
      const cmd = `$p=Get-Process -Id ${pid} -ErrorAction Stop; ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`;
      return Number(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      }).trim());
    }
    const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return Date.parse(text);
  } catch {
    return NaN;
  }
}

function isOwnerDead(owner, { kill = process.kill.bind(process), birth = processBirthMs } = {}) {
  if (!owner || owner.host !== HOST || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    return false;
  }
  try {
    kill(owner.pid, 0);
  } catch (err) {
    return err?.code === "ESRCH";
  }
  const start = birth(owner.pid);
  return Number.isFinite(start) && Number.isFinite(owner.createdAt) && start > owner.createdAt + 2000;
}

export function acquireMaintenanceLock(lockDir, options = {}) {
  const dir = path.resolve(lockDir);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, "maintenance.lock");
  const token = randomBytes(16).toString("hex");
  const payload = JSON.stringify({ schema: 1, host: HOST, pid: process.pid, createdAt: Date.now(), token }) + "\n";

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, payload, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { owner = null; }
    if (!isOwnerDead(owner, options)) {
      const busy = new Error(`已有维护操作持有锁 (${lockPath}, pid=${owner?.pid ?? "unknown"})，已中止并发修改。`);
      busy.code = "MAINTENANCE_BUSY";
      throw busy;
    }
    try { fs.unlinkSync(lockPath); } catch { /* 竞争下由下次 tryCreate 决定 */ }
    tryCreate();
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (cur?.token === token) fs.unlinkSync(lockPath);
    } catch { /* 锁已被清理或转移 */ }
  };
}

export async function withMaintenanceLock(lockDir, fn, options = {}) {
  const release = acquireMaintenanceLock(lockDir, options);
  try {
    return await fn();
  } finally {
    release();
  }
}
