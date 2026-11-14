// The keeper's failure handling, with fake venues (no chain, no network).
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { Keeper } from "../src/keeper.mjs";
import { StaticFeed } from "../src/hl.mjs";
import { CLOSED } from "../src/pricing.mjs";

function fakeElysium({ hookHype = 102, failPost = 0, depth = 500, price = 70, delayMs = 0, failFills = false } = {}) {
  const e = {
    hook: "0xhook", posts: [], failPost,
    verify: async () => {},
    hookState: async () => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const last = e.posts.at(-1);
      return {
        quote: last ? { ...last.q, updatedAt: last.asOf, seq: last.seq } : null, seq: last?.seq ?? 0,
        band: [60, 90], maxAge: 2, paused: false, hookHype, hookUsdc: 10_000, blockTime: 1_000, blockNumber: 1n,
      };
    },
    readPools: async () => [{ name: "m", price, depth }],
    newFills: async () => { if (failFills) throw new Error("getLogs failed"); return []; },
    postQuote: async (q, asOf, seq) => {
      if (e.failPost > 0) {
        e.failPost--;
        throw new Error("rpc timeout");
      }
      e.posts.push({ q, asOf, seq });
      return "0xtx";
    },
  };
  return e;
}
function fakeHedger({ fillRatio = 1, fail = false } = {}) {
  const h = {
    pos: 0, orders: [],
    init: async () => {},
    position: async () => { if (fail) throw new Error("HL down"); return h.pos; },
    order: async ({ size }) => { h.orders.push(size); const f = size * fillRatio; h.pos += f; return { filled: f, px: 71 }; },
  };
  return h;
}
const make = (o = {}) => {
  const logs = [];
  const k = new Keeper({
    ledgerPath: o.ledgerPath,
    elysium: o.elysium ?? fakeElysium(), feed: o.feed ?? new StaticFeed(71), hedger: o.hedger ?? fakeHedger(),
    mode: "paper", cfg: { targetHype: 100, maxHedgeErrors: 3, ...o.cfg }, log: (l) => logs.push(JSON.parse(l)),
  });
  return { k, logs };
};

test("a failed quote post still hedges", async () => {
  const ely = fakeElysium({ failPost: 1 });
  const hedger = fakeHedger();
  const { k, logs } = make({ elysium: ely, hedger });
  await k.start();
  await k.tick();
  assert.ok(logs.some((l) => l.event === "quote-error"));
  assert.deepEqual(hedger.orders, [-2], "hook holds 2 HYPE over target: short 2");
});

test("quotes carry the chain time of the reads behind them", async () => {
  const ely = fakeElysium();
  const { k } = make({ elysium: ely });
  await k.start();
  await k.tick();
  assert.equal(ely.posts[0].asOf, 1_000);
});

test("thin Elysium liquidity: no quote", async () => {
  const { k } = make({ elysium: fakeElysium({ depth: 50 }) });
  await k.start();
  const t = await k.tick();
  assert.match(t.skip, /depth too low/);
});

test("partial hedge fills count as errors and halt after three", async () => {
  const ely = fakeElysium({ hookHype: 150 });
  const hedger = fakeHedger({ fillRatio: 0.5 });
  const { k, logs } = make({ elysium: ely, hedger });
  await k.start();
  for (let i = 0; i < 3; i++) await k.tick();
  assert.equal(logs.filter((l) => l.event === "hedge-error").length, 3);
  assert.match(k.halted, /partial fill/);
  const last = ely.posts.at(-1).q;
  assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED]);
});

test("a failed close after halt is retried every tick until it lands", async () => {
  const ely = fakeElysium();
  const { k, logs } = make({ elysium: ely });
  await k.start();
  await k.tick(); // live quote, bid open
  ely.failPost = 2;
  await k.halt("test"); // first close fails
  assert.equal(k.closed, false);
  await k.tick(); // second failure
  assert.equal(k.closed, false);
  await k.tick(); // lands
  assert.equal(k.closed, true);
  const last = ely.posts.at(-1).q;
  assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED]);
  assert.equal(logs.filter((l) => l.event === "close-failed").length, 2);
});

test("stale perp book: no hedge order is sent on old prices", async () => {
  const feed = new StaticFeed(71);
  const hedger = fakeHedger();
  const { k } = make({ feed, hedger });
  await k.start();
  feed.at = Date.now() - 60_000;
  await k.tick();
  assert.deepEqual(hedger.orders, []);
});

test("each quote carries the next sequence number, past any that may still land", async () => {
  const ely = fakeElysium({ failPost: 1 });
  const { k } = make({ elysium: ely });
  await k.start();
  await k.tick(); // seq 1 sent but fails (timeout): it may still land
  await k.tick(); // so the next one uses seq 2
  assert.equal(ely.posts[0].seq, 2);
});

test("the HyperCore book is read after the RPC calls, so a slow RPC cannot pass old prices as fresh", async () => {
  const feed = new StaticFeed(71);
  const ely = fakeElysium({ delayMs: 80 });
  const { k } = make({ elysium: ely, feed, cfg: { feedMaxAgeMs: 50 } });
  await k.start();
  feed.touch(); // fresh when the tick starts, 80 ms old once the reads return
  const t = await k.tick();
  assert.equal(t.skip, "HyperCore feed stale");
  assert.equal(ely.posts.length, 0);
});

test("a stale feed closes a live quote at once", async () => {
  const feed = new StaticFeed(71);
  const ely = fakeElysium();
  const { k, logs } = make({ elysium: ely, feed });
  await k.start();
  await k.tick(); // live quote, bid open
  feed.at = Date.now() - 60_000;
  await k.tick();
  const last = ely.posts.at(-1).q;
  assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED]);
  assert.ok(logs.some((l) => l.event === "closed"));
});

test("a failed event-log read still hedges", async () => {
  const hedger = fakeHedger();
  const { k, logs } = make({ elysium: fakeElysium({ failFills: true }), hedger });
  await k.start();
  await k.tick();
  assert.ok(logs.some((l) => l.event === "fills-error"));
  assert.deepEqual(hedger.orders, [-2]);
});

test("live mode refuses a hedge edge that does not cover slippage and fees", () => {
  assert.throws(
    () => new Keeper({ elysium: fakeElysium(), feed: new StaticFeed(71), hedger: fakeHedger(), mode: "live", cfg: { hedgeEdgeBps: 10 } }),
    /must cover/,
  );
});

test("paper and live modes refuse to run without a hedger", () => {
  for (const mode of ["paper", "live"])
    assert.throws(() => new Keeper({ elysium: fakeElysium(), feed: new StaticFeed(71), mode }), /needs a hedger/);
  new Keeper({ elysium: fakeElysium(), feed: new StaticFeed(71), mode: "dry" }); // dry may observe without one
});

test("a malformed in-transit ledger halts and closes instead of silently skipping the hedge", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbk-"));
  const ledgerPath = path.join(dir, "ledger.json");
  fs.writeFileSync(ledgerPath, JSON.stringify({ inTransitHype: 5 }));
  const ely = fakeElysium();
  const hedger = fakeHedger();
  const { k } = make({ elysium: ely, hedger, ledgerPath });
  await k.start();
  await k.tick();
  assert.deepEqual(hedger.orders, [-7], "2 over target in the hook + 5 in transit");
  for (const bad of ['{"inTransitHype":"unknown"}', '{"inTransitHype":-1}', '{"inTransitHype":null}', "{}", "not json"]) {
    fs.writeFileSync(ledgerPath, bad);
    k.halted = null; k.closed = false;
    await k.tick();
    assert.ok(k.halted, `halted on ${bad}`);
    const last = ely.posts.at(-1).q;
    assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED]);
  }
  assert.deepEqual(hedger.orders, [-7], "no hedge sent on a bad ledger");
});

test("a fresh but nonsensical HyperCore book counts as no book: no quote, no hedge", async () => {
  for (const book of [{ bid: 0, ask: 0, mid: 0 }, { bid: 72, ask: 71, mid: 71.5 }, { bid: NaN, ask: 72, mid: NaN }]) {
    const feed = new StaticFeed(71);
    feed.book = book;
    const ely = fakeElysium();
    const hedger = fakeHedger();
    const { k } = make({ elysium: ely, feed, hedger });
    await k.start();
    const t = await k.tick();
    assert.equal(t.skip, "HyperCore feed stale", JSON.stringify(book));
    assert.deepEqual(hedger.orders, []);
    assert.equal(ely.posts.length, 0);
  }
});

test("halt after a quote whose send failed (it may still land) closes with a higher seq", async () => {
  const ely = fakeElysium({ failPost: 1 });
  const { k } = make({ elysium: ely, hedger: fakeHedger({ fail: true }), cfg: { maxHedgeErrors: 1 } });
  await k.start();
  await k.tick(); // seq 1 "times out" (unknown outcome), then the hedge fails -> halt
  assert.ok(k.halted);
  assert.equal(k.closed, true);
  assert.equal(ely.posts.length, 1, "a closing quote was sent even though none showed on chain");
  assert.equal(ely.posts[0].seq, 2, "seq 2 voids the in-flight seq 1");
  assert.deepEqual([ely.posts[0].q.bidBps, ely.posts[0].q.askBps], [CLOSED, CLOSED]);
});

test("the reserved seq survives a restart, so a quote sent before it cannot land after a close", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbk-"));
  const statePath = path.join(dir, "state.json");
  const ely = fakeElysium({ failPost: 2 });
  const first = new Keeper({ elysium: ely, feed: new StaticFeed(71), hedger: fakeHedger(), mode: "paper", cfg: { targetHype: 100 }, statePath, log: () => {} });
  await first.start();
  await first.tick(); // seq 1 sent, outcome unknown
  await first.tick(); // seq 2 sent, outcome unknown
  assert.equal(JSON.parse(fs.readFileSync(statePath)).lastSeq, 2);
  first.unlock(); // the first process exits
  // restart: chain still shows no quote
  const second = new Keeper({ elysium: ely, feed: new StaticFeed(71), hedger: fakeHedger({ fail: true }), mode: "paper", cfg: { targetHype: 100, maxHedgeErrors: 1 }, statePath, log: () => {} });
  await second.start();
  await second.tick(); // quotes with seq 3, hedge fails, halt closes with seq 4
  assert.deepEqual(ely.posts.map((p) => p.seq), [3, 4], "never reuses 1 or 2");
});

test("a second keeper on the same state file refuses to start while the first runs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbk-"));
  const statePath = path.join(dir, "state.json");
  const mk = () => new Keeper({ elysium: fakeElysium(), feed: new StaticFeed(71), hedger: fakeHedger(), mode: "paper", cfg: { targetHype: 100 }, statePath, log: () => {} });
  const a = mk(), b = mk(); // both constructed before either posts
  await a.start();
  await assert.rejects(b.start(), /exists \(pid/);
  a.unlock();
  await b.start(); // released: the next one may start
  b.unlock();
  // a leftover lock (process gone) is not taken over: the operator removes it
  fs.writeFileSync(statePath + ".lock", "999999");
  await assert.rejects(mk().start(), /remove it/);
});

test("shutdown closes a live quote before exiting, and an abort does not wait for a hung tick", async () => {
  const ely = fakeElysium();
  const { k, logs } = make({ elysium: ely });
  await k.start();
  await k.tick(); // live quote, bid open
  const ctl = new AbortController();
  k.tick = () => new Promise(() => {}); // the next tick hangs (e.g. an RPC that never answers)
  const done = k.run({ intervalMs: 10, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 20);
  await done;
  const last = ely.posts.at(-1).q;
  assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED]);
  assert.ok(logs.some((l) => l.event === "closed" && l.reason === "shutdown"));
});

test("a failed start releases the lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbk-"));
  const statePath = path.join(dir, "state.json");
  const ely = fakeElysium();
  ely.verify = async () => { throw new Error("wrong quoter"); };
  const k = new Keeper({ elysium: ely, feed: new StaticFeed(71), hedger: fakeHedger(), mode: "paper", statePath, log: () => {} });
  await assert.rejects(k.start(), /wrong quoter/);
  assert.equal(fs.existsSync(statePath + ".lock"), false);
});

test("a stalled tick that resumes during shutdown cannot reopen the hook", async () => {
  const ely = fakeElysium();
  const { k } = make({ elysium: ely });
  await k.start();
  await k.tick(); // live quote, bid open
  // the next tick stalls on the pool read, then resumes after shutdown has closed the quote
  let resume; // when it resumes the price has moved, so the tick wants to post a new open quote
  ely.readPools = () => new Promise((r) => (resume = () => r([{ name: "m", price: 70.5, depth: 500 }])));
  const ctl = new AbortController();
  const done = k.run({ intervalMs: 10, signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 5));
  ctl.abort();
  await done; // shutdown posted the close
  resume();
  await new Promise((r) => setTimeout(r, 20)); // let the stalled tick finish
  assert.equal(ely.posts.length, 2, "the open quote, then the shutdown close; nothing after");
  const last = ely.posts.at(-1).q;
  assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED], "the close is still the last word");
});

test("halted: only closing quotes may be posted", async () => {
  const ely = fakeElysium();
  const { k } = make({ elysium: ely });
  await k.start();
  k.halted = "test";
  const st = await ely.hookState();
  await assert.rejects(k.post({ mid: 70, bidBps: 5, askBps: CLOSED }, st), /halted/);
  await k.post({ mid: 70, bidBps: CLOSED, askBps: CLOSED }, st);
});

test("no hedge from an old view of the hook: a stalled tick or one finishing during shutdown", async () => {
  // stalled: hook state read 80 ms before the hedge, limit 50 ms
  const hedger = fakeHedger();
  const { k, logs } = make({ elysium: fakeElysium({ delayMs: 80 }), hedger, cfg: { maxStateAgeMs: 50, feedMaxAgeMs: 10_000 } });
  await k.start();
  await k.tick();
  assert.deepEqual(hedger.orders, []);
  assert.ok(logs.some((l) => l.event === "hedge-skipped"));
  // stopping: an abandoned tick that resumes after shutdown sends nothing to HyperCore
  const h2 = fakeHedger();
  const ely = fakeElysium();
  const { k: k2 } = make({ elysium: ely, hedger: h2 });
  await k2.start();
  k2.stopping = true;
  await k2.tick();
  assert.deepEqual(h2.orders, []);
});

test("shutdown hedges a fill that landed just before the close", async () => {
  const ely = fakeElysium({ hookHype: 100 }); // on target: nothing to hedge yet
  const hedger = fakeHedger();
  const { k, logs } = make({ elysium: ely, hedger });
  await k.start();
  await k.tick();
  assert.deepEqual(hedger.orders, []);
  // a seller hits the bid right before the shutdown close lands
  const post = ely.postQuote;
  ely.postQuote = async (...args) => { ely.hookHypeNow = 103; return post(...args); };
  const hs = ely.hookState;
  ely.hookState = async () => ({ ...(await hs()), hookHype: ely.hookHypeNow ?? 100 });
  await k.shutdown();
  assert.deepEqual(hedger.orders, [-3], "the 3 HYPE bought just before the close are shorted on the way out");
  assert.ok(logs.some((l) => l.event === "final-hedge"));
});

test("shutdown that cannot hedge says so", async () => {
  const { k, logs } = make({ hedger: fakeHedger({ fail: true }) });
  await k.start();
  await k.shutdown();
  assert.ok(logs.some((l) => l.event === "unhedged-at-exit"));
});

test("shutdown does not exit while the quote may still fill: it retries the close", async () => {
  const ely = fakeElysium();
  const hedger = fakeHedger();
  const { k, logs } = make({ elysium: ely, hedger });
  await k.start();
  await k.tick(); // live quote
  ely.failPost = 3; // the first three closes fail
  await k.shutdown({ retryMs: 1 });
  assert.equal(logs.filter((l) => l.event === "close-failed").length, 3);
  const last = ely.posts.at(-1).q;
  assert.deepEqual([last.bidBps, last.askBps], [CLOSED, CLOSED]);
  const closeAt = logs.findIndex((l) => l.event === "closed");
  const hedgeAt = logs.findIndex((l) => l.event === "final-hedge");
  assert.ok(closeAt >= 0 && hedgeAt > closeAt, "final hedge only after the close");
});

test("a hedge already in flight when shutdown starts does not order after the final hedge", async () => {
  const ely = fakeElysium({ hookHype: 102 });
  let release;
  const hedger = fakeHedger();
  const position = hedger.position;
  let first = true;
  hedger.position = async () => {
    if (first) { first = false; await new Promise((r) => (release = r)); } // the tick's position read stalls
    return position();
  };
  const { k } = make({ elysium: ely, hedger });
  await k.start();
  const tick = k.tick(); // will hedge -2 once the position read returns
  await new Promise((r) => setTimeout(r, 5));
  const stop = k.shutdown({ retryMs: 1 }); // stopping now; final hedge queues behind the tick's hedge
  release();
  await tick;
  await stop;
  assert.deepEqual(hedger.orders, [-2], "one short of 2, from the final hedge, not two");
});

test("a close that fails before broadcast does not hide an earlier open quote still in flight", async () => {
  const ely = fakeElysium({ failPost: 1 });
  const { k } = make({ elysium: ely });
  await k.start();
  await k.tick(); // open quote seq 1: outcome unknown (may land)
  ely.failPost = 1; // the next close fails before broadcast
  await k.shutdown({ retryMs: 1 });
  assert.equal(ely.posts.length, 1, "kept closing until one landed");
  assert.equal(ely.posts[0].seq, 3, "seq 3 supersedes the in-flight open seq 1");
  assert.deepEqual([ely.posts[0].q.bidBps, ely.posts[0].q.askBps], [CLOSED, CLOSED]);
});

test("after a restart, an open quote the previous process sent still counts as in flight", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sbk-"));
  const statePath = path.join(dir, "state.json");
  const ely = fakeElysium({ failPost: 1 });
  const a = new Keeper({ elysium: ely, feed: new StaticFeed(71), hedger: fakeHedger(), mode: "paper", cfg: { targetHype: 100 }, statePath, log: () => {} });
  await a.start();
  await a.tick(); // open seq 1, outcome unknown
  a.unlock(); // process dies
  const b = new Keeper({ elysium: ely, feed: new StaticFeed(71), hedger: fakeHedger(), mode: "paper", cfg: { targetHype: 100 }, statePath, log: () => {} });
  await b.start();
  assert.equal(b.mayBeOpen(await ely.hookState()), true);
  await b.shutdown({ retryMs: 1 });
  assert.equal(ely.posts.at(-1).seq, 2);
  assert.deepEqual([ely.posts.at(-1).q.bidBps, ely.posts.at(-1).q.askBps], [CLOSED, CLOSED]);
});
