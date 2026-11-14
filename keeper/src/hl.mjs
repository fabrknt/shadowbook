// HyperCore side: the price feed and the hedger (live orders or paper).
import {
  ExchangeClient, HttpTransport, InfoClient, SubscriptionClient, WebSocketTransport,
} from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { formatPx } from "./hedge.mjs";

/// Top of book for HYPE spot (pricing) and HYPE perp (hedging) over the HyperCore websocket.
/// Uses the `bbo` channel: it pushes on every top-of-book change (median 0.2 s, at most about 2 s
/// apart on 2026-11-12), where `l2Book` and `allMids` arrived only every 10 s. Because `bbo`
/// pushes only on change, a quiet book and a dead subscription look the same; every
/// `confirmMs` both books are also fetched over REST, so each book's age is real.
export class HlFeed {
  constructor({ isTestnet = false, spotCoin = "@107", perpCoin = "HYPE", confirmMs = 3_000 } = {}) {
    this.isTestnet = isTestnet;
    this.confirmMs = confirmMs;
    this.spotCoin = spotCoin;
    this.perpCoin = perpCoin;
    this.books = {};
  }
  async start() {
    this.transport = new WebSocketTransport({ isTestnet: this.isTestnet });
    const subs = new SubscriptionClient({ transport: this.transport });
    for (const coin of [this.spotCoin, this.perpCoin]) {
      await subs.bbo({ coin }, (d) => {
        const [b, a] = d.bbo;
        if (!b || !a) return; // one side empty: keep the last book, which ages out
        const bid = Number(b.px), ask = Number(a.px);
        this.books[coin] = { bid, ask, mid: (bid + ask) / 2, at: Date.now() };
      });
    }
    const info = new InfoClient({ transport: new HttpTransport({ isTestnet: this.isTestnet }) });
    await this.confirm(info);
    this.timer = setInterval(() => this.confirm(info), this.confirmMs);
    // wait (up to 10 s) for the first book on both coins so the first tick has prices
    for (let i = 0; i < 100 && !(this.books[this.spotCoin] && this.books[this.perpCoin]); i++)
      await new Promise((r) => setTimeout(r, 100));
  }
  /// Re-read both books over REST. A response is as old as its request, so it is stamped with the
  /// request's start time and dropped if a newer update (websocket or REST) arrived meanwhile: a
  /// slow response must not overwrite a newer price. Runs are never concurrent.
  async confirm(info) {
    if (this.confirming) return;
    this.confirming = true;
    try {
      for (const coin of [this.spotCoin, this.perpCoin]) {
        const started = Date.now();
        try {
          const b = await info.l2Book({ coin });
          const [bids, asks] = b?.levels ?? [];
          if (!bids?.length || !asks?.length) continue;
          if ((this.books[coin]?.at ?? 0) >= started) continue; // newer data arrived while waiting
          const bid = Number(bids[0].px), ask = Number(asks[0].px);
          this.books[coin] = { bid, ask, mid: (bid + ask) / 2, at: started };
        } catch {} // a failed confirm just lets the book age
      }
    } finally {
      this.confirming = false;
    }
  }

  /// { spot, perp }, each with its own age in ms; a missing book is null.
  snapshot() {
    const now = Date.now();
    const s = this.books[this.spotCoin], p = this.books[this.perpCoin];
    return { spot: s ? { ...s, ageMs: now - s.at } : null, perp: p ? { ...p, ageMs: now - p.at } : null };
  }
  async stop() {
    clearInterval(this.timer);
    await this.transport?.close?.();
  }
}

/// A fixed price, for tests and dry runs without network.
export class StaticFeed {
  constructor(mid, spreadBps = 1) {
    this.set(mid, spreadBps);
  }
  set(mid, spreadBps = 1) {
    const h = (mid * spreadBps) / 2e4;
    this.book = { bid: mid - h, ask: mid + h, mid };
    this.at = Date.now();
  }
  async start() {}
  async stop() {}
  snapshot() {
    const b = { ...this.book, ageMs: Date.now() - this.at };
    return { spot: b, perp: b };
  }
  touch() {
    this.at = Date.now();
  }
}

/// Simulated hedge: fills at the perp touch (taker), tracks position, cost and fees.
export class PaperHedger {
  constructor({ takerFeeBps = 4.5 } = {}) {
    this.takerFeeBps = takerFeeBps;
    this.pos = 0;
    this.fills = [];
  }
  async init() {}
  async position() {
    return this.pos;
  }
  async order({ size }, perp) {
    const px = size < 0 ? perp.bid : perp.ask;
    this.pos = Math.round((this.pos + size) * 1e8) / 1e8;
    const fee = (Math.abs(size) * px * this.takerFeeBps) / 1e4;
    const fill = { size, px, fee, at: Date.now() };
    this.fills.push(fill);
    return { filled: size, px, fee, paper: true };
  }
}

/// Real orders on HyperCore through an API (agent) wallet. Positions are read for `user`, the
/// account the agent trades for. IOC limit orders cross by `slippageBps` past the touch.
export class LiveHedger {
  /// `clients` ({ info, exchange }) replaces the SDK clients, for tests.
  constructor({ agentKey, user, isTestnet = false, coin = "HYPE", slippageBps = 10, clients }) {
    if (!user || (!agentKey && !clients)) throw new Error("LiveHedger needs agentKey and user");
    this.user = user;
    this.coin = coin;
    this.slippageBps = slippageBps;
    if (clients) ({ info: this.info, exchange: this.exchange } = clients);
    else {
      const transport = new HttpTransport({ isTestnet });
      this.info = new InfoClient({ transport });
      this.exchange = new ExchangeClient({ transport, wallet: privateKeyToAccount(agentKey) });
    }
  }
  async init() {
    const meta = await this.info.meta();
    const i = meta.universe.findIndex((u) => u.name === this.coin);
    if (i < 0) throw new Error(`${this.coin} not in perp universe`);
    this.asset = i;
    this.szDecimals = meta.universe[i].szDecimals;
  }
  async position() {
    const st = await this.info.clearinghouseState({ user: this.user });
    const p = st.assetPositions.find((a) => a.position.coin === this.coin);
    return p ? Number(p.position.szi) : 0;
  }
  async order({ size }, perp) {
    const isBuy = size > 0;
    const px = isBuy ? perp.ask * (1 + this.slippageBps / 1e4) : perp.bid * (1 - this.slippageBps / 1e4);
    const res = await this.exchange.order({
      orders: [{ a: this.asset, b: isBuy, p: formatPx(px, this.szDecimals), s: Math.abs(size).toFixed(this.szDecimals), r: false, t: { limit: { tif: "Ioc" } } }],
      grouping: "na",
    });
    const st = res.response.data.statuses[0];
    if (st.error) throw new Error(`HyperCore order rejected: ${st.error}`);
    const f = st.filled;
    if (!f) throw new Error(`HyperCore order not filled: ${JSON.stringify(st)}`);
    return { filled: Number(f.totalSz) * Math.sign(size), px: Number(f.avgPx), oid: f.oid };
  }
}
