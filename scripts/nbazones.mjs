// NBA shot zones from ESPN play-by-play: where each team scores, and where its rivals score against it.
// Zones: R = at the rim (0-4 ft), C = short (5-14 ft), M = mid-range (15+ ft, two), T = three.
// Finished games are cached by id (they never change), so each build only reads the new ones.
import {J, pool, ymd} from "./lib.mjs";
const SITE = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
export const ZONES = ["R", "C", "M", "T"];

export function zoneOf(text, typeText) {
  const t = String(text || "").toLowerCase(), ty = String(typeText || "").toLowerCase();
  if (/free throw/.test(t) || /free throw/.test(ty)) return null;
  if (/three point|three-point|3-pt|3pt/.test(t) || /three point|3pt/.test(ty)) return "T";
  const m = t.match(/(\d+)-foot/); const d = m ? +m[1] : null;
  if (d == null) return /layup|dunk|tip|alley|putback|finger roll|hook/.test(t + " " + ty) ? "R" : "M";
  return d <= 4 ? "R" : d <= 14 ? "C" : "M";
}

function parseGame(s) {
  const comp = (((s || {}).header || {}).competitions || [])[0]; if (!comp) return null;
  const ab = {}; for (const c of comp.competitors || []) ab[c.team.id] = c.team.abbreviation;
  const out = {}; for (const a of Object.values(ab)) out[a] = Object.fromEntries(ZONES.map(z => [z, [0, 0]]));
  let n = 0;
  for (const p of s.plays || []) {
    if (!p.shootingPlay) continue; const a = ab[p.team && p.team.id]; if (!a) continue;
    const z = zoneOf(p.text, p.type && p.type.text); if (!z) continue;
    out[a][z][1]++; if (p.scoringPlay) out[a][z][0] += Number(p.scoreValue) || (z === "T" ? 3 : 2); n++;
  }
  return n > 60 ? {d: comp.date ? comp.date.slice(0, 10) : "", t: out} : null;
}

export async function nbaZones(now, cache) {
  cache = cache || {}; const ids = [];
  for (let k = 1; k <= 24; k++) { const d = new Date(now - k * 864e5).toISOString().slice(0, 10);
    const sb = await J(`${SITE}/scoreboard?dates=${ymd(d)}`); for (const e of (sb && sb.events) || []) if (e.status && e.status.type && e.status.type.state === "post" && !cache[e.id]) ids.push(e.id); }
  let got = 0;
  await pool(ids.slice(0, 90), 4, async id => { const g = parseGame(await J(`${SITE}/summary?event=${id}`)); if (g) { cache[id] = g; got++; } });
  // Keep about 40 days
  const cut = new Date(now - 40 * 864e5).toISOString().slice(0, 10); for (const [id, g] of Object.entries(cache)) if (g.d && g.d < cut) delete cache[id];
  // Per team, last 10 games: points per game by zone, scored (o) and allowed (d)
  const per = {};
  for (const g of Object.values(cache).sort((a, b) => a.d < b.d ? 1 : -1)) { const teams = Object.keys(g.t); if (teams.length !== 2) continue;
    for (const [i, a] of teams.entries()) { const o = teams[1 - i], P = per[a] = per[a] || {n: 0, o: {}, d: {}, oa: {}}; if (P.n >= 10) continue; P.n++;
      for (const z of ZONES) { P.o[z] = (P.o[z] || 0) + g.t[a][z][0]; P.oa[z] = (P.oa[z] || 0) + g.t[a][z][1]; P.d[z] = (P.d[z] || 0) + g.t[o][z][0]; } } }
  const t = {}, lg = Object.fromEntries(ZONES.map(z => [z, 0])); let nt = 0;
  for (const [a, P] of Object.entries(per)) { if (P.n < 4) continue; nt++;
    t[a] = {n: P.n, o: Object.fromEntries(ZONES.map(z => [z, +(P.o[z] / P.n).toFixed(1)])), d: Object.fromEntries(ZONES.map(z => [z, +(P.d[z] / P.n).toFixed(1)])), a: Object.fromEntries(ZONES.map(z => [z, +(P.oa[z] / P.n).toFixed(1)]))};
    for (const z of ZONES) lg[z] += P.o[z] / P.n; }
  for (const z of ZONES) lg[z] = nt ? +(lg[z] / nt).toFixed(1) : 0;
  return {zones: {lg, t, at: now.toISOString()}, cache, log: {new: got, pending: Math.max(0, ids.length - 90), games: Object.keys(cache).length, teams: nt}};
}

// Temporary (Dec 15): print a few ESPN shot coordinates with their text, to map the court before using official zones
export async function zoneSample(cache) {
  const id = Object.keys(cache || {})[0]; const s = await J(`${SITE}/summary?event=${id}`);
  return (s && s.plays || []).filter(p => p.shootingPlay && !/free throw/i.test(p.text || "")).slice(0, 30)
    .map(p => [p.coordinate && p.coordinate.x, p.coordinate && p.coordinate.y, (p.text || "").replace(/^.*?(makes|misses)/, "$1").slice(0, 38), p.team && p.team.id, p.period && p.period.number]);
}
