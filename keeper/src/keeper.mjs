// The keeper loop: read both venues, quote, watch fills, hedge. One tick at a time.
import fs from "node:fs";
import { computeQuote, shouldPost, localPrice, CLOSED, DEFAULTS } from "./pricing.mjs";
import { targetPosition, hedgeOrder } from "./hedge.mjs";

export class Keeper {
  /// mode: "dry" (read and log only), "paper" (post quotes, simulated hedge), "live".
  /// statePath: where the highest quote seq sent is kept across restarts (a quote sent before a
  /// restart may still land; the next one must outrank it).
  constructor({ elysium, feed, hedger, cfg = {}, mode = "dry", log = console.log, ledgerPath, statePath }) {
    this.ely = elysium;
    this.feed = feed;
    this.hedger = hedger;
    this.cfg = {
      ...DEFAULTS, feedMaxAgeMs: 8_000, hedgeMinUsd: 50, maxHedgeErrors: 3, szDecimals: 2,
      minLocalDepthUsdPerBp: 200, maxLocalDevBps: 100, maxStateAgeMs: 5_000, ...cfg,
    };
    this.mode = mode;
    this.log = (event, data) => log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
    this.ledgerPath = ledgerPath;
    this.hedgeErrors = 0;
    this.halted = null; // reason, once halted
    this.closed = false; // both sides closed on-chain after a halt
    this.statePath = statePath;
    this.lastSeq = 0; // highest quote seq sent
    this.lastOpenSeq = 0; // highest seq sent with an open side, and the asOf it carried
    this.lastOpenAsOf = 0;
    this.loadState();
    if (mode !== "dry" && !hedger) throw new Error(`${mode} mode needs a hedger: quoting without one leaves fills unhedged`);
    if (mode === "live" && this.cfg.hedgeEdgeBps < this.cfg.hedgeSlippageBps + this.cfg.takerFeeBps)
      throw new Error(`hedgeEdgeBps ${this.cfg.hedgeEdgeBps} must cover slippage ${this.cfg.hedgeSlippageBps} + taker fee ${this.cfg.takerFeeBps}`);
  }

  /// HYPE that left the hook and is on its way to HyperCore; the operator records it in the
  /// ledger file when withdrawing (and removes it once sold on HyperCore).
  /// Throws on anything but a finite, non-negative number: a bad ledger must not silently zero out
  /// (or NaN out) the hedge.
  inTransit() {
    if (!this.ledgerPath || !fs.existsSync(this.ledgerPath)) return 0;
    const v = JSON.parse(fs.readFileSync(this.ledgerPath)).inTransitHype; // the file exists: the field must too
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`ledger inTransitHype must be a non-negative number, got ${JSON.stringify(v)}`);
    return v;
  }

  /// One keeper per state file: two would hand out the same quote seq. The lock file is created
  /// exclusively and holds the owner's pid. A leftover lock is never taken over automatically
  /// (two processes could both take it); the operator removes it once no keeper is running.
  lock() {
    if (!this.statePath) return;
    const lockPath = this.statePath + ".lock";
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = fs.readFileSync(lockPath, "utf8").trim();
      throw new Error(`${lockPath} exists (pid ${pid}). If no keeper is running, remove it and start again.`);
    }
    this.lockPath = lockPath;
    this.loadState(); // again under the lock
  }

  /// Sequence bookkeeping that must survive a restart: a quote sent before it may still land.
  loadState() {
    if (!this.statePath || !fs.existsSync(this.statePath)) return;
    const j = JSON.parse(fs.readFileSync(this.statePath));
    this.lastSeq = Math.max(this.lastSeq, Number(j.lastSeq) || 0);
    if ((Number(j.lastOpenSeq) || 0) > this.lastOpenSeq) (this.lastOpenSeq = Number(j.lastOpenSeq)), (this.lastOpenAsOf = Number(j.lastOpenAsOf) || 0);
  }

  saveState() {
    if (this.statePath)
      fs.writeFileSync(this.statePath, JSON.stringify({ lastSeq: this.lastSeq, lastOpenSeq: this.lastOpenSeq, lastOpenAsOf: this.lastOpenAsOf }));
  }

  unlock() {
    if (this.lockPath) fs.rmSync(this.lockPath, { force: true });
    this.lockPath = null;
  }

  async start() {
    this.lock();
    try {
      await this.ely.verify();
      await this.feed.start();
      await this.hedger?.init();
    } catch (e) {
      await this.feed.stop?.();
      this.unlock(); // nothing is running: do not leave a lock behind
      throw e;
    }
    this.log("start", { mode: this.mode, hook: this.ely.hook });
  }

  /// Stop cleanly: close both sides on-chain (a fill after exit would go unhedged), then release.
  /// The close is retried a few times; if it never lands the quote still expires after maxAge.
  /// Waits as long as it takes for the chain to show no fillable quote: chain time decides when a
  /// quote expires, so a wall-clock limit is not a safe exit. `closeWaitMs` exists for tests and
  /// for an operator who forces exit (the CLI's second signal), and is logged loudly when hit.
  async shutdown({ closeWaitMs = Infinity, retryMs = 500 } = {}) {
    this.stopping = true;
    if (this.mode !== "dry") {
      // Close, and do not move on until the chain shows no fillable quote: closed, or expired. A
      // close that fails is retried; if it never lands the quote still expires after maxAge.
      const deadline = Date.now() + closeWaitMs;
      for (;;) {
        try {
          const st = await this.ely.hookState();
          if (!this.mayBeOpen(st)) break;
          await this.post({ mid: this.closeMid(st), bidBps: CLOSED, askBps: CLOSED }, st);
          this.log("closed", { reason: "shutdown" });
          continue; // re-read: confirm it took
        } catch (e) {
          this.log("close-failed", { error: e.shortMessage ?? e.message, reason: "shutdown" });
        }
        if (Date.now() > deadline) {
          this.log("quote-may-be-open-at-exit", { note: "could not confirm the hook quote closed or expired" });
          break;
        }
        await new Promise((r) => setTimeout(r, retryMs));
      }
    }
    if (this.mode !== "dry") await this.finalHedge(); // quote closed (or expired): inventory is final
    await this.feed.stop();
    this.unlock();
    this.log("stop", {});
  }

  async tick() {
    const readAt = Date.now();
    const [st, pools] = await Promise.all([this.ely.hookState(), this.ely.readPools()]);
    const out = { quote: null, posted: null, fills: [], hedge: null, skip: null };
    let inTransit = null;
    try {
      inTransit = this.inTransit();
    } catch (e) {
      await this.halt(e.message); // cannot know the exposure: stop quoting, keep the last hedge
    }

    // ---- fills since last tick (for the log only; the hedge reconciles from inventory)
    try {
      out.fills = await this.ely.newFills(st.blockNumber);
      for (const f of out.fills) this.log("fill", f);
    } catch (e) {
      this.log("fills-error", { error: e.shortMessage ?? e.message });
    }

    // ---- quote. A failure here must not stop the hedge below.
    try {
      if (this.halted) {
        out.skip = `halted: ${this.halted}`;
        if (!this.closed) await this.closeBothSides(st);
      } else await this.quote(st, pools, this.feed.snapshot(), out, inTransit); // book read now, after the RPC awaits
    } catch (e) {
      this.log("quote-error", { error: e.shortMessage ?? e.message });
    }
    if (out.skip) this.log("skip", { reason: out.skip });

    // ---- hedge (also while quoting is skipped or halted: existing exposure still needs it), but
    // never from an old view of the hook: a tick that stalled (or was abandoned at shutdown) may
    // hold inventory that fills have since changed. The next tick reconciles from fresh reads.
    const book = this.feed.snapshot();
    const stateAgeMs = Date.now() - readAt;
    if (this.hedger && (this.stopping || stateAgeMs > this.cfg.maxStateAgeMs)) {
      this.log("hedge-skipped", { reason: this.stopping ? "stopping" : `hook state ${stateAgeMs} ms old` });
    } else if (this.hedger && inTransit !== null && this.usable(book.perp)) {
      try {
        out.hedge = await this.hedge(st.hookHype, inTransit, book.perp);
        this.hedgeErrors = 0;
      } catch (e) {
        this.hedgeErrors++;
        this.log("hedge-error", { error: e.message, count: this.hedgeErrors });
        if (this.hedgeErrors >= this.cfg.maxHedgeErrors) await this.halt(`hedge failed ${this.hedgeErrors} times: ${e.message}`);
      }
    }
    return out;
  }

  /// Bring the perp position to -(hook HYPE + in transit - target). Throws on a short fill.
  /// Hedges run one at a time; once stopping, only the final hedge may place an order.
  async hedge(hookHype, inTransit, perp, { final = false } = {}) {
    const prev = this.hedging ?? Promise.resolve();
    let done;
    this.hedging = new Promise((r) => (done = r));
    await prev;
    try {
      return await this.hedgeNow(hookHype, inTransit, perp, final);
    } finally {
      done();
    }
  }

  async hedgeNow(hookHype, inTransit, perp, final) {
    if (this.stopping && !final) return null;
    const position = await this.hedger.position();
    if (this.stopping && !final) return null; // shutdown started while reading the position
    const target = targetPosition({ hookHype, inTransitHype: inTransit, targetHype: this.cfg.targetHype });
    const order = hedgeOrder({ target, position, px: perp.mid, szDecimals: this.cfg.szDecimals, minUsd: this.cfg.hedgeMinUsd });
    if (!order) return null;
    const res = this.mode === "dry" ? { ...order, dry: true } : { ...order, ...(await this.hedger.order(order, perp)) };
    this.log("hedge", { target: +target.toFixed(4), position, ...res });
    // an IOC can fill only part: the rest is re-hedged next tick, but repeated shortfalls halt
    if (!res.dry && Math.abs(res.filled) < Math.abs(order.size) - 1e-9) throw new Error(`partial fill ${res.filled} of ${order.size}`);
    return res;
  }

  /// Last hedge before exit, from reads taken after the quote is closed, so a fill that landed
  /// just before the close is covered. Failure is logged loudly for a manual hedge.
  async finalHedge() {
    if (!this.hedger) return;
    for (let i = 0; i < 3; i++) {
      try {
        const st = await this.ely.hookState();
        const book = this.feed.snapshot();
        if (!this.usable(book.perp)) throw new Error("HyperCore perp book unusable");
        await this.hedge(st.hookHype, this.inTransit(), book.perp, { final: true });
        this.log("final-hedge", { hookHype: st.hookHype });
        return;
      } catch (e) {
        this.log("final-hedge-failed", { error: e.message, attempt: i + 1 });
      }
    }
    this.log("unhedged-at-exit", { note: "hedge the HyperCore perp by hand: hook inventory may have moved before the close" });
  }

  /// A book is usable when it is recent and its prices make sense (positive, finite, bid <= ask).
  usable(b) {
    return !!b && b.ageMs <= this.cfg.feedMaxAgeMs && [b.bid, b.ask, b.mid].every((x) => Number.isFinite(x) && x > 0) && b.bid <= b.ask;
  }

  async quote(st, pools, book, out, inTransit) {
    const feedOk = this.usable(book.spot) && this.usable(book.perp);
    const local = localPrice(pools, { maxDevBps: this.cfg.maxLocalDevBps });
    if (!feedOk) {
      // fills now could not be priced or hedged safely: close a live quote instead of waiting for maxAge
      if (this.mode !== "dry" && this.mayBeOpen(st)) {
        await this.post({ mid: this.closeMid(st), bidBps: CLOSED, askBps: CLOSED }, st);
        this.log("closed", { reason: "HyperCore feed stale" });
      }
      return void (out.skip = "HyperCore feed stale");
    }
    if (st.paused) return void (out.skip = "hook paused");
    if (!local || local.depth < this.cfg.minLocalDepthUsdPerBp)
      return void (out.skip = `Elysium depth too low (${local ? local.depth.toFixed(0) : 0} USD/bp)`);
    const q = computeQuote(
      {
        hlMid: book.spot.mid, hlBid: book.perp.bid, hlAsk: book.perp.ask, localMid: local.price,
        hookHype: st.hookHype, hookUsdc: st.hookUsdc, inTransitHype: inTransit, band: st.band,
      },
      this.cfg,
    );
    out.quote = q;
    if (q.skip) return void (out.skip = q.skip);
    if (!shouldPost(st.quote, q, st.blockTime, st.maxAge, this.cfg)) return;
    out.posted = this.mode === "dry" ? "dry" : await this.post(q, st);
    this.log("quote", {
      mid: +q.mid.toFixed(4), bidBps: q.bidBps, askBps: q.askBps, regime: q.regime, gapBps: +q.gapBps.toFixed(1),
      localPools: local.pools, localDepth: Math.round(local.depth), notes: q.notes, tx: out.posted,
    });
  }

  /// setQuote stamped with the reads' chain time and the next sequence number.
  async post(q, st) {
    // Once stopping or halted, only closing quotes go out: a tick abandoned by an abort (or still
    // running when a halt fires) must not reopen the hook with a higher seq than the close.
    if ((this.stopping || this.halted) && (q.bidBps !== CLOSED || q.askBps !== CLOSED))
      throw new Error(`not posting an open quote while ${this.stopping ? "stopping" : "halted"}`);
    const seq = Math.max(Number(st.seq ?? 0), this.lastSeq) + 1;
    this.lastSeq = seq; // even if this send fails or times out: it may still land
    this.lastMid = q.mid;
    if (q.bidBps !== CLOSED || q.askBps !== CLOSED) (this.lastOpenSeq = seq), (this.lastOpenAsOf = st.blockTime);
    this.saveState(); // before broadcasting
    return this.ely.postQuote(q, st.blockTime, seq);
  }

  /// Stop quoting. Closing both sides on-chain stops fills at once instead of after maxAge; the
  /// close is retried every tick until it lands.
  async halt(reason) {
    if (this.halted) return;
    this.halted = reason;
    this.log("halt", { reason });
    await this.closeBothSides();
  }

  /// Whether a fillable quote may exist: the live one is unexpired with an open side, or a quote
  /// this keeper sent (outcome unknown) has not shown up on chain yet and may still land.
  mayBeOpen(st) {
    const q = st.quote;
    const live = q && st.blockTime - q.updatedAt <= st.maxAge && (q.bidBps !== CLOSED || q.askBps !== CLOSED);
    // An open quote sent but not seen can still land until the chain's seq reaches it (anything
    // at or above it makes it revert OutOfOrder) or its asOf is maxAge old (it reverts StaleQuote).
    // Sending a close does not clear this: the close may never have been broadcast.
    const inFlight = this.lastOpenSeq > Number(st.seq ?? 0) && st.blockTime - this.lastOpenAsOf <= st.maxAge;
    return !!live || inFlight;
  }

  /// A mid for a closing quote: any in-band value works since both sides are closed.
  closeMid(st) {
    const m = st.quote?.mid ?? this.lastMid ?? (st.band[0] + st.band[1]) / 2;
    return Math.min(Math.max(m, st.band[0]), st.band[1]); // the band may have moved since
  }

  async closeBothSides(st) {
    if (this.mode === "dry") return void (this.closed = true);
    try {
      st ??= await this.ely.hookState();
      if (!this.mayBeOpen(st)) return void (this.closed = true);
      // a higher seq also voids any earlier quote still in flight
      await this.post({ mid: this.closeMid(st), bidBps: CLOSED, askBps: CLOSED }, st);
      this.closed = true;
      this.log("closed", {});
    } catch (e) {
      this.log("close-failed", { error: e.shortMessage ?? e.message });
    }
  }

  /// Tick every `intervalMs` until `signal` aborts or `maxTicks` run. An abort cuts short the
  /// wait and does not wait for a hung tick: shutdown (closing the quote) starts at once.
  async run({ intervalMs = 1_000, signal, maxTicks = Infinity } = {}) {
    const aborted = new Promise((r) => (signal?.aborted ? r() : signal?.addEventListener("abort", r, { once: true })));
    for (let i = 0; i < maxTicks && !signal?.aborted; i++) {
      const t0 = Date.now();
      const tick = this.tick().catch((e) => this.log("tick-error", { error: e.shortMessage ?? e.message }));
      await Promise.race([tick, aborted]);
      if (signal?.aborted) break;
      await Promise.race([new Promise((r) => setTimeout(r, Math.max(0, intervalMs - (Date.now() - t0)))), aborted]);
    }
    await this.shutdown();
  }
}
