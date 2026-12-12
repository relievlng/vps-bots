export function bytes(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : digits)} ${units[i]}`;
}

export function duration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function uptime(since: number | null | undefined): string {
  return since ? duration(Date.now() - since) : "—";
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
export function ago(t: number | null | undefined): string {
  if (!t) return "—";
  const diff = t - Date.now();
  const abs = Math.abs(diff);
  const table: [number, Intl.RelativeTimeFormatUnit][] = [
    [60_000, "second"], [3_600_000, "minute"], [86_400_000, "hour"], [2_592_000_000, "day"], [31_536_000_000, "month"], [Infinity, "year"],
  ];
  const div: Record<string, number> = { second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, month: 2_592_000_000, year: 31_536_000_000 };
  for (const [limit, unit] of table) {
    if (abs < limit) return rtf.format(Math.round(diff / div[unit]), unit);
  }
  return "";
}

export function dateTime(t: number | null | undefined): string {
  if (!t) return "—";
  return new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function date(t: number | null | undefined): string {
  if (!t) return "—";
  return new Date(t).toLocaleDateString(undefined, { dateStyle: "medium" });
}

export function money(cents: number | null | undefined, currency = "USD"): string {
  if (cents == null) return "—";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

export function pct(n: number | null | undefined): string {
  return n == null ? "—" : `${n.toFixed(n < 10 ? 1 : 0)}%`;
}

export function plural(n: number, word: string, many = `${word}s`) {
  return `${n} ${n === 1 ? word : many}`;
}

export function shortSha(s: string | null | undefined) {
  return s ? s.slice(0, 7) : "—";
}
