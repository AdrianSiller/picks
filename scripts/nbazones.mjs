// NBA shot zones from ESPN play-by-play: where each team scores, and where its rivals score against it.
// Official NBA zones, from ESPN's shot location (feet; x = 0-50 across, y = from the rim toward midcourt, baseline at -5.25):
// RA = restricted area (within 4 ft), PT = rest of the paint, MR = mid-range, C3 = corner three, AB = above-the-break three.
// Finished games are cached by id (they never change), so each build only reads the new ones.
import {J, pool, ymd} from "./lib.mjs";
const SITE = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
export const ZONES = ["RA", "PT", "MR", "C3", "AB"];

export function zoneOf(text, typeText, c) {
  const t = String(text || "").toLowerCase(), ty = String(typeText || "").toLowerCase();
  if (/free throw/.test(t) || /free throw/.test(ty)) return null;
  const three = /three point|three-point|3-pt|3pt/.test(t + " " + ty);
  const ok = c && typeof c.x === "number" && typeof c.y === "number" && c.x > -3 && c.x < 53 && c.y > -7 && c.y < 60;
  if (ok) { const dx = c.x - 25, y = c.y, d = Math.hypot(dx, y);
    const txt = /foot|layup|dunk|shot|jumper|hook|tip|floater|fadeaway|bank/.test(t), is3 = txt ? three : (y < 9 && Math.abs(dx) >= 22) || d >= 23.75;
    if (is3) return y < 9 && Math.abs(dx) >= 20 ? "C3" : "AB";
    if (d <= 4) return "RA"; if (Math.abs(dx) <= 8 && y <= 13.75) return "PT"; return "MR"; }
  const m = t.match(/(\d+)-foot/), d = m ? +m[1] : null;
  if (three) return "AB"; if (d == null) return /layup|dunk|tip|alley|putback|finger roll/.test(t + " " + ty) ? "RA" : "MR";
  return d <= 4 ? "RA" : d <= 12 ? "PT" : "MR";
}

function parseGame(s) {
  const comp = (((s || {}).header || {}).competitions || [])[0]; if (!comp) return null;
  const ab = {}; for (const c of comp.competitors || []) ab[c.team.id] = c.team.abbreviation;
  const out = {}; for (const a of Object.values(ab)) out[a] = Object.fromEntries(ZONES.map(z => [z, [0, 0]]));
  let n = 0;
  for (const p of s.plays || []) {
    if (!p.shootingPlay) continue; const a = ab[p.team && p.team.id]; if (!a) continue;
    const z = zoneOf(p.text, p.type && p.type.text, p.coordinate); if (!z) continue;
    out[a][z][1]++; if (p.scoringPlay) out[a][z][0] += Number(p.scoreValue) || (z === "C3" || z === "AB" ? 3 : 2); n++;
  }
  return n > 60 ? {v: 2, d: comp.date ? comp.date.slice(0, 10) : "", t: out} : null;
}

export async function nbaZones(now, cache) {
  cache = cache || {}; const ids = [];
  for (let k = 1; k <= 24; k++) { const d = new Date(now - k * 864e5).toISOString().slice(0, 10);
    const sb = await J(`${SITE}/scoreboard?dates=${ymd(d)}`); for (const e of (sb && sb.events) || []) if (e.status && e.status.type && e.status.type.state === "post" && !(cache[e.id] && cache[e.id].v === 2)) ids.push(e.id); }
  let got = 0;
  await pool(ids.slice(0, 170), 4, async id => { const g = parseGame(await J(`${SITE}/summary?event=${id}`)); if (g) { cache[id] = g; got++; } });
  // Keep about 40 days
  const cut = new Date(now - 40 * 864e5).toISOString().slice(0, 10); for (const [id, g] of Object.entries(cache)) if (g.d && g.d < cut) delete cache[id];
  // Per team, last 10 games: points per game by zone, scored (o) and allowed (d)
  const per = {};
  for (const g of Object.values(cache).filter(g => g.v === 2).sort((a, b) => a.d < b.d ? 1 : -1)) { const teams = Object.keys(g.t); if (teams.length !== 2) continue;
    for (const [i, a] of teams.entries()) { const o = teams[1 - i], P = per[a] = per[a] || {n: 0, o: {}, d: {}, oa: {}}; if (P.n >= 10) continue; P.n++;
      for (const z of ZONES) { P.o[z] = (P.o[z] || 0) + g.t[a][z][0]; P.oa[z] = (P.oa[z] || 0) + g.t[a][z][1]; P.d[z] = (P.d[z] || 0) + g.t[o][z][0]; } } }
  const t = {}, lg = Object.fromEntries(ZONES.map(z => [z, 0])); let nt = 0;
  for (const [a, P] of Object.entries(per)) { if (P.n < 4) continue; nt++;
    t[a] = {n: P.n, o: Object.fromEntries(ZONES.map(z => [z, +(P.o[z] / P.n).toFixed(1)])), d: Object.fromEntries(ZONES.map(z => [z, +(P.d[z] / P.n).toFixed(1)])), a: Object.fromEntries(ZONES.map(z => [z, +(P.oa[z] / P.n).toFixed(1)]))};
    for (const z of ZONES) lg[z] += P.o[z] / P.n; }
  for (const z of ZONES) lg[z] = nt ? +(lg[z] / nt).toFixed(1) : 0;
  return {zones: {lg, t, at: now.toISOString()}, cache, log: {new: got, pending: Math.max(0, ids.length - 170), games: Object.keys(cache).length, teams: nt}};
}

