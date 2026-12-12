// Machine stats for the dashboard: CPU, memory, disk, uptime.
import os from "node:os";
import fs from "node:fs";

let lastCpu = null;

function cpuTotals() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const v of Object.values(c.times)) total += v;
    idle += c.times.idle;
  }
  return { idle, total };
}

function cpuPercent() {
  const now = cpuTotals();
  let pct = null;
  if (lastCpu && now.total > lastCpu.total) {
    pct = (1 - (now.idle - lastCpu.idle) / (now.total - lastCpu.total)) * 100;
  }
  lastCpu = now;
  return pct == null ? null : Math.round(pct * 10) / 10;
}
cpuPercent(); // prime the first reading

export function disks() {
  const out = [];
  for (const letter of ["C", "D", "E"]) {
    const root = `${letter}:\\`;
    try {
      if (!fs.existsSync(root)) continue;
      const s = fs.statfsSync(root);
      const total = s.blocks * s.bsize;
      const free = s.bavail * s.bsize;
      if (total > 0) out.push({ mount: root, total, free, used: total - free });
    } catch { /* not ready */ }
  }
  return out;
}

export function system() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: cpus[0]?.model?.trim() || "CPU",
    cores: cpus.length,
    cpu: cpuPercent(),
    memory: { total: os.totalmem(), free: os.freemem(), used: os.totalmem() - os.freemem() },
    disks: disks(),
    uptime: Math.round(os.uptime()),
    node: process.version,
    time: Date.now(),
  };
}
