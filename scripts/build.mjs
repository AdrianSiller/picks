// Daily build: downloads everything, writes data/latest.json, snapshots today's picks and grades past ones.
// Usage: SGO_API_KEY=... node scripts/build.mjs   (RUN_SGO=0 reuses yesterday's SportsGameOdds prices) 
import fs from "node:fs";
import path from "node:path";
import {buildNBA} from "./nba.mjs";
import {buildNFL} from "./nfl.mjs";
import {buildSOC} from "./soc.mjs";
import {priceNFL, priceUCL} from "./sgo.mjs";
import {snapshot, grade} from "./results.mjs";
import {dloc} from "./lib.mjs";
import {botData} from "./botdata.mjs";
import {oddsApi} from "./oddsapi.mjs";
import {nbaZones} from "./nbazones.mjs";
import {nflZones} from "./nflzones.mjs";
import M from "../model.js";
import {gates} from "./gates.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const DATA = path.join(ROOT, "data");
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8")); } catch (e) { return d; } };
const write = (f, v) => { fs.mkdirSync(path.dirname(path.join(DATA, f)), {recursive: true}); fs.writeFileSync(path.join(DATA, f), JSON.stringify(v)); };
const now = new Date(), key = process.env.SGO_API_KEY;
const prev = read("latest.json", {});
// RUN_SGO: "1" always, "0" never, "auto" (default) once per Mexico City day (the free plan has a monthly limit)
const today0 = dloc(now.toISOString(), "America/Mexico_City"), mode = process.env.RUN_SGO || "auto";
const runSgo = mode === "1" || (mode === "auto" && dloc(prev.sgoAt || "2000-01-01T00:00:00Z", "America/Mexico_City") !== today0);
const t0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

async function step(name, f, fallback) {
  try { const v = await f(); log(name, "ok"); return v; } catch (e) { console.error(name, "FAILED:", e && e.stack || e); return fallback; }
}
// A failed sport keeps yesterday's data instead of blanking the page
const keep = (v, old) => v && v.games ? v : old || {asOf: now.toISOString(), games: [], cands: [], logs: {}, teams: {}};

const nba = keep(await step("NBA", () => buildNBA(now)), prev.nba);
// Shot zones (ficha del partido): cached play-by-play, only new finished games each build
{ const z = await step("NBA zonas", () => nbaZones(now, read("nba_zones_games.json", {})), null);
  if (z) { write("nba_zones_games.json", z.cache); nba.zones = z.zones; log("NBA zonas", JSON.stringify(z.log)); } else if (prev.nba && prev.nba.zones) nba.zones = prev.nba.zones; }
// Player explorer data goes to its own file (latest.json stays light)
if (nba.px) { write("nba_players.json", {asOf: now.toISOString(), games: nba.games.map(g => ({id: g.id, date: g.date, h: g.home.abbr, a: g.away.abbr})), players: nba.px}); delete nba.px; }
const nfl = keep(await step("NFL", () => buildNFL(now)), prev.nfl);
// NFL zones (ficha del partido): nflverse play-by-play, once a day
{ const old = prev.nfl && prev.nfl.pz, fresh = old && old.v === 3 && old.at && dloc(old.at, "America/Mexico_City") === dloc(now.toISOString(), "America/Mexico_City");
  if (fresh) nfl.pz = old; else { const season = now.getUTCMonth() >= 2 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    const z = await step("NFL zonas", () => nflZones(season), null); if (z) { nfl.pz = {...z, at: now.toISOString()}; log("NFL zonas", z.n, "jugadas"); } else if (old) nfl.pz = old; } }
if (nfl.px) { write("nfl_players.json", {asOf: now.toISOString(), games: nfl.games.map(g => ({id: g.id, date: g.date, h: g.home.abbr, a: g.away.abbr})), players: nfl.px}); delete nfl.px; }
const soc = keep(await step("Soccer", () => buildSOC(now)), prev.soc);
// Soccer player explorer to its own file
if (soc.px) { write("soc_players.json", {asOf: now.toISOString(), players: soc.px}); delete soc.px; }

if (runSgo && key) {
  log("SGO NFL priced", await step("SGO NFL", () => priceNFL(key, nfl), 0));
  log("SGO UCL matched", await step("SGO UCL", () => priceUCL(key, soc), 0));
} else {
  // Carry prices from the previous build when the props and lines match
  const old = new Map(((prev.nfl || {}).cands || []).filter(c => c.p).map(c => [c.aid + c.m + c.s, c]));
  // Only the price and the book's line are carried; the probability is recomputed fresh at that line
  // (carrying it would re-apply calibration and line movement on every build)
  for (const c of nfl.cands) { const o = old.get(c.aid + c.m + c.s); if (!(o && !c.p && (o.l === c.l || o.moved === c.l))) continue;
    Object.assign(c, {p: o.p, bk: o.bk, l: o.l, moved: o.moved}); const r = M.repricePr({...c, calAdj: 0, mvAdj: 0}, c.l);
    Object.assign(c, {hc: r.hc, h10: r.h10, hp: r.hp, hh: r.hh, pr0: +r.pr0.toFixed(3), pr: +r.pr.toFixed(3), imp: +(1 / c.p).toFixed(3), e: +(r.pr - 1 / c.p).toFixed(3)}); }
  const og = new Map(((prev.soc || {}).games || []).map(g => [g.id, g]));
  for (const g of soc.games) { const o = og.get(g.id); if (o) { if (o.btts) g.btts = o.btts; if (o.corn) g.corn = o.corn; } }
}

// The Odds API: Pinnacle (sharp book) is the reference price for every pick (Dec 4: picks need Pinnacle).
// Free plan, 500 credits a month: a full pass on the first build of each Mexico City day, plus one pre-game pass
// (only the leagues with a game in the next 4 hours) when the last pass is 3+ hours old and credits allow.
{ for (const [cur, old] of [[nba, prev.nba], [nfl, prev.nfl], [soc, prev.soc]]) { const og = new Map(((old || {}).games || []).map(g => [g.id, g]));
    for (const g of cur.games) { const o = og.get(g.id); if (o && o.pin) { g.pin = o.pin; g.best = o.best; g.pinAt = o.pinAt; } } }
  const oKey = process.env.ODDS_API_KEY, last = prev.oddsAt || "2000-01-01T00:00:00Z", fresh = process.env.RUN_ODDS === "1" || dloc(last, "America/Mexico_City") !== today0;
  const pre = prev.oddsPre || {}, preDone = pre.day === today0 ? pre.n : 0, left = Number(prev.oddsLeft || 500);
  const soon = g => { const t = new Date(g.date) - now; return t > 0 && t < 4 * 36e5; };
  const anySoon = [nba, nfl, soc].some(x => (x.games || []).some(soon));
  const preRun = !fresh && anySoon && preDone < 1 && left > 120 && now - new Date(last) > 3 * 36e5;
  if (oKey && (fresh || preRun)) { const r = await step("OddsAPI", () => oddsApi(oKey, {nba, nfl, soc}, now, preRun ? soon : null), null);
    if (r) { log("OddsAPI", JSON.stringify({...r, pre: preRun})); prev.oddsAtNew = now.toISOString(); prev.oddsLeftNew = r.left; if (preRun) prev.oddsPreNew = {day: today0, n: preDone + 1}; } } }

// Calibration from EVERY graded candidate of the last 30 days (not only the recommended picks: a much bigger, unbiased sample).
// Only the candidates that are realistic picks count (55%+ and with a price), raw probability vs what really hit.
const calItems = [];
for (let i = 1; i <= 30; i++) { const d = dloc(new Date(now.getTime() - i * 864e5).toISOString(), "America/Mexico_City"), s = read(`cands/${d}.json`, null);
  if (s) for (const x of s.items) if (x.res && x.p && x.pr - (x.cal || 0) >= 0.55) calItems.push({date: d, sport: x.sport, kind: x.kind, s: x.s, k: x.k, pr: x.pr, cal: x.cal || 0, hit: x.res.hit}); }
M.CALIB = M.calibrate(calItems);
// Gates: types of pick that turn themselves off / on from the log (see scripts/gates.mjs)
const G0 = gates({R: read("results.json", {days: []}), read, dloc, now, prev});
M.GATES = G0.gates;
const gateLog = (prev.gateLog || []).concat(G0.changes).slice(-40);
log("gates", Object.entries(M.GATES).filter(([, v]) => !v.on).map(([k]) => k).join(", "), "cambios:", G0.changes.map(c => c.k + (c.on ? " ON" : " OFF")).join(", "));
log("calibración", JSON.stringify(M.CALIB));
// Learn how much to trust the book vs our model from every graded prop of the last 14 days (all candidates, not only picks).
// Before Nov 4 the stored probability was the model's own (minus calibration); since then pm / mkB are stored explicitly.
const learnItems = [];
for (let i = 1; i <= 14; i++) { const d = dloc(new Date(now.getTime() - i * 864e5).toISOString(), "America/Mexico_City"), s = read(`cands/${d}.json`, null);
  if (s) for (const x of s.items) if (x.kind === "prop" && x.res && x.p) learnItems.push({sport: x.sport, hit: x.res.hit, pm: x.pm != null ? x.pm : x.pr - (x.cal || 0), mk: x.mkB != null ? x.mkB : Math.min(0.95, (1 / x.p) / 1.045)}); }
const learned = M.learnW(learnItems); M.PROP_W = {NBA: learned.NBA.w, NFL: learned.NFL.w};
log("peso de la casa aprendido", JSON.stringify(learned));
// Props: model and the book's probability (both sides' prices when we have them; otherwise the side's price minus ~4.5% commission)
for (const [sp, D] of [["NBA", nba], ["NFL", nfl]]) for (const c of D.cands) {
  if (!c.p) continue; c.sp = sp; c.pm = c.pr; c.mkB = c.mk != null ? c.mk : +Math.min(0.95, (1 / c.p) / 1.045).toFixed(3);
  c.pr = +M.blendProp(c.pm, c.mkB, sp).toFixed(3); c.e = +(c.pr - 1 / c.p).toFixed(3);
}
for (const [sp, D] of [["NBA", nba], ["NFL", nfl]]) for (const c of D.cands) {
  const a = M.calAdj(`${sp}|prop|${c.s}`); c.calAdj = a; c.pr = +Math.min(0.95, Math.max(0.05, c.pr + a)).toFixed(3); if (c.p) c.e = +(c.pr - 1 / c.p).toFixed(3);
}

// Opening lines: first line and price seen for each prop (and each soccer match); later builds compare against them
const open = read("open.json", {}), seenK = new Set();
for (const [sp, D] of [["NBA", nba], ["NFL", nfl]]) for (const c of D.cands) {
  if (!c.p) continue; const k = `${sp}|${c.g}|${c.aid}|${c.m}|${c.s}`; seenK.add(k);
  if (!open[k]) { open[k] = {l: c.l, p: c.p, at: now.toISOString()}; continue; }
  c.ol = open[k].l; c.op = open[k].p; c.mv = M.lineMove(c, c.ol, c.op);
  if (c.mv === -1) { c.mvAdj = -0.03; c.pr = +Math.max(0.05, c.pr - 0.03).toFixed(3); c.e = +(c.pr - 1 / c.p).toFixed(3); }
}
for (const g of soc.games) { const L = g.lines || {}; if (!L.mlHome) continue; const k = `SOC|${g.id}`; seenK.add(k);
  if (!open[k]) open[k] = {mlHome: L.mlHome, draw: L.draw, mlAway: L.mlAway, total: L.total, overOdds: L.overOdds, underOdds: L.underOdds, at: now.toISOString()};
  else g.open = open[k]; }
for (const k of Object.keys(open)) if (!seenK.has(k) && now - new Date(open[k].at) > 2 * 864e5) delete open[k];
write("open.json", open);

// 1 Up correction from graded results (predicted vs what happened), shrunk toward the default while there are few
{ const xs = []; for (const d of read("results.json", {days: []}).days) for (const it of d.items || []) if (it.k === "up1" && it.hit != null && it.pr) xs.push([it.raw || it.pr, it.hit]);
  if (xs.length >= 20) { const n = xs.length, off = xs.reduce((s, x) => s + x[1] - x[0], 0) / n; M.UP1OFF = +((off * n + -0.045 * 20) / (n + 20)).toFixed(3); }
  log("1 Up corrección", M.UP1OFF, xs.length); }
const latest = {generatedAt: now.toISOString(), up1Off: M.UP1OFF, calib: M.CALIB, learn: learned, gates: M.GATES, gateLog, sgoAt: runSgo && key ? now.toISOString() : prev.sgoAt, oddsAt: prev.oddsAtNew || prev.oddsAt, oddsLeft: prev.oddsLeftNew || prev.oddsLeft, oddsPre: prev.oddsPreNew || prev.oddsPre, nba, nfl, soc};
write("latest.json", latest);
log("latest.json", (JSON.stringify(latest).length / 1024).toFixed(0) + " KB", `NBA ${nba.games.length} games/${nba.cands.length} props · NFL ${nfl.games.length}/${nfl.cands.length} · soccer ${soc.games.length}`);

// Today's snapshot (overwritten by later runs of the same day) and grading of the last 10 days
// Each pick goes to the snapshot of its game's day (Mexico City), so a late run never mixes tomorrow into today
// Locks: picks already published (marked lk) for games not started keep being the pick; the model shows changes as a warning
for (let k = -1; k <= 2; k++) { const d = dloc(new Date(now.getTime() + k * 864e5).toISOString(), "America/Mexico_City"), sn = read(`snap/${d}.json`, null);
  for (const x of (sn && sn.items) || []) if (x.lk && new Date(x.d) > now && (x.kind === "soc" ? ["1x2", "dc"].includes(x.k) : x.kind === "game" && x.bet !== "tot")) M.LOCK[x.g] = {k: x.k, bet: x.bet, side: x.side}; }
const items = snapshot(latest, now), byDay = {}, looked = new Set(items.games || []);
for (const x of items) if ((x.kind === "soc" && ["1x2", "dc"].includes(x.k)) || (x.kind === "game" && x.bet !== "tot")) x.lk = 1;
for (const x of items) (byDay[dloc(x.d || now.toISOString(), "America/Mexico_City")] = byDay[dloc(x.d || now.toISOString(), "America/Mexico_City")] || []).push(x);
for (let [d, its] of Object.entries(byDay)) {
  const snap = read(`snap/${d}.json`, null);
  // Dec 16 fix: once a game has started, the pick it had stays. A line that moves after tip-off (or a late feed) must not
  // swap it (WSH @ BOS: BOS -11.5 all day, swapped to WSH +10.5 five minutes after tip).
  if (snap) its = its.filter(y => !(new Date(y.d) <= now && snap.items.some(x => x.sport === y.sport && x.g === y.g && x.kind === y.kind)));
  // Picks of games that already started stay as they were; the rest are replaced by this run's version
  const kept = snap ? snap.items.filter(x => !its.some(y => y.sport === x.sport && y.g === x.g) && !(looked.has(x.g) && new Date(x.d) > now)) : [];
  // Closing line: each pick keeps the price (and line) it had when the app first proposed it (p0, l0, t0); its p keeps being
  // refreshed until kickoff, so at grading p is ~the closing price. p0 > p = we got a better price than the close (good sign).
  const idOf = x => [x.sport, x.g, x.kind, x.m || x.k || x.bet, x.s || x.side, x.team || "", x.aid || ""].join("|");
  const prevById = new Map((snap ? snap.items : []).map(x => [idOf(x), x]));
  for (const y of its) { const x = prevById.get(idOf(y)); y.p0 = x ? (x.p0 ?? x.p) : y.p; y.l0 = x ? (x.l0 ?? x.l ?? x.line) : (y.l ?? y.line); y.t0 = x ? (x.t0 || now.toISOString()) : now.toISOString(); }
  write(`snap/${d}.json`, {date: d, items: kept.concat(its)});
}
// Days where this run had games but no pick left: still drop the stale picks of games not started
for (const f of (fs.existsSync(path.join(DATA, "snap")) ? fs.readdirSync(path.join(DATA, "snap")) : [])) { const d = f.replace(".json", ""); if (byDay[d] || d < dloc(now.toISOString(), "America/Mexico_City")) continue;
  const snap = read(`snap/${d}.json`, null); if (!snap) continue; const left = snap.items.filter(x => !(looked.has(x.g) && new Date(x.d) > now)); if (left.length !== snap.items.length) write(`snap/${d}.json`, {date: d, items: left}); }

// Every candidate (not only the picks) with its factors, graded later: this is what tells which factors really predict
const allItems = [], dayOf = iso => dloc(iso || now.toISOString(), "America/Mexico_City");
for (const [sp, D] of [["NBA", nba], ["NFL", nfl]]) {
  const G = Object.fromEntries(D.games.map(g => [g.id, g]));
  for (const c of D.cands) { const g = G[c.g]; if (!c.p || !g || new Date(g.date) < now) continue;
    allItems.push({sport: sp, kind: "prop", d: g.date, g: c.g, aid: c.aid, n: c.n, pos: c.pos, m: c.m, l: c.l, s: c.s, p: c.p, pr: c.pr, pm: c.pm, mkB: c.mkB, pr0: c.pr0, f: c.f, env: c.envAdj, vm: c.vm, us: c.us, mv: c.mv || 0, chg: c.chg || 0,
      role: c.role, hc: c.hc, h10: c.h10, hp: c.hp, a10: c.a10, min: c.min, cal: c.calAdj || 0, pass: M.fails(c, sp) ? 0 : 1}); }
  for (const g of D.games) { if (new Date(g.date) < now || !D.teams[g.home.abbr] || !D.teams[g.away.abbr]) continue;
    const m = M.gameModel(g, {...M.CFG[sp], teams: D.teams, outs: D.outs || {}});
    for (const o of m.opts) allItems.push({sport: sp, kind: "game", d: g.date, g: g.id, side: o.side, bet: o.kind, line: o.line, p: o.price, pr: o.p, mk: o.mk, pin: g.pin && g.pin.h ? 1 : 0, cal: o.cal || 0, pm: o.pm, margin: +m.margin.toFixed(1), pass: m.play && o === m.best ? 1 : 0});
    if (m.tot) for (const o of m.tot.opts) allItems.push({sport: sp, kind: "game", d: g.date, g: g.id, side: o.side, bet: "tot", line: o.line, p: o.price, pr: o.p, pm: o.side === "O" ? m.tot.pm : 1 - m.tot.pm, mk: o.side === "O" ? m.tot.mk : 1 - m.tot.mk, proj: m.tot.proj, pass: m.tot.play && o === m.tot.best ? 1 : 0});
  }
}
{ const SB = M.buildSoccer(soc), SG = Object.fromEntries(soc.games.map(g => [g.id, g]));
  for (const c of SB.cands) { const g = SG[c.g]; if (!c.p || !g || new Date(g.date) < now) continue;
    allItems.push({sport: "SOC", kind: "soc", lg: g.lg, d: g.date, g: c.g, k: c.k, side: c.side, team: c.team, aid: c.aid, line: c.line, p: c.p, pr: c.pr, cal: c.cal || 0, pm: c.pm, mk: c.mk, pin: c.k === "1x2" && g.pin && g.pin.h ? 1 : 0, gap: c.gap, pass: M.socOk(c) ? 1 : 0}); } }
const allBy = {}; for (const x of allItems) (allBy[dayOf(x.d)] = allBy[dayOf(x.d)] || []).push(x);
for (const [d, its] of Object.entries(allBy)) { const old = read(`cands/${d}.json`, null), kept = old ? old.items.filter(x => !its.some(y => y.sport === x.sport && y.g === x.g)) : [];
  write(`cands/${d}.json`, {date: d, items: kept.concat(its)}); }
for (let i = 1; i <= 4; i++) { const d = dloc(new Date(now.getTime() - i * 864e5).toISOString(), "America/Mexico_City"), s = read(`cands/${d}.json`, null);
  if (s && s.items.some(x => x.res == null)) { await step(`grade all ${d}`, () => grade(s.items)); write(`cands/${d}.json`, s); } }
log("candidatos guardados", allItems.length);

const days = [];
for (let i = 0; i < 10; i++) {
  const d = dloc(new Date(now.getTime() - i * 864e5).toISOString(), "America/Mexico_City"), s = read(`snap/${d}.json`, null);
  if (!s) continue;
  if (s.items.some(x => x.res == null)) { await step(`grade ${d}`, () => grade(s.items)); write(`snap/${d}.json`, s); }
  days.push({date: d, items: s.items.map(x => ({sport: x.sport, lg: x.lg, kind: x.kind, safe: x.safe, n: x.n, t: x.t, lbl: x.lbl, p: x.p, p0: x.p0, l0: x.l0, ln: x.l ?? x.line, g: x.g, m: x.m, s: x.s, k: x.k, side: x.side, bet: x.bet, pr: x.pr, cal: x.cal, role: x.role, mv: x.mv, hit: x.res ? x.res.hit : undefined, act: x.res ? x.res.act : undefined}))});
}
// Days graded before this pipeline existed (or whose snapshot is gone) stay in the file
const oldDays = read("results.json", {days: []}).days.filter(d => !days.some(x => x.date === d.date));
write("results.json", {updatedAt: now.toISOString(), days: days.concat(oldDays).sort((a, b) => a.date < b.date ? 1 : -1).slice(0, 30)});
await step("bot.json", () => write("bot.json", botData(latest, read("results.json", {days: []}), now, read(`snap/${dloc(now.toISOString(), "America/Mexico_City")}.json`, null))));
log("done");
