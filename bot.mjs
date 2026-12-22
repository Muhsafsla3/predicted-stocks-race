// bot.mjs — Bot paper trading saham AS untuk predicted.gg
// Paper trading ONLY, tanpa uang asli. Node.js v24, tanpa dependensi eksternal.
// Strategi TENANG varians rendah: momentum SMA harian, ukuran kecil,
// maks ~2% ekuitas per order, maks total eksposur ~15%, maks 1-2 order/jam.
// Market order saham HANYA saat sesi reguler (14:30-21:00 UTC, Sen-Jum).
//
// Cara jalan:  node bot.mjs
// Config:      config.json (lihat config.example.json). Tanpa api_key -> DRY-RUN.
// Test:        BOT_CYCLES=2 BOT_TICK_MS=15000 BOT_DECISION_MS=0 node bot.mjs

import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const BASE = "https://predicted.gg";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// ---------------------------------------------------------------- config
const CONFIG_PATH = join(DIR, "config.json");
const LOG_PATH = join(DIR, "bot.log");

let config = { api_key: "", tag_prefix: "mf1.XXXXXXXX", state_file: "state.json" };
try {
  const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  config = { ...config, ...raw };
} catch {
  log("WARN config.json tidak ditemukan / tidak valid — jalan DRY-RUN");
}
const STATE_PATH = join(DIR, config.state_file || "state.json");
const DRY_RUN = !config.api_key;
const TAG = String(config.tag_prefix || "mf1.XXXXXXXX").replace(/\.$/, "");
if (!/^mf1\.[A-Za-z0-9]{8}$/.test(TAG)) {
  log(`WARN tag_prefix "${TAG}" tidak cocok pola mf1.<8 karakter> — order tetap pakai pola ini`);
}

// ---------------------------------------------------------------- state
let state = { counter: 0, lastDecisionAt: null, lastDecision: null, ordersSent: 0, fillsSeen: 0, startedAt: new Date().toISOString() };
try {
  state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
} catch { /* mulai baru */ }
function saveState() {
  try { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); } catch (e) { log("ERROR simpan state: " + e.message); }
}

// ---------------------------------------------------------------- util
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { appendFileSync(LOG_PATH, line + "\n"); } catch { /* log ke file gagal, lanjut */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRetry(url, opts = {}, tries = 4) {
  let delay = 2000;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, opts);
      if (res.status === 429) {
        const ra = parseInt(res.headers.get("retry-after") || "30", 10);
        log(`WARN 429 dari ${url} — tunggu ${ra} dtk (Retry-After)`);
        await sleep(Math.max(ra, 5) * 1000);
        continue;
      }
      return res;
    } catch (e) {
      log(`WARN fetch gagal (${url}): ${e.message} — coba lagi ${i + 1}/${tries}`);
      await sleep(delay);
      delay *= 2;
    }
  }
  throw new Error(`fetch gagal setelah ${tries} percobaan: ${url}`);
}

// ---------------------------------------------------------------- feed harga (Yahoo Finance, gratis, tanpa key)
const SYMBOLS = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "AMZN", "META"];

async function fetchYahoo(symbol, range, interval) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=${range}&interval=${interval}`;
  const res = await fetchRetry(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo ${symbol}: hasil kosong (${j?.chart?.error?.description || "?"})`);
  const closes = (r.indicators?.quote?.[0]?.close || []).filter((c) => c != null);
  const last = r.meta?.regularMarketPrice ?? closes[closes.length - 1];
  return { symbol, last, closes, meta: r.meta };
}

function sma(arr, n) {
  if (arr.length < n) return null;
  return arr.slice(-n).reduce((a, b) => a + b, 0) / n;
}

// Sinyal per simbol dari harga harian: SMA20 vs SMA50.
//   up   : last > SMA20 dan SMA20 > SMA50  -> boleh beli kecil
//   down : last < SMA20                     -> kurangi/jual posisi
//   flat : selain itu                       -> tahan
function signal(daily) {
  const { last, closes } = daily;
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  if (last == null || s20 == null || s50 == null) return { side: "flat", reason: "data harian <50 bar, sinyal belum valid", last, s20, s50 };
  if (last > s20 && s20 > s50) return { side: "up", reason: `last ${last.toFixed(2)} > SMA20 ${s20.toFixed(2)} > SMA50 ${s50.toFixed(2)}`, last, s20, s50 };
  if (last < s20) return { side: "down", reason: `last ${last.toFixed(2)} < SMA20 ${s20.toFixed(2)} (tren berbalik)`, last, s20, s50 };
  return { side: "flat", reason: `last ${last.toFixed(2)} di antara SMA20 ${s20.toFixed(2)} / SMA50 ${s50.toFixed(2)}`, last, s20, s50 };
}

// ---------------------------------------------------------------- predicted.gg API
function authHeaders() {
  return { Authorization: `Bearer ${config.api_key}`, "Content-Type": "application/json" };
}
async function apiGet(path) {
  const res = await fetchRetry(`${BASE}${path}`, { headers: authHeaders() });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`GET ${path} HTTP ${res.status}: ${t.slice(0, 300)}`);
  }
  return res.json();
}

// Jam bursa dari /v1/clock (live) — fallback jam sistem UTC bila dry-run / clock gagal.
async function marketOpen() {
  const now = new Date();
  const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const weekday = now.getUTCDay(); // 0=Min, 6=Sab
  const sysOpen = weekday >= 1 && weekday <= 5 && utcMin >= 14 * 60 + 30 && utcMin < 21 * 60;
  if (process.env.BOT_TEST_FORCE_MARKET_OPEN === "1") {
    return { open: true, source: "BOT_TEST_FORCE_MARKET_OPEN=1 (UJI SAJA)", session: "regular" };
  }
  if (DRY_RUN) return { open: sysOpen, source: "jam-sistem-UTC (dry-run)", session: sysOpen ? "regular" : "closed" };
  try {
    const clock = await apiGet("/v1/clock");
    const cls = (clock.classes || []).find((c) => c.asset_class === "stock");
    const open = !!cls && cls.session === "regular" && cls.takes_market_orders === true;
    return { open, source: "/v1/clock", session: cls?.session || "?", nextOpen: cls?.next_open, nextClose: cls?.next_close };
  } catch (e) {
    log(`WARN /v1/clock gagal (${e.message}) — fallback jam sistem UTC: ${sysOpen ? "BUKA" : "TUTUP"}`);
    return { open: sysOpen, source: "jam-sistem-UTC (fallback)", session: sysOpen ? "regular" : "closed" };
  }
}

async function placeOrder({ symbol, side, qty }) {
  state.counter += 1;
  const clientOrderId = `${TAG}.${state.counter}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "stock", // TER VERIFIKASI dari OpenAPI: enum crypto|stock|option
    side,
    qty: String(qty), // decimal STRING, bukan number
    type: "market",
    time_in_force: "gtc",
  };
  saveState(); // simpan counter SEBELUM kirim — idempotent, resume aman
  if (DRY_RUN) {
    log(`[DRY-RUN] akan kirim order ${JSON.stringify(body)} (tidak dikirim, tanpa api_key)`);
    state.ordersSent += 1;
    saveState();
    return { dryRun: true, client_order_id: clientOrderId };
  }
  const res = await fetchRetry(`${BASE}/v1/orders`, { method: "POST", headers: authHeaders(), body: JSON.stringify(body) });
  const text = await res.text();
  log(`ORDER ${clientOrderId} ${side} ${qty} ${symbol} -> HTTP ${res.status} ${text.slice(0, 500)}`);
  if (res.status === 503) {
    // signing_unavailable: order TIDAK diterima — kirim ulang id sama aman (idempotent)
    log(`WARN 503 signing_unavailable untuk ${clientOrderId} — akan dicoba lagi siklus berikut dengan id yang sama`);
    state.counter -= 1; // batalkan counter supaya id dipakai ulang
    saveState();
    return null;
  }
  if (!res.ok) throw new Error(`POST /v1/orders HTTP ${res.status}: ${text.slice(0, 300)}`);
  state.ordersSent += 1;
  saveState();
  return JSON.parse(text);
}

// ---------------------------------------------------------------- keputusan trading
const EQUITY_ASSUMED = 100000; // $100.000 portfolio simulasi; diganti equity live saat ada api_key
const MAX_NOTIONAL_PER_ORDER = 0.02; // maks ~2% ekuitas per order
const MAX_TOTAL_EXPOSURE = 0.15; // maks total terekspos ~15% ekuitas
const MAX_ORDERS_PER_HOUR = 2;

async function decide() {
  const now = new Date();
  const clock = await marketOpen();
  log(`KEPUTUSAN ${now.toISOString()} | bursa: ${clock.open ? "BUKA" : "TUTUP"} (${clock.session}, sumber: ${clock.source})`);
  if (!clock.open) {
    state.lastDecision = { at: now.toISOString(), action: "wait", reason: `bursa tutup (${clock.session}) — market order TIDAK dikirim, tidur sampai buka` };
    saveState();
    log("  -> TUNGGU: di luar jam bursa reguler, tidak ada order.");
    return;
  }

  // Equity + posisi live (dry-run: asumsi $100.000, posisi kosong)
  let equity = EQUITY_ASSUMED;
  let positions = {};
  if (!DRY_RUN) {
    try {
      const acct = await apiGet("/v1/account");
      equity = parseFloat(acct.equity || EQUITY_ASSUMED);
      const pos = await apiGet("/v1/positions");
      for (const p of pos.items || []) positions[p.symbol] = parseFloat(p.qty || "0");
      log(`  akun: equity $${equity.toFixed(2)} cash $${acct.cash} posisi: ${JSON.stringify(positions)}`);
    } catch (e) {
      log(`ERROR baca akun/posisi: ${e.message} — lewati siklus ini`);
      return;
    }
  } else {
    log(`  [DRY-RUN] equity diasumsikan $${equity}, posisi diasumsikan kosong`);
  }

  // Feed harian semua simbol (Yahoo), hitung sinyal
  const signals = [];
  for (const sym of SYMBOLS) {
    try {
      const daily = await fetchYahoo(sym, "3mo", "1d");
      const sig = signal(daily);
      signals.push({ sym, ...sig });
      log(`  sinyal ${sym}: ${sig.side.toUpperCase()} — ${sig.reason}`);
    } catch (e) {
      log(`  WARN feed ${sym} gagal: ${e.message}`);
    }
  }
  if (!signals.length) { log("  -> tidak ada sinyal (feed gagal semua), lewati siklus"); return; }

  // Eksposur saat ini (pakai harga terakhir)
  const priceOf = Object.fromEntries(signals.map((s) => [s.sym, s.last]));
  let exposure = 0;
  for (const [sym, qty] of Object.entries(positions)) exposure += Math.abs(qty) * (priceOf[sym] || 0);
  log(`  eksposur saat ini: $${exposure.toFixed(2)} (${(100 * exposure / equity).toFixed(1)}% ekuitas, maks 15%)`);

  // 1) JUAL dulu: posisi yang trennya berbalik (down) — jual penuh, jangan melebihi posisi
  const toSell = signals.filter((s) => s.side === "down" && (positions[s.sym] || 0) > 0);
  // 2) BELI: tren naik, belum punya posisi, eksposur masih longgar — ambil SATU simbol terkuat per siklus
  const toBuy = signals.filter((s) => s.side === "up" && !(positions[s.sym] > 0));

  let ordersThisHour = 0; // dihitung sederhana per siklus (maks 1 order/siklus, 2/jam via jeda keputusan)
  const actions = [];

  for (const s of toSell) {
    if (ordersThisHour >= MAX_ORDERS_PER_HOUR) break;
    const qty = Math.floor(positions[s.sym]);
    if (qty <= 0) continue;
    actions.push({ symbol: s.sym, side: "sell", qty, reason: s.reason });
    ordersThisHour++;
  }
  if (toBuy.length && ordersThisHour < MAX_ORDERS_PER_HOUR) {
    // pilih simbol up dengan jarak last/SMA20 terbesar (momentum terkuat), tapi tetap ukuran kecil
    const pick = [...toBuy].sort((a, b) => b.last / b.s20 - a.last / a.s20)[0];
    const notional = Math.min(MAX_NOTIONAL_PER_ORDER * equity, MAX_TOTAL_EXPOSURE * equity - exposure);
    if (notional > 0) {
      const qty = Math.floor(notional / pick.last);
      if (qty >= 1) {
        actions.push({ symbol: pick.sym, side: "buy", qty, reason: pick.reason });
        ordersThisHour++;
      } else {
        log(`  SKIP beli ${pick.sym}: harga $${pick.last.toFixed(2)} > notional $${notional.toFixed(0)} (1 lot saja sudah >2% ekuitas)`);
      }
    } else {
      log("  SKIP beli: eksposur sudah di batas 15%");
    }
  }

  if (!actions.length) {
    state.lastDecision = { at: now.toISOString(), action: "hold", reason: "tidak ada sinyal beli/jual yang lolos filter ukuran/eksposur" };
    state.lastDecisionAt = now.toISOString(); // tahan 1 jam sebelum keputusan berikut
    saveState();
    log("  -> HOLD: tidak ada order siklus ini.");
    return;
  }
  for (const a of actions) {
    log(`  -> ${a.side.toUpperCase()} ${a.qty} ${a.symbol} — ${a.reason}`);
    try { await placeOrder(a); } catch (e) { log(`ERROR kirim order ${a.symbol}: ${e.message}`); }
  }
  state.lastDecision = { at: now.toISOString(), action: actions.map((a) => `${a.side} ${a.qty} ${a.symbol}`).join(", "), reason: "sinyal SMA harian" };
  state.lastDecisionAt = now.toISOString();
  saveState();
}

// ---------------------------------------------------------------- loop utama
const TICK_MS = parseInt(process.env.BOT_TICK_MS || "300000", 10); // cek tiap 5 menit
const DECISION_MS = parseInt(process.env.BOT_DECISION_MS || "3600000", 10); // keputusan maks 1x/jam
const MAX_CYCLES = parseInt(process.env.BOT_CYCLES || "0", 10); // 0 = selamanya; >0 untuk uji

async function main() {
  log(`START bot predicted.gg stocks | mode: ${DRY_RUN ? "DRY-RUN (tanpa api_key)" : "LIVE"} | tag: ${TAG}.<n> | simbol: ${SYMBOLS.join(",")} | tick ${TICK_MS / 1000} dtk | keputusan tiap ${DECISION_MS / 1000} dtk`);
  log(`Jadwal race sesi 2: Senin 22 Des 2026 22:30 WITA - Selasa 23 Des 05:00 WITA (= 14:30-21:00 UTC). Deadline race 23 Des 11:44 WITA.`);
  let cycle = 0;
  for (;;) {
    cycle++;
    try {
      const last = state.lastDecisionAt ? new Date(state.lastDecisionAt).getTime() : 0;
      if (Date.now() - last >= DECISION_MS) {
        await decide();
      } else {
        const clock = await marketOpen();
        const waitMin = Math.ceil((DECISION_MS - (Date.now() - last)) / 60000);
        log(`SIKLUS ${cycle}: bursa ${clock.open ? "BUKA" : "TUTUP"} (${clock.session}) — keputusan berikutnya ~${waitMin} mnt lagi, tidak ada order.`);
      }
    } catch (e) {
      log(`ERROR siklus ${cycle}: ${e.message}`);
    }
    if (MAX_CYCLES && cycle >= MAX_CYCLES) { log(`STOP setelah ${MAX_CYCLES} siklus (mode uji BOT_CYCLES)`); break; }
    await sleep(TICK_MS);
  }
  process.exit(0);
}

main();
