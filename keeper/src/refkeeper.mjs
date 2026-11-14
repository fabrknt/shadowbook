// The reference keeper for the DirectionalFee hook: each tick, E = HyperCore spot mid x Elysium's
// recent median offset from it, pushed when it moves or is about to age out. Nothing to close on
// exit: a reference older than the hook's maxAge falls back to the base fee on its own.
import fs from "node:fs";
import path from "node:path";
import { localPrice } from "./pricing.mjs";
import { Basis, REF_DEFAULTS, sqrtFromPrice, shouldPostRef } from "./reference.mjs";

export class RefKeeper {
  /// mode: "dry" (compute and log) or "live" (post setRef). statePath keeps the highest seq sent,
  /// across restarts: a reference sent before a restart may still land, the next must outrank it.
  constructor({ elysium, hook, feed, cfg = {}, mode = "dry", log = console.log, statePath }) {
    Object.assign(this, { ely: elysium, hook, feed, mode, statePath });
    // without a state file a restart could reuse the seq of a reference still in flight
    if (mode === "live" && !statePath) throw new Error("live mode needs a statePath");
    this.cfg = { ...REF_DEFAULTS, ...cfg };
    this.basis = new Basis(this.cfg);
    this.log = (event, data) => log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
    this.lastSeq = 0;
    this.loadState();
  }

  loadState() {
    if (this.statePath && fs.existsSync(this.statePath))
      this.lastSeq = Math.max(this.lastSeq, Number(JSON.parse(fs.readFileSync(this.statePath)).lastSeq) || 0);
  }

  /// One keeper per state file: two would hand out the same seq. Same rule as the quoting keeper:
  /// a leftover lock is never taken over automatically.
  lock() {
    if (!this.statePath) return;
    const lockPath = this.statePath + ".lock";
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      throw new Error(`${lockPath} exists (pid ${fs.readFileSync(lockPath, "utf8").trim()}). If no keeper is running, remove it and start again.`);
    }
    this.lockPath = lockPath;
    this.loadState();
  }

  unlock() {
    if (this.lockPath) fs.rmSync(this.lockPath, { force: true });
    this.lockPath = null;
  }

  async start() {
    this.lock();
    try {
      await this.hook.verify();
      await this.feed.start();
    } catch (e) {
      await this.feed.stop?.();
      this.unlock();
      throw e;
    }
    this.log("start", { mode: this.mode, hook: this.hook.address });
  }

  async stop() {
    this.stopping = true; // a hung tick that resumes after this must not post
    await this.feed.stop();
    this.unlock();
    this.log("stop", {});
  }

  /// A book is usable when it is recent and its prices make sense (positive, finite, bid <= ask);
  /// the same rule as the quoting keeper.
  usable(b) {
    return !!b && b.ageMs <= this.cfg.feedMaxAgeMs && [b.bid, b.ask, b.mid].every((x) => Number.isFinite(x) && x > 0) && b.bid <= b.ask;
  }

  /// { ref, posted, skip }
  async tick() {
    const out = { ref: null, posted: null, skip: null };
    // the hook state (and its block time) first, the pools after: the pool reads are no older than
    // that block, so asOf below never claims fresher data than was used
    const st = await this.hook.state();
    const pools = await this.ely.readPools();
    const spot = this.feed.snapshot().spot; // read now, after the RPC awaits
    if (!this.usable(spot)) return this.skip(out, "HyperCore feed stale or malformed");
    const local = localPrice(pools, { maxDevBps: this.cfg.maxLocalDevBps });
    if (!local || local.depth < this.cfg.minLocalDepthUsdPerBp)
      return this.skip(out, `Elysium depth too low (${local ? local.depth.toFixed(0) : 0} USD/bp)`);
    this.basis.add(st.blockTime, local.price, spot.mid);
    const m = this.basis.median();
    if (m === null) return this.skip(out, `basis warming up (${this.basis.samples.length} samples)`);
    const usd = spot.mid * m;
    out.ref = { usd: +usd.toFixed(4), hlMid: spot.mid, local: +local.price.toFixed(4), basisBps: +((m - 1) * 1e4).toFixed(1) };
    // dry mode posts nothing, so judge against what it would have posted last
    const live = this.mode === "dry" ? this.dryRef ?? st.ref : st.ref;
    if (!shouldPostRef(live, usd, st.blockTime, st.maxAge, this.cfg)) return out;
    // age E from the older of its inputs: the block read first, or the HyperCore book. The hook
    // refuses an asOf older than the live reference's, so such a tick waits for fresher data.
    const asOf = st.blockTime - Math.ceil(spot.ageMs / 1000);
    if (st.ref && asOf < st.ref.updatedAt) return this.skip(out, `inputs older than the live reference (${asOf} < ${st.ref.updatedAt})`);
    const seq = Math.max(this.lastSeq, st.seq) + 1;
    if (this.mode === "dry") {
      out.posted = "dry";
      this.dryRef = { usd, updatedAt: st.blockTime };
    } else {
      if (this.stopping) return this.skip(out, "stopping");
      this.lastSeq = seq;
      this.saveState(); // before sending: a send that lands after a crash must not reuse the seq
      out.posted = await this.hook.postRef(sqrtFromPrice(usd, this.hook.units), asOf, seq);
    }
    this.log("ref", { ...out.ref, seq, posted: out.posted });
    return out;
  }

  skip(out, reason) {
    out.skip = reason;
    this.log("skip", { reason });
    return out;
  }

  /// Whole file or nothing, and on disk before the send: written beside it, synced, renamed over
  /// it, and the directory synced, so a crash or power loss cannot hand the next run an old seq.
  saveState() {
    if (!this.statePath) return;
    const tmp = this.statePath + ".tmp";
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, JSON.stringify({ lastSeq: this.lastSeq }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.statePath);
    const dir = fs.openSync(path.dirname(this.statePath), "r");
    try {
      fs.fsyncSync(dir);
    } finally {
      fs.closeSync(dir);
    }
  }

  /// Tick every `intervalMs` until `signal` aborts or `maxTicks` run. An abort cuts short the wait
  /// and does not wait for a hung tick (the seq was saved before any send).
  async run({ intervalMs = 1_000, signal, maxTicks = Infinity } = {}) {
    const aborted = new Promise((r) => (signal?.aborted ? r() : signal?.addEventListener("abort", r, { once: true })));
    for (let i = 0; i < maxTicks && !signal?.aborted; i++) {
      const t0 = Date.now();
      const tick = this.tick().catch((e) => this.log("tick-error", { error: e.shortMessage ?? e.message }));
      await Promise.race([tick, aborted]);
      if (signal?.aborted || i + 1 >= maxTicks) break;
      await Promise.race([new Promise((r) => setTimeout(r, Math.max(0, intervalMs - (Date.now() - t0)))), aborted]);
    }
    await this.stop();
  }
}
