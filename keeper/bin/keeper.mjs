#!/usr/bin/env node
// shadowbook-keeper --config config/mainnet.json [--mode dry|paper|live] [--static-hl-mid 71.2] [--ticks N]
// Keys come from the environment, never the config file:
//   QUOTER_KEY      the hook's quoter (paper and live)
//   HL_AGENT_KEY    HyperCore API wallet (live only)
//   HL_USER         the HyperCore account the API wallet trades for (live only)
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Elysium } from "../src/elysium.mjs";
import { HlFeed, StaticFeed, PaperHedger, LiveHedger } from "../src/hl.mjs";
import { Keeper } from "../src/keeper.mjs";

const { values: a } = parseArgs({
  options: {
    config: { type: "string" },
    mode: { type: "string", default: "dry" },
    "static-hl-mid": { type: "string" },
    ticks: { type: "string" },
    interval: { type: "string", default: "1000" },
  },
});
if (!a.config) throw new Error("--config is required");
if (!["dry", "paper", "live"].includes(a.mode)) throw new Error("--mode must be dry, paper or live");
const cfg = JSON.parse(fs.readFileSync(a.config));
if (BigInt(cfg.elysium.hook) === 0n && a.mode !== "dry") throw new Error("hook is the zero address (observe only): use --mode dry");
const env = process.env;

const elysium = new Elysium(cfg.elysium, a.mode === "dry" ? env.QUOTER_KEY : (env.QUOTER_KEY ?? (() => { throw new Error("QUOTER_KEY not set"); })()));
const feed = a["static-hl-mid"] ? new StaticFeed(Number(a["static-hl-mid"])) : new HlFeed(cfg.hyperliquid ?? {});
const hedger = a.mode === "live"
  ? new LiveHedger({ agentKey: env.HL_AGENT_KEY, user: env.HL_USER, isTestnet: cfg.hyperliquid?.isTestnet, slippageBps: cfg.keeper?.hedgeSlippageBps ?? 10 })
  : new PaperHedger();
const keeper = new Keeper({
  elysium, feed, hedger, cfg: cfg.keeper, mode: a.mode,
  ledgerPath: cfg.ledger ? path.resolve(path.dirname(a.config), cfg.ledger) : undefined,
  statePath: path.resolve(path.dirname(a.config), cfg.state ?? "state.json"),
});

await keeper.start();
// First signal: stop and wait until the chain shows the quote closed or expired, then hedge and
// exit. Second signal: exit now, even if a quote may still be live (logged loudly).
const ctl = new AbortController();
const onSignal = () => {
  if (!ctl.signal.aborted) return ctl.abort();
  console.log(JSON.stringify({ t: new Date().toISOString(), event: "forced-exit", note: "a quote may still be live and fills unhedged; check the hook and hedge by hand" }));
  keeper.unlock();
  process.exit(2);
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);
if (a["static-hl-mid"]) setInterval(() => feed.touch(), 500).unref(); // a fixed price stays "fresh"
await keeper.run({ intervalMs: Number(a.interval), signal: ctl.signal, maxTicks: a.ticks ? Number(a.ticks) : Infinity });
process.exit(0);
