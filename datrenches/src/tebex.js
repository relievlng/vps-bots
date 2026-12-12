// Tebex purchase lookup (Tebex Plugin API, https://docs.tebex.io/plugin/).
// Needs TEBEX_SECRET in .env — creator.tebex.io/game-servers → "Edit" on your server → secret key.
//
// Tebex doesn't store Discord IDs, so purchases are matched like this:
//   1. the Discord user's FiveM history (the bridge remembers which in-game names / FiveM accounts
//      joined with that Discord linked) and their Discord names are compared with the buyer on
//      recent Tebex payments;
//   2. if nothing matches, the user can type their Tebex transaction ID (tbx-…) and it's verified.
import { config } from './config.js';
import { db } from './store.js';

export const tebexEnabled = () => !!config.tebex.secret;

async function api(path) {
  const res = await fetch(`${config.tebex.api}${path}`, {
    headers: { 'X-Tebex-Secret': config.tebex.secret, Accept: 'application/json', 'User-Agent': 'DaTrenchesBot/1.0' },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return null;
  if (res.status === 401 || res.status === 403) throw new Error('Tebex rejected the secret key — check TEBEX_SECRET in .env');
  if (!res.ok) throw new Error(`Tebex answered HTTP ${res.status}`);
  return res.json();
}

// The latest payments (4 pages × 25), cached for 2 minutes so busy ticket times don't hammer Tebex
let recent = { at: 0, list: [] };
async function recentPayments(pages = 4) {
  if (Date.now() - recent.at < 120_000) return recent.list;
  const list = [];
  for (let page = 1; page <= pages; page++) {
    const r = await api(`/payments?paged=1&page=${page}`);
    const data = Array.isArray(r?.data) ? r.data : [];
    list.push(...data);
    if (!r?.next_page_url || !data.length) break;
  }
  recent = { at: Date.now(), list };
  return list;
}

const clean = (p) => ({
  txn: String(p.id ?? p.txn_id ?? ''),
  amount: p.amount ?? p.price ?? null,
  currency: p.currency?.iso_4217 ?? p.currency?.symbol ?? (typeof p.currency === 'string' ? p.currency : ''),
  date: p.date ?? null,
  status: p.status ?? null,
  buyer: p.player?.name ?? null,
  packages: (p.packages ?? []).map((pkg) => ({ id: String(pkg.id), name: String(pkg.name ?? 'Package') })),
});

/** One payment by transaction ID (tbx-…). Returns null if Tebex doesn't know it. */
export async function getPayment(txn) {
  const id = String(txn ?? '').trim();
  if (!/^[\w-]{4,64}$/.test(id)) return null;
  const p = await api(`/payments/${encodeURIComponent(id)}`);
  return p?.id ? clean(p) : null;
}

/** Products a Discord user has bought (newest first, max 24 — one select menu). */
export async function findPurchases(user, member) {
  const records = Object.values(db.fivem?.players ?? {}).filter((r) => r.discord === user.id);
  const names = new Set([user.username, user.globalName, member?.displayName, ...records.flatMap((r) => r.names ?? [])]
    .filter(Boolean).map((n) => String(n).toLowerCase()));
  const ids = new Set(records.flatMap((r) => [r.fivem, r.license, r.license2, r.steam]).filter(Boolean).map(String));
  const mine = (await recentPayments()).filter((p) => names.has(String(p.player?.name ?? '').toLowerCase())
    || ids.has(String(p.player?.uuid ?? '')) || ids.has(String(p.player?.id ?? '')));
  const products = [];
  for (const p of mine.map(clean)) {
    for (const pkg of p.packages) products.push({ ...p, packageId: pkg.id, name: pkg.name });
  }
  return products.sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 24);
}

export const clearTebexCache = () => { recent = { at: 0, list: [] }; };
