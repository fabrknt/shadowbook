// Records the full Shadowbook demo with Chromium via puppeteer.
// Expects anvil + demo/server.mjs running (see record.sh). Output: demo/shadowbook-demo.webm
import puppeteer from "puppeteer-core";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const URL = process.env.DEMO_URL ?? "http://127.0.0.1:5173/";
const OUT = path.join(here, "shadowbook-demo.webm");

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = path.join(os.homedir(), ".cache/puppeteer/chrome");
  const dirs = fs.readdirSync(base).filter((d) => d.startsWith("mac_arm-")).sort().reverse();
  for (const d of dirs) {
    const p = path.join(base, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("no Chrome for Testing found; set CHROME");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const W = 1440, H = 900;

const browser = await puppeteer.launch({
  executablePath: findChrome(),
  headless: true,
  defaultViewport: { width: W, height: H },
  args: [`--window-size=${W},${H}`],
});
const page = await browser.newPage();
await page.goto(URL, { waitUntil: "networkidle0" });
await sleep(800);
const rec = await page.screencast({ path: OUT });

const caption = (step, title, body) => page.evaluate((a, b, c) => window.demo.caption(a, b, c), step, title, body);
const overlay = (html) => page.evaluate((h) => window.demo.overlay(h), html);

async function pointAt(sel) {
  const box = await (await page.$(sel)).boundingBox();
  await page.evaluate((x, y) => {
    const c = document.getElementById("cursor");
    c.style.left = x - 11 + "px"; c.style.top = y - 11 + "px";
  }, box.x + box.width / 2, box.y + box.height / 2);
  await sleep(650);
}
async function click(sel, { wait = true } = {}) {
  const before = await page.evaluate(() => window.demo.logCount());
  await pointAt(sel);
  await page.evaluate((s) => {
    const c = document.getElementById("cursor"); c.classList.remove("click"); void c.offsetWidth; c.classList.add("click");
    const b = document.querySelector(s); b.classList.add("flash"); setTimeout(() => b.classList.remove("flash"), 200);
  }, sel);
  await page.click(sel);
  if (wait) await page.waitForFunction((n) => window.demo.logCount() > n, { timeout: 30000 }, before);
  await sleep(1300);
  return page.evaluate(() => window.demo.lastEntry());
}
async function type(sel, value) {
  await pointAt(sel);
  await page.click(sel);
  await page.$eval(sel, (el) => { el.value = ""; });
  await page.type(sel, String(value), { delay: 70 });
  const got = await page.$eval(sel, (el) => el.value);
  if (got !== String(value)) throw new Error(`typed ${value} into ${sel}, got ${got}`);
  await page.evaluate((s) => document.querySelector(s).dispatchEvent(new Event("input")), sel);
  await sleep(300);
}
async function choose(sel, value) {
  await pointAt(sel);
  await page.select(sel, value);
  await sleep(400);
}
async function swap(side, exact, amount) {
  await choose("#side", side);
  await choose("#exact", exact);
  await type("#amt", amount);
  return click("#btnSwap");
}
const results = [];
// ok === true: must succeed; a string: must fail with that error name
const expect = (label, text, ok) => {
  const pass = ok === true ? text.includes("✓") : text.includes("✗") && text.includes(ok);
  results.push(`${pass ? "PASS" : "FAIL"}  ${label}: ${text.replace(/\s+/g, " ").trim()}`);
};

// ------------------------------------------------------------------ intro
await overlay(`
  <h1>Shadowbook</h1>
  <h3>A prop AMM for Elysium, built as a Uniswap v4 hook. Every swap is filled whole from the hook's own inventory at a keeper-pushed bid / ask.</h3>
  <table>
    <tr><th>UTC day</th><th>Elysium HYPE vs HyperCore (median)</th><th>Minutes below −50 bp</th></tr>
    <tr><td>2026-11-09 (launch)</td><td class="num">+7 bp</td><td class="num">29%</td></tr>
    <tr><td>2026-11-10</td><td class="num neg">−42 bp</td><td class="num">43%</td></tr>
    <tr><td>2026-11-11</td><td class="num neg">−152 bp</td><td class="num">100%</td></tr>
  </table>
  <ul>
    <li>Entering Elysium takes ~1 minute; leaving takes ~5.5 days (or 1.7–3.1% via a fast bridge), so HYPE on Elysium trades below HyperCore.</li>
    <li>The keeper quotes Elysium's own price: HyperCore mid adjusted by the measured gap.</li>
    <li>This demo runs the real contract on a local anvil chain and walks through every flow.</li>
  </ul>`);
await sleep(7000);
await overlay("");

// ------------------------------------------------------------------ 1. setup
await caption("1 / 10 · Setup", "Deployed: one hook, one pool, owner-funded inventory",
  "The hook address carries the v4 permission flags 0x2888. The owner initialized the native HYPE / USDC pool and funded 100 HYPE + 10,000 USDC. Band $60–$90, max quote age 60 s in this demo (about 2 s in production), cap $10,000 per 60 s.");
await pointAt("#hookAddr"); await sleep(1500);
await pointAt("#invCard"); await sleep(1800);
await pointAt("#quoteCard"); await sleep(1500);

// ------------------------------------------------------------------ 2. no quote
await caption("2 / 10 · No quote yet", "Before the keeper posts a price, swaps are refused",
  "A swapper tries to sell 1 HYPE through the PoolManager.");
expect("swap without quote", await swap("sell", "in", 1), "NoQuote");

// ------------------------------------------------------------------ 3. quote
await caption("3 / 10 · Quoter posts a price", "The keeper reads HyperCore and quotes Elysium's own price",
  "Mid = HyperCore mid adjusted by the Elysium gap (−42 bp, the 11-10 median here), bid 5 bp below and ask 5 bp above it. Bid and ask appear on the left.");
await click("#btnHl");
await type("#gap", -42);
await type("#bidIn", 5);
await type("#askIn", 5);
expect("post quote", await click("#btnQuote"), true);
await pointAt("#quoteCard"); await sleep(1500);

await caption("3 / 10 · Quoter posts a price", "A bad or compromised quoter is boxed in by the owner's band",
  "Posting a $1 mid (which would sell HYPE for almost nothing) is rejected; so is anyone who is not the quoter.");
await type("#midIn", 1);
expect("quote outside band", await click("#btnQuote"), "OutOfBand");
expect("stranger quote", await click("#btnStranger"), "NotQuoter");
await click("#btnHl");
await type("#gap", -42);
expect("re-post quote", await click("#btnQuote"), true);

// ------------------------------------------------------------------ 4. swaps
await caption("4 / 10 · Swaps in all four directions", "Sell HYPE fills at the bid, buy HYPE fills at the ask",
  "Exact input and exact output both work; rounding always favours the hook. The swapper's input arrives as ERC-6909 claims.");
expect("sell exact in", await swap("sell", "in", 1), true);
expect("buy exact in", await swap("buy", "in", 100), true);
expect("sell exact out", await swap("sell", "out", 50), true);
expect("buy exact out", await swap("buy", "out", 0.5), true);
await pointAt("#invCard"); await sleep(1800);

// ------------------------------------------------------------------ 5. skew and one side
await caption("5 / 10 · Skewed and one-sided quotes", "Each side has its own distance; either side can be closed",
  "While Elysium HYPE trades at a discount the keeper only wants to buy it: bid 2 bp under mid, ask closed. Buying HYPE from the hook is refused; selling to it fills.");
await click("#btnHl");
await type("#gap", -42);
await type("#bidIn", 2);
await pointAt("#askClosed");
await page.click("#askClosed");
await sleep(400);
expect("one-sided quote", await click("#btnQuote"), true);
await pointAt("#quoteCard"); await sleep(1500);
expect("buy against closed ask", await swap("buy", "in", 100), "SideClosed");
expect("sell into bid", await swap("sell", "in", 1), true);
await pointAt("#askClosed");
await page.click("#askClosed");
await type("#bidIn", 5);
expect("two-sided quote again", await click("#btnQuote"), true);

// ------------------------------------------------------------------ 6. pool is the hook's alone
await caption("6 / 10 · The pool belongs to the hook", "No outside liquidity, no second pool",
  "The curve never runs: outside LPs are refused, and nobody can bind the hook to another pool.");
expect("add liquidity", await click("#btnLp"), "NoExternalLiquidity");
expect("second pool", await click("#btnPool2"), "NotOwner");

// ------------------------------------------------------------------ 7. stale
await caption("7 / 10 · Stale quotes stop trading", "If the keeper stops, swaps stop once the quote is older than maxAge",
  "Advance the chain clock 70 s (maxAge is 60 s in this demo): the quote turns stale and the next swap reverts. A fresh quote resumes trading.");
await click("#btnWarp70");
await sleep(800);
expect("swap on stale quote", await swap("sell", "in", 1), "StaleQuote");
await click("#btnHl");
await type("#gap", -42);
expect("fresh quote", await click("#btnQuote"), true);
expect("swap after fresh quote", await swap("sell", "in", 1), true);

// ------------------------------------------------------------------ 8. cap
await caption("8 / 10 · Rolling notional cap", "At most $10,000 of USDC notional per 60 s window",
  "A $4K fill goes through; a further $6K fill would exceed the cap and reverts. After the window rolls, trading resumes.");
expect("large sell within cap", await swap("sell", "in", 60), true);
expect("sell over cap", await swap("sell", "in", 90), "BudgetExceeded");
await pointAt("#capCard"); await sleep(1500);
await click("#btnWarp70");
await click("#btnHl");
await type("#gap", -42);
await click("#btnQuote");
expect("sell after window rolls", await swap("sell", "in", 20), true);

// ------------------------------------------------------------------ 9. owner controls
await caption("9 / 10 · Owner controls", "Narrowing the band halts a live quote at once; pause stops everything",
  "Band $75–$90 puts the live mid (≈$71) outside it, so swaps revert until the band is restored. Pause works the same way.");
await click("#btnHl");
await type("#gap", -42);
await click("#btnQuote");
await type("#bandMin", 75);
expect("narrow band", await click("#btnBand"), true);
expect("swap with mid outside band", await swap("buy", "in", 50), "OutOfBand");
await type("#bandMin", 60);
expect("restore band", await click("#btnBand"), true);
expect("pause", await click("#btnPause"), true);
expect("swap while paused", await swap("buy", "in", 50), "Paused");
expect("unpause", await click("#btnUnpause"), true);
expect("swap after unpause", await swap("buy", "in", 50), true);

// ------------------------------------------------------------------ 10. redeem / withdraw
await caption("10 / 10 · Inventory back to the owner", "Redeem ERC-6909 claims into tokens, then withdraw",
  "Swap inputs were held as claims in the PoolManager. Redeem turns them into real tokens for hedging or bridging; withdraw sends them out.");
await pointAt("#invCard"); await sleep(1200);
expect("redeem", await click("#btnRedeem"), true);
await type("#wdAmt", 500);
expect("withdraw", await click("#btnWithdraw"), true);
await pointAt("#invCard"); await sleep(1800);

// ------------------------------------------------------------------ outro
await overlay(`
  <h1>What the demo showed</h1>
  <ul>
    <li>Fills at the keeper's bid / ask in all four swap directions, through the ordinary v4 PoolManager.</li>
    <li>Skewed and one-sided quotes: buy discounted HYPE without selling it back.</li>
    <li>Guards: no quote, stale quote, owner price band, rolling $10K cap, pause.</li>
    <li>The pool is the hook's alone: no outside liquidity, no second pool, only the quoter can quote.</li>
    <li>Inventory: input held as ERC-6909 claims, redeemed and withdrawn by the owner.</li>
  </ul>
  <h3 style="margin-top:22px">Next: the keeper (HyperCore book → quote, hedge on HyperCore, return inventory through the 5.5-day canonical bridge).</h3>`);
await sleep(6000);

await rec.stop();
await browser.close();
fs.writeFileSync(path.join(here, "record-results.txt"), results.join("\n") + "\n");
console.log(results.join("\n"));
console.log("video:", OUT);
