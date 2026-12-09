// Daily Steam historical-low deals -> Discord webhook.
// Filters: Steam store, >= MIN_SAVINGS % off, >= MIN_RATING % Steam rating,
// >= MIN_REVIEWS Steam reviews, sale price <= CheapShark's cheapest price ever.
// Ranking: most-reviewed first; at most DAILY_CAP games posted per run
// (extras stay unposted and can go out on a later day).
// First run (posted.json not seeded): post the top DAILY_CAP, mark ALL current lows as seen.
// Dedupe: posted.json keyed by "gameID:priceCents", entries expire after TTL_DAYS.
//
// Env:
//   WEBHOOK_URL   Discord webhook (required unless DRY_RUN=1)
//   DRY_RUN=1     print instead of posting, don't touch posted.json
//   CHEAPSHARK_BASE  override API base (tests)
// Run with NODE_USE_ENV_PROXY=1 when behind an HTTPS proxy (Node >= 22.21).

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const BASE = process.env.CHEAPSHARK_BASE ?? "https://www.cheapshark.com/api/1.0";
const WEBHOOK = process.env.WEBHOOK_URL;
const DRY_RUN = process.env.DRY_RUN === "1";
const MIN_SAVINGS = 50;
const MIN_RATING = 80;
const MIN_REVIEWS = 500;
const DAILY_CAP = 20;
const MAX_PAGES = 60;      // 60 deals/page, sorted by savings desc; stops early below MIN_SAVINGS
const TTL_DAYS = 60;
const STATE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "posted.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cents = (s) => Math.round(parseFloat(s) * 100);

async function getJson(url, tries = 3) {
  for (let i = 1; ; i++) {
    const res = await fetch(url, { headers: { "User-Agent": "deals-bot/1.0" } });
    if (res.ok) return { body: await res.json(), headers: res.headers };
    if (i >= tries || (res.status !== 429 && res.status < 500)) {
      throw new Error(`GET ${url} -> ${res.status}`);
    }
    await sleep(2000 * i);
  }
}

async function fetchCandidates() {
  const out = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({
      storeID: "1", steamRating: String(MIN_RATING), onSale: "1",
      sortBy: "Savings", pageSize: "60", pageNumber: String(page),
    });
    const { body, headers } = await getJson(`${BASE}/deals?${q}`);
    if (!Array.isArray(body) || body.length === 0) break;
    const good = body.filter((d) => parseFloat(d.savings) >= MIN_SAVINGS
      && Number(d.steamRatingPercent) >= MIN_RATING
      && Number(d.steamRatingCount) >= MIN_REVIEWS);
    out.push(...good);
    // sorted by savings desc: once the page tail is below threshold, stop
    if (parseFloat(body[body.length - 1].savings) < MIN_SAVINGS) break;
    const totalPages = Number(headers.get("x-total-page-count") ?? Infinity);
    if (page + 1 >= totalPages) break;
    await sleep(500);
  }
  return out;
}

async function fetchLows(gameIds) {
  const lows = new Map();
  for (let i = 0; i < gameIds.length; i += 25) {
    const ids = gameIds.slice(i, i + 25).join(",");
    const { body } = await getJson(`${BASE}/games?ids=${ids}`);
    for (const [id, g] of Object.entries(body ?? {})) {
      const p = g?.cheapestPriceEver?.price;
      if (p != null) lows.set(id, cents(p));
    }
    await sleep(500);
  }
  return lows;
}

// posted.json: { "seeded": bool, "posted": { "gameID:priceCents": unixSeconds } }
async function loadState() {
  try {
    const s = JSON.parse(await readFile(STATE_FILE, "utf8"));
    return { seeded: !!s.seeded, posted: s.posted ?? {} };
  } catch { return { seeded: false, posted: {} }; }
}

const saveState = (state) => writeFile(STATE_FILE, JSON.stringify(state, null, 2) + "\n");

function pruneState(state, now) {
  const cutoff = now - TTL_DAYS * 86400;
  for (const [k, t] of Object.entries(state.posted)) if (t < cutoff) delete state.posted[k];
}

const keyOf = (d) => `${d.gameID}:${cents(d.salePrice)}`;

// One message, two embeds: an aligned monospace table, then numbered clickable links.
// (Discord has no markdown tables; links inside code blocks aren't clickable.)
const fit = (str, n) => (str.length > n ? str.slice(0, n - 1) + "…" : str).padEnd(n);
const clean = (t) => t.replace(/`/g, "'").replace(/[\[\]]/g, "");

function toMessage(deals, now) {
  const date = new Date(now * 1000).toLocaleDateString("en-US",
    { timeZone: "America/Mexico_City", month: "short", day: "numeric" });
  const header = `${"#".padStart(2)}  ${fit("Game", 22)} ${"Price".padStart(7)} ${"Off".padStart(4)} ${"Rate".padStart(4)}`;
  const rows = deals.map((d, i) =>
    `${String(i + 1).padStart(2)}  ${fit(clean(d.title), 22)} ${("$" + d.salePrice).padStart(7)} ${("-" + Math.round(parseFloat(d.savings)) + "%").padStart(4)} ${(d.steamRatingPercent + "%").padStart(4)}`);
  const links = deals.map((d, i) =>
    `\`${String(i + 1).padStart(2)}\` [${clean(d.title).slice(0, 60)}](https://www.cheapshark.com/redirect?dealID=${d.dealID})`);
  return {
    username: "Deals Bot",
    embeds: [
      {
        title: `🎮 Steam historical lows — ${date}`,
        color: 0x1b9e3e,
        description: "```\n" + [header, ...rows].join("\n") + "\n```",
        footer: { text: "USD · ≥50% off · ≥80% rating · ≥500 reviews" },
      },
      {
        color: 0x1b9e3e,
        description: links.join("\n").slice(0, 4096),
        footer: { text: "Data: CheapShark" },
      },
    ],
  };
}

async function postMessage(payload) {
  for (let i = 1; ; i++) {
    const res = await fetch(`${WEBHOOK}?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) return;
    if (res.status === 429 && i < 4) {
      const j = await res.json().catch(() => ({}));
      await sleep(Math.ceil((j.retry_after ?? 2) * 1000));
      continue;
    }
    throw new Error(`Discord POST -> ${res.status} ${await res.text().catch(() => "")}`);
  }
}

async function main() {
  if (!DRY_RUN && !WEBHOOK) throw new Error("WEBHOOK_URL is not set");
  const now = Math.floor(Date.now() / 1000);

  const candidates = await fetchCandidates();
  const lows = await fetchLows([...new Set(candidates.map((d) => d.gameID))]);
  const atLow = candidates.filter((d) => lows.has(d.gameID) && cents(d.salePrice) <= lows.get(d.gameID));

  const state = await loadState();
  pruneState(state, now);
  const seen = new Set();
  const fresh = atLow.filter((d) => {
    const k = keyOf(d);
    if (state.posted[k] || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => Number(b.steamRatingCount) - Number(a.steamRatingCount));
  const toPost = fresh.slice(0, DAILY_CAP);

  console.log(`candidates=${candidates.length} at_low=${atLow.length} new=${fresh.length} posting=${toPost.length} seeded=${state.seeded}`);

  if (DRY_RUN) {
    if (toPost.length) {
      const m = toMessage(toPost, now);
      console.log(m.embeds[0].title + "\n" + m.embeds[0].description + "\n" + m.embeds[1].description);
    }
    return;
  }

  // Single message; mark as posted only after Discord confirms it.
  if (toPost.length) {
    await postMessage(toMessage(toPost, now));
    for (const d of toPost) state.posted[keyOf(d)] = now;
    await saveState(state);
  }

  // First run: everything at its low today counts as seen, posted or not.
  if (!state.seeded) {
    for (const d of fresh) state.posted[keyOf(d)] ??= now;
    state.seeded = true;
  }
  await saveState(state);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
