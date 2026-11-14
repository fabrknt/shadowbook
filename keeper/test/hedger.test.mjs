import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveHedger, PaperHedger } from "../src/hl.mjs";

// Stand-ins for the SDK's InfoClient / ExchangeClient, shaped like HyperCore's responses.
function mockClients({ statuses, szi = "0" }) {
  const sent = [];
  return {
    sent,
    info: {
      meta: async () => ({ universe: [{ name: "BTC", szDecimals: 5 }, { name: "HYPE", szDecimals: 2 }] }),
      clearinghouseState: async () => ({ assetPositions: [{ position: { coin: "HYPE", szi } }] }),
    },
    exchange: { order: async (req) => (sent.push(req), { status: "ok", response: { type: "order", data: { statuses } } }) },
  };
}
const perp = { bid: 71.5, ask: 71.52, mid: 71.51 };

test("live: sells as an IOC limit 10 bp through the bid, at the perp's size and price steps", async () => {
  const c = mockClients({ statuses: [{ filled: { totalSz: "2.34", avgPx: "71.49", oid: 7 } }] });
  const h = new LiveHedger({ user: "0x1", clients: c });
  await h.init();
  assert.equal(h.asset, 1);
  const r = await h.order({ size: -2.34 }, perp);
  const o = c.sent[0].orders[0];
  assert.deepEqual([o.a, o.b, o.s, o.r, o.t.limit.tif], [1, false, "2.34", false, "Ioc"]);
  assert.equal(o.p, "71.428"); // 71.5 * (1 - 10 bp) = 71.42849... in float -> 5 significant figures
  assert.deepEqual(r, { filled: -2.34, px: 71.49, oid: 7 });
});

test("live: a rejected or unfilled order throws, so the keeper counts a hedge error", async () => {
  const rej = new LiveHedger({ user: "0x1", clients: mockClients({ statuses: [{ error: "Insufficient margin" }] }) });
  await rej.init();
  await assert.rejects(rej.order({ size: 1 }, perp), /Insufficient margin/);
  const none = new LiveHedger({ user: "0x1", clients: mockClients({ statuses: [{ resting: { oid: 1 } }] }) });
  await none.init();
  await assert.rejects(none.order({ size: 1 }, perp), /not filled/);
});

test("live: reads the signed position for the coin", async () => {
  const h = new LiveHedger({ user: "0x1", clients: mockClients({ statuses: [], szi: "-12.5" }) });
  assert.equal(await h.position(), -12.5);
});

test("paper: fills at the touch and charges the taker fee", async () => {
  const h = new PaperHedger();
  const r = await h.order({ size: -2 }, perp);
  assert.equal(r.px, 71.5);
  assert.ok(Math.abs(r.fee - (2 * 71.5 * 4.5) / 1e4) < 1e-12);
  assert.equal(await h.position(), -2);
});

test("feed: a slow REST confirmation never overwrites a newer websocket price", async () => {
  const { HlFeed } = await import("../src/hl.mjs");
  const feed = new HlFeed();
  let release;
  const info = { l2Book: ({ coin }) => new Promise((r) => { release = () => r({ levels: [[{ px: "70" }], [{ px: "70.01" }]] }); }) };
  const p = feed.confirm(info); // REST request in flight, will answer $70
  feed.books["@107"] = { bid: 60, ask: 60.01, mid: 60.005, at: Date.now() + 1 }; // websocket moves to $60 meanwhile
  release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(feed.books["@107"].bid, 60, "the newer websocket price stands");
  release(); // perp request
  await p;
  assert.equal(feed.books.HYPE.bid, 70, "with no newer update the REST answer applies");
});

test("feed: confirmations do not overlap", async () => {
  const { HlFeed } = await import("../src/hl.mjs");
  const feed = new HlFeed();
  let calls = 0, release;
  const info = { l2Book: () => (calls++, new Promise((r) => { release = () => r({ levels: [[{ px: "70" }], [{ px: "70.01" }]] }); })) };
  const a = feed.confirm(info);
  await feed.confirm(info); // returns at once while the first runs
  assert.equal(calls, 1);
  release(); await new Promise((r) => setTimeout(r, 0)); release(); await a;
});
