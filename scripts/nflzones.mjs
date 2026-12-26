// NFL: where each offense gains yards and where each defense gives them up, from nflverse play-by-play (open data, GitHub).
// Zones (from the offense's view): pass short (<15 air yards) / deep x left / middle / right, and runs left / middle / right.
// Last 8 games per team. Rebuilt at most once a day (the file is ~15 MB).
import zlib from "node:zlib";
export const NZ = ["DL", "DM", "DR", "SL", "SM", "SR", "RL", "RM", "RR"];
const TEAM = {LA: "LAR", WAS: "WSH"}; // nflverse -> ESPN
const ab = t => TEAM[t] || t;

function* csvRows(txt) { // RFC 4180-ish: quotes, doubled quotes, commas and newlines inside quotes
  let row = [], f = "", q = false;
  for (let i = 0; i < txt.length; i++) { const c = txt[i];
    if (q) { if (c === '"') { if (txt[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') q = true; else if (c === ",") { row.push(f); f = ""; } else if (c === "\n") { row.push(f); f = ""; yield row; row = []; } else if (c !== "\r") f += c; }
  if (f || row.length) { row.push(f); yield row; }
}

export async function nflZones(season) {
  const r = await fetch(`https://github.com/nflverse/nflverse-data/releases/download/pbp/play_by_play_${season}.csv.gz`); if (!r.ok) throw new Error("nflverse pbp " + r.status);
  const txt = zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString("utf8"); const it = csvRows(txt), H = it.next().value, ix = Object.fromEntries(H.map((h, i) => [h, i]));
  const col = (row, k) => row[ix[k]];
  const plays = [];
  for (const row of it) { if (row.length < 50) continue; const pt = col(row, "play_type"); if (pt !== "pass" && pt !== "run") continue;
    if (col(row, "two_point_attempt") === "1" || col(row, "season_type") !== "REG" && col(row, "season_type") !== "POST") continue;
    let z = null, pid = "", pn = "";
    if (pt === "pass") { const l = col(row, "pass_location"), d = col(row, "pass_length"); if (!l || !d) continue; z = (d === "deep" ? "D" : "S") + l[0].toUpperCase(); pid = col(row, "receiver_player_id"); pn = col(row, "receiver_player_name"); }
    else { if (col(row, "qb_scramble") === "1") continue; const l = col(row, "run_location"); if (!l) continue; z = "R" + l[0].toUpperCase(); pid = col(row, "rusher_player_id"); pn = col(row, "rusher_player_name"); }
    plays.push({g: col(row, "game_id"), o: ab(col(row, "posteam")), d: ab(col(row, "defteam")), z, y: Number(col(row, "yards_gained")) || 0, pid, pn, c: pt === "pass" ? col(row, "complete_pass") === "1" : true}); }
  // Last 8 games per team (game ids sort by date: 2026_14_...)
  const gamesOf = {}; for (const p of plays) for (const t of [p.o, p.d]) (gamesOf[t] = gamesOf[t] || new Set()).add(p.g);
  const keep = {}; for (const [t, s] of Object.entries(gamesOf)) keep[t] = new Set([...s].sort().slice(-8));
  const off = {}, def = {}, pl = {}, lgN = {}, lgY = {};
  const add = (m, t, z, y) => { const a = m[t] = m[t] || {}; const b = a[z] = a[z] || [0, 0]; b[0]++; b[1] += y; };
  for (const p of plays) {
    if (keep[p.o] && keep[p.o].has(p.g)) { add(off, p.o, p.z, p.y); lgN[p.z] = (lgN[p.z] || 0) + 1; lgY[p.z] = (lgY[p.z] || 0) + p.y;
      if (p.pid) { const q = pl[p.pid] = pl[p.pid] || {n: p.pn, t: p.o, z: {}}; q.t = p.o; if (!q.last || p.g > q.last) q.last = p.g; const b = q.z[p.z] = q.z[p.z] || [0, 0, 0]; b[0]++; b[1] += p.y; if (p.c) b[2]++; } }
    if (keep[p.d] && keep[p.d].has(p.g)) add(def, p.d, p.z, p.y); }
  const lg = {}; let totN = 0; for (const z of NZ) totN += lgN[z] || 0;
  for (const z of NZ) lg[z] = {ypp: +((lgY[z] || 0) / (lgN[z] || 1)).toFixed(2), share: +((lgN[z] || 0) / (totN || 1)).toFixed(3)};
  const t = {};
  for (const team of Object.keys(off)) { const g = keep[team].size, O = off[team], D = def[team] || {}, on = NZ.reduce((s, z) => s + ((O[z] || [0])[0]), 0) || 1;
    t[team] = {g, o: Object.fromEntries(NZ.map(z => { const b = O[z] || [0, 0]; return [z, [+(b[0] / g).toFixed(1), +(b[1] / g).toFixed(1), +(b[1] / (b[0] || 1)).toFixed(2), +(b[0] / on).toFixed(3)]]; })),
      d: Object.fromEntries(NZ.map(z => { const b = D[z] || [0, 0]; return [z, [+(b[0] / g).toFixed(1), +(b[1] / g).toFixed(1), +(b[1] / (b[0] || 1)).toFixed(2)]]; }))}; }
  // Players: per zone, targets (or carries) and yards per team game; top 12 per team by total yards
  const p = {};
  // Dec 26: players who did not touch the ball in their team's last 2 games are out (injured reserve, season over, benched)
  const recent = {}; for (const [t, s] of Object.entries(keep)) recent[t] = new Set([...s].sort().slice(-2));
  for (const q of Object.values(pl)) { if (!recent[q.t] || !recent[q.t].has(q.last)) continue; const g = (keep[q.t] || {size: 8}).size, tot = Object.values(q.z).reduce((s, b) => s + b[1], 0); if (tot < 20) continue;
    // per zone: [targets (or carries) per game, yards per game, catches per game]
    (p[q.t] = p[q.t] || []).push([q.n, Object.fromEntries(Object.entries(q.z).map(([z, b]) => [z, [+(b[0] / g).toFixed(1), +(b[1] / g).toFixed(1), +(b[2] / g).toFixed(1)]])), tot]); }
  for (const k of Object.keys(p)) p[k] = p[k].sort((a, b) => b[2] - a[2]).slice(0, 16).map(x => x.slice(0, 2));
  return {v: 3, lg, t, p, n: plays.length};
}
