const $ = (id) => document.getElementById(id);
const fmt = (x, d = 2) => x == null ? "—" : Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
let last = null, hl = null;

async function refresh() {
  const s = await (await fetch("/api/state")).json();
  $("hookAddr").textContent = `hook ${s.hook.slice(0, 10)}…${s.hook.slice(-4)} · flags ${s.flags}`;
  const q = s.quote;
  const st = $("qStatus");
  // what a swap would do now: the hook checks pause, age and band before it fills
  const outBand = q && (q.mid < s.band[0] || q.mid > s.band[1]);
  st.className = "status " + (s.paused ? "paused" : q ? (!q.live ? "stale" : outBand ? "stale" : "live") : "");
  $("qStatusText").textContent = s.paused ? "paused" : q ? (!q.live ? "stale" : outBand ? "out of band" : "live") : "no quote";
  $("bid").textContent = q ? (q.bidClosed ? "closed" : "$" + fmt(q.bid, 4)) : "—";
  $("ask").textContent = q ? (q.askClosed ? "closed" : "$" + fmt(q.ask, 4)) : "—";
  $("mid").textContent = q ? "$" + fmt(q.mid, 4) : "—";
  $("half").textContent = q ? `${q.bidClosed ? "closed" : "−" + q.bidBps + " bp"} / ${q.askClosed ? "closed" : "+" + q.askBps + " bp"}` : "—";
  $("age").textContent = q ? `${q.age} s / ${s.maxAge} s` : `— / ${s.maxAge} s`;
  $("band").textContent = `$${fmt(s.band[0])} – $${fmt(s.band[1])}`;
  $("used").textContent = `$${fmt(s.used)} / $${fmt(s.cap, 0)} per ${s.window} s`;
  const pct = Math.min(100, s.used / s.cap * 100);
  $("capBar").firstElementChild.style.width = pct + "%";
  $("capBar").classList.toggle("full", pct > 80);
  $("invH").textContent = fmt(s.inventory.hype, 4);
  $("invH2").textContent = `${fmt(s.inventory.realHype, 4)} · ${fmt(s.inventory.claimsHype, 4)}`;
  $("invU").textContent = fmt(s.inventory.usdc);
  $("invU2").textContent = `${fmt(s.inventory.realUsdc)} · ${fmt(s.inventory.claimsUsdc)}`;
  $("swH").textContent = fmt(s.swapper.hype, 4);
  $("swU").textContent = fmt(s.swapper.usdc);
  if (last) for (const [id, a, b] of [["invCard", last.inventory.hype, s.inventory.hype], ["capCard", last.used, s.used], ["quoteCard", last.quote?.mid, q?.mid]])
    if (a !== b) { $(id).classList.remove("pulse"); void $(id).offsetWidth; $(id).classList.add("pulse"); }
  last = s;
}
setInterval(refresh, 1000); refresh();

function log(who, msg, kind = "ok", tx) {
  const e = document.createElement("div");
  e.className = "entry " + (kind === "ok" ? "" : kind);
  e.innerHTML = `<div class="who"></div><div class="msg"></div>${tx ? `<div class="tx">tx ${tx.slice(0, 18)}…</div>` : ""}`;
  e.querySelector(".who").textContent = who;
  e.querySelector(".msg").textContent = msg;
  $("log").prepend(e);
}
async function act(who, name, body) {
  const r = await (await fetch("/api/do/" + name, { method: "POST", body: JSON.stringify(body ?? {}) })).json();
  if (r.ok) log(who, r.summary ?? "done", "ok", r.tx); else log(who, r.error ?? "failed", "err");
  if (r.fill) window.dispatchEvent(new CustomEvent("fill", { detail: r.fill })); // from the hook's Filled event
  await refresh();
  return r;
}

function updateAmtLabel() {
  const side = $("side").value, exact = $("exact").value;
  $("amtLbl").textContent = side === "sell" ? (exact === "in" ? "HYPE in" : "USDC out") : (exact === "in" ? "USDC in" : "HYPE out");
}
$("side").onchange = $("exact").onchange = updateAmtLabel; updateAmtLabel();
function computeMid() { if (hl) $("midIn").value = (hl * (1 + Number($("gap").value) / 1e4)).toFixed(4); }
$("gap").oninput = computeMid;

$("btnHl").onclick = async () => {
  const r = await (await fetch("/api/hlmid")).json(); hl = r.mid;
  $("hlMid").textContent = `$${fmt(r.mid, 4)} · ${r.source}`;
  log("quoter", `read HyperCore HYPE mid $${fmt(r.mid, 4)} (${r.source})`, "info");
  computeMid();
};
$("btnQuote").onclick = () => act("quoter", "quote", { usd: Number($("midIn").value), bidBps: Number($("bidIn").value), askBps: $("askClosed").checked ? null : Number($("askIn").value) });
$("btnSwap").onclick = () => act("swapper", "swap", { side: $("side").value, exact: $("exact").value, amount: Number($("amt").value) });
$("btnBand").onclick = () => act("owner", "band", { min: Number($("bandMin").value), max: Number($("bandMax").value) });
$("btnPause").onclick = () => act("owner", "pause", { on: true });
$("btnUnpause").onclick = () => act("owner", "pause", { on: false });
$("btnRedeem").onclick = () => act("owner", "redeem");
$("btnWithdraw").onclick = () => act("owner", "withdraw", { amount: Number($("wdAmt").value) });
$("btnLp").onclick = () => act("outsider (LP)", "addLiquidity");
$("btnPool2").onclick = () => act("outsider", "secondPool");
$("btnStranger").onclick = () => act("outsider", "strangerQuote");
$("btnWarp70").onclick = () => act("clock", "warp", { seconds: 70 });

// hooks for the recorder
window.demo = {
  caption(step, title, body) { $("capStep").textContent = step; $("capTitle").textContent = title; $("capBody").textContent = body ?? ""; },
  overlay(html) { $("overlayInner").innerHTML = html; $("overlay").classList.toggle("show", !!html); },
  lastEntry() {
    const e = $("log").firstElementChild;
    return e ? (e.classList.contains("err") ? "✗ " : e.classList.contains("info") ? "• " : "✓ ") + [...e.children].map((c) => c.textContent).join(" ") : "";
  },
  logCount() { return $("log").children.length; },
};
