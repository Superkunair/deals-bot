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

function toEmbed(d) {
  const steamUrl = d.steamAppID ? `https://store.steampowered.com/app/${d.steamAppID}/` : null;
  return {
    title: d.title.slice(0, 256),
    url: `https://www.cheapshark.com/redirect?dealID=${encodeURIComponent(d.dealID)}`,
    color: 0x1b9e3e,
    thumbnail: d.thumb ? { url: d.thumb } : undefined,
    fields: [
      { name: "Price", value: `~~$${d.normalPrice}~~ **$${d.salePrice}** USD`, inline: true },
      { name: "Discount", value: `-${Math.round(parseFloat(d.savings))}%`, inline: true },
      { name: "Steam rating", value: `${d.steamRatingPercent}% · ${Number(d.steamRatingCount).toLocaleString("en-US")} reviews`, inline: true },
      ...(steamUrl ? [{ name: "Steam", value: steamUrl }] : []),
    ],
    footer: { text: "Historical low · data: CheapShark" },
  };
}

async function postChunk(embeds) {
  for (let i = 1; ; i++) {
    const res = await fetch(`${WEBHOOK}?wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "Deals Bot", embeds }),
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
    for (const d of toPost) console.log(`- ${d.title} $${d.salePrice} (-${Math.round(d.savings)}%, ${d.steamRatingPercent}%, ${d.steamRatingCount} reviews)`);
    return;
  }

  // Post in chunks of 10 embeds; mark + save after each successful chunk,
  // so a failure mid-way only re-posts the chunks that didn't go out.
  for (let i = 0; i < toPost.length; i += 10) {
    const chunk = toPost.slice(i, i + 10);
    await postChunk(chunk.map(toEmbed));
    for (const d of chunk) state.posted[keyOf(d)] = now;
    await saveState(state);
    await sleep(1000);
  }

  // First run: everything at its low today counts as seen, posted or not.
  if (!state.seeded) {
    for (const d of fresh) state.posted[keyOf(d)] ??= now;
    state.seeded = true;
  }
  await saveState(state);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
