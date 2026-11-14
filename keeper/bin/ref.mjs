#!/usr/bin/env node
// shadowbook-ref --config config/mainnet.json [--mode dry|live] [--ticks N]
// Pushes the reference price E to the DirectionalFee hook (config: elysium.feeHook, ref).
// The key comes from the environment, never the config file:
//   REF_KEEPER_KEY  the fee hook's keeper (live)
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Elysium, FeeHook } from "../src/elysium.mjs";
import { HlFeed } from "../src/hl.mjs";
import { RefKeeper } from "../src/refkeeper.mjs";

const { values: a } = parseArgs({
  options: {
    config: { type: "string" },
    mode: { type: "string", default: "dry" },
    ticks: { type: "string" },
    interval: { type: "string", default: "1000" },
  },
});
if (!a.config) throw new Error("--config is required");
if (!["dry", "live"].includes(a.mode)) throw new Error("--mode must be dry or live");
const cfg = JSON.parse(fs.readFileSync(a.config));
if (!cfg.elysium.feeHook) throw new Error("config has no elysium.feeHook");
const key = process.env.REF_KEEPER_KEY;
if (a.mode === "live" && !key) throw new Error("REF_KEEPER_KEY not set");
if (a.mode === "live" && BigInt(cfg.elysium.feeHook.address) === 0n) throw new Error("feeHook is the zero address (observe only): use --mode dry");

const elysium = new Elysium({ ...cfg.elysium, hook: "0x0000000000000000000000000000000000000000" }); // market pools only
const hook = new FeeHook(elysium, cfg.elysium, a.mode === "live" ? key : undefined);
const keeper = new RefKeeper({
  elysium, hook, feed: new HlFeed(cfg.hyperliquid ?? {}), cfg: cfg.ref, mode: a.mode,
  statePath: path.resolve(path.dirname(a.config), cfg.refState ?? "ref-state.json"),
});

await keeper.start();
const ctl = new AbortController();
process.on("SIGINT", () => ctl.abort());
process.on("SIGTERM", () => ctl.abort());
await keeper.run({ intervalMs: Number(a.interval), signal: ctl.signal, maxTicks: a.ticks ? Number(a.ticks) : Infinity });
process.exit(0);
