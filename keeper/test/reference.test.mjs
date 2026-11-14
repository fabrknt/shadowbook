// The reference price for the DirectionalFee hook: the basis window, units, when to post, and the
// keeper loop with fake venues (no chain, no network).
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { Basis, sqrtFromPrice, shouldPostRef, REF_DEFAULTS } from "../src/reference.mjs";
import { priceFromSqrt } from "../src/units.mjs";
import { RefKeeper } from "../src/refkeeper.mjs";
import { StaticFeed } from "../src/hl.mjs";

test("basis: median over the window, only once it is thick enough", () => {
  const b = new Basis({ windowSec: 100, minSamples: 3, minSpanSec: 10 });
  b.add(0, 99, 100);
  b.add(5, 98, 100);
  assert.equal(b.median(), null, "two samples");
  b.add(9, 97, 100);
  assert.equal(b.median(), null, "span 9 s < 10 s");
  b.add(10, 101, 100);
  assert.ok(Math.abs(b.median() - 0.985) < 1e-12, "even count: mean of the middle two");
  b.add(120, 90, 100); // everything older than t=20 drops out
  assert.deepEqual(b.samples.map((s) => s[0]), [120]);
  assert.equal(b.median(), null);
});

test("basis: ignores bad prices and samples out of order", () => {
  const b = new Basis({ windowSec: 100, minSamples: 1, minSpanSec: 0 });
  b.add(10, 99, 100);
  b.add(5, 50, 100);
  b.add(11, 0, 100);
  b.add(12, 99, NaN);
  assert.equal(b.samples.length, 1);
  assert.equal(b.median(), 0.99);
});

test("sqrtFromPrice inverts priceFromSqrt, either token order", () => {
  for (const u of [
    { hypeIsToken0: true, decHype: 18, decUsd: 6 }, // native HYPE / USDC
    { hypeIsToken0: false, decHype: 18, decUsd: 6 }, // USDC / WHYPE
  ]) {
    for (const usd of [0.5, 31.2, 72.15, 5_000]) {
      const back = priceFromSqrt(sqrtFromPrice(usd, u), u);
      assert.ok(Math.abs(back / usd - 1) < 1e-9, `${usd} -> ${back}`);
    }
  }
  assert.throws(() => sqrtFromPrice(0, { hypeIsToken0: true, decHype: 18, decUsd: 6 }));
  // higher USD price, higher sqrt price only when HYPE is token0
  const a = { hypeIsToken0: true, decHype: 18, decUsd: 6 }, b = { ...a, hypeIsToken0: false };
  assert.ok(sqrtFromPrice(80, a) > sqrtFromPrice(70, a));
  assert.ok(sqrtFromPrice(80, b) < sqrtFromPrice(70, b));
});

test("shouldPostRef: none live, a move, or about to age out", () => {
  const cfg = { ...REF_DEFAULTS, minMoveBps: 2, refreshMarginSec: 5 };
  assert.equal(shouldPostRef(null, 70, 1_000, 60, cfg), true);
  const live = { usd: 70, updatedAt: 1_000 };
  assert.equal(shouldPostRef(live, 70.01, 1_010, 60, cfg), false, "1.4 bp");
  assert.equal(shouldPostRef(live, 70.014, 1_010, 60, cfg), true, "2 bp");
  assert.equal(shouldPostRef(live, 70, 1_054, 60, cfg), false);
  assert.equal(shouldPostRef(live, 70, 1_055, 60, cfg), true, "5 s before it ages out");
});

// ------------------------------------------------------------ the loop

const U = { hypeIsToken0: true, decHype: 18, decUsd: 6 };

function fakeHook({ seq = 0, maxAge = 60 } = {}) {
  const h = {
    address: "0xfee", units: U, posts: [], blockTime: 1_000, seq, failPost: 0,
    verify: async () => {},
    state: async () => {
      const last = h.posts.at(-1);
      return {
        ref: last ? { usd: priceFromSqrt(last.sqrt, U), updatedAt: last.asOf, seq: last.seq } : null,
        seq: last?.seq ?? h.seq, maxAge, blockTime: h.blockTime,
      };
    },
    postRef: async (sqrt, asOf, s) => {
      if (h.failPost > 0) { h.failPost--; throw new Error("rpc timeout"); }
      h.posts.push({ sqrt, asOf, seq: s });
      return "0xtx";
    },
  };
  return h;
}
const fakeEly = (o = {}) => ({ price: 70, depth: 500, ...o, readPools: async function () { return [{ name: "m", price: this.price, depth: this.depth }]; } });
const cfg = { minSamples: 3, minSpanSec: 2, windowSec: 1_800 };
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ref-")), "ref-state.json");
const make = (o = {}) => {
  const logs = [];
  const k = new RefKeeper({
    elysium: o.ely ?? fakeEly(), hook: o.hook ?? fakeHook(), feed: o.feed ?? new StaticFeed(71), mode: o.mode ?? "live",
    cfg: { ...cfg, ...o.cfg }, log: (l) => logs.push(JSON.parse(l)), statePath: o.statePath ?? tmpState(),
  });
  return { k, logs };
};
async function ticks(k, hook, n) {
  const outs = [];
  for (let i = 0; i < n; i++) {
    outs.push(await k.tick());
    hook.blockTime += 1;
  }
  return outs;
}

test("posts nothing while the basis warms up, then E = HL mid x median offset", async () => {
  const hook = fakeHook();
  const { k } = make({ hook });
  const outs = await ticks(k, hook, 3);
  assert.match(outs[0].skip, /warming up/);
  assert.match(outs[1].skip, /warming up/);
  assert.equal(hook.posts.length, 1);
  const p = hook.posts[0];
  assert.equal(p.seq, 1);
  assert.ok(p.asOf === 1_002 || p.asOf === 1_001, "asOf: the block read first, less the book's age in whole seconds");
  assert.ok(Math.abs(priceFromSqrt(p.sqrt, U) - 70) < 1e-6, "Elysium at 70 vs HL 71: E = 71 x 70/71");
});

test("follows HyperCore's move at Elysium's offset, reposting only on a move or near expiry", async () => {
  const hook = fakeHook();
  const feed = new StaticFeed(71);
  const { k } = make({ hook, feed });
  await ticks(k, hook, 3);
  assert.equal(hook.posts.length, 1);
  await ticks(k, hook, 5);
  assert.equal(hook.posts.length, 1, "no move: no repost");
  feed.set(71.71); // HyperCore +1%: E follows, Elysium's offset (the median) barely moves yet
  await ticks(k, hook, 1);
  assert.equal(hook.posts.length, 2);
  assert.ok(Math.abs(priceFromSqrt(hook.posts[1].sqrt, U) / 70.7 - 1) < 1e-3);
  assert.equal(hook.posts[1].seq, 2);
  feed.set(71.71);
  hook.blockTime = hook.posts[1].asOf + 55; // 5 s before maxAge
  await ticks(k, hook, 1);
  assert.equal(hook.posts.length, 3, "refreshed before it ages out");
});

test("a stale HyperCore book or thin Elysium posts nothing", async () => {
  const hook = fakeHook();
  const feed = new StaticFeed(71);
  const ely = fakeEly();
  const { k } = make({ hook, feed, ely });
  feed.at = Date.now() - 60_000;
  assert.match((await k.tick()).skip, /feed stale/);
  feed.touch();
  ely.depth = 50;
  assert.match((await k.tick()).skip, /depth too low/);
  assert.equal(hook.posts.length, 0);
  assert.equal(k.basis.samples.length, 0, "no sample from a bad tick");
});

test("seq outranks the hook's and anything sent before a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ref-"));
  const statePath = path.join(dir, "ref-state.json");
  fs.writeFileSync(statePath, JSON.stringify({ lastSeq: 7 }));
  const hook = fakeHook({ seq: 3 });
  const { k } = make({ hook, statePath });
  k.lock();
  assert.throws(() => make({ hook, statePath }).k.lock(), /exists/);
  await ticks(k, hook, 3);
  assert.equal(hook.posts[0].seq, 8);
  assert.equal(JSON.parse(fs.readFileSync(statePath)).lastSeq, 8);
  k.unlock();
  fs.rmSync(dir, { recursive: true });
});

test("a failed post is logged and the next tick tries again with a new seq", async () => {
  const hook = fakeHook();
  hook.failPost = 1;
  const { k, logs } = make({ hook });
  await ticks(k, hook, 2);
  await assert.rejects(k.tick(), /rpc timeout/); // run() logs this as tick-error
  hook.blockTime += 1;
  await k.tick();
  assert.equal(hook.posts.length, 1);
  assert.equal(hook.posts[0].seq, 2, "seq 1 may still land; the retry outranks it");
  assert.ok(logs.some((l) => l.event === "ref"));
});

test("dry mode computes and logs but never posts", async () => {
  const hook = fakeHook();
  const { k, logs } = make({ hook, mode: "dry" });
  const outs = await ticks(k, hook, 5);
  assert.equal(outs[2].posted, "dry");
  assert.equal(outs[3].posted, null, "judged against the last dry post: no move, no repost");
  assert.equal(hook.posts.length, 0);
  assert.ok(logs.some((l) => l.event === "ref" && l.posted === "dry"));
});

test("live mode needs a state file", () => {
  assert.throws(() => new RefKeeper({ elysium: fakeEly(), hook: fakeHook(), feed: new StaticFeed(71), mode: "live" }), /statePath/);
});

test("a crossed or one-sided HyperCore book posts nothing", async () => {
  const hook = fakeHook();
  const feed = new StaticFeed(71);
  const { k } = make({ hook, feed });
  feed.book = { bid: 72, ask: 70, mid: 71 };
  assert.match((await k.tick()).skip, /stale or malformed/);
  feed.book = { bid: NaN, ask: 71, mid: 71 };
  assert.match((await k.tick()).skip, /stale or malformed/);
  assert.equal(k.basis.samples.length, 0);
});

test("asOf is aged by the HyperCore book; older than the live reference waits", async () => {
  const hook = fakeHook();
  const feed = new StaticFeed(71);
  const { k } = make({ hook, feed, cfg: { minMoveBps: 0 } });
  await ticks(k, hook, 3);
  const first = hook.posts[0];
  feed.at = Date.now() - 5_000; // book 5 s old: asOf = block time - 5, before the live reference
  const out = await k.tick();
  assert.match(out.skip, /older than the live reference/);
  assert.equal(hook.posts.length, 1);
  hook.blockTime = first.asOf + 10;
  await k.tick();
  assert.equal(hook.posts.length, 2);
  assert.equal(hook.posts[1].asOf, first.asOf + 5, "block time less the 5 s book age");
});

test("a send that lands after it timed out is outranked by the next", async () => {
  const hook = fakeHook();
  const { k } = make({ hook });
  await ticks(k, hook, 2);
  const post = hook.postRef;
  hook.postRef = async (...a) => { await post(...a); throw new Error("receipt timeout"); }; // it landed anyway
  await assert.rejects(k.tick(), /receipt timeout/);
  hook.postRef = post;
  hook.blockTime += 100; // the landed one is about to age out
  await k.tick();
  assert.deepEqual(hook.posts.map((p) => p.seq), [1, 2]);
});

test("an abort does not wait for a hung tick", async () => {
  const hook = fakeHook();
  hook.state = () => new Promise(() => {}); // RPC never answers
  const { k, logs } = make({ hook });
  await k.start();
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 50);
  await k.run({ intervalMs: 10, signal: ctl.signal });
  assert.ok(logs.some((l) => l.event === "stop"));
  assert.equal(fs.existsSync(k.statePath + ".lock"), false, "lock released");
});

test("a hung tick that resumes after stop does not post", async () => {
  const hook = fakeHook();
  const { k } = make({ hook });
  await ticks(k, hook, 2);
  let release;
  const gate = new Promise((r) => (release = r));
  const state = hook.state;
  hook.state = async () => { await gate; return state(); };
  const pending = k.tick();
  await k.stop();
  release();
  const out = await pending;
  assert.equal(out.skip, "stopping");
  assert.equal(hook.posts.length, 0);
});
