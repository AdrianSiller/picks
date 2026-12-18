import fs from "node:fs";
// Soccer: Liga MX, La Liga and Champions for the next days. Lines from DraftKings (via ESPN), team form with corners.
import {J, pool, dkLines, dloc, ymd} from "./lib.mjs";
import {fotmobXG, fotmobRows} from "./fotmob.mjs";

const SITE = "https://site.api.espn.com/apis/site/v2/sports/soccer";
const CORE = "https://sports.core.api.espn.com/v2/sports/soccer/leagues";
const LEAGUES = [["mex.1", "Liga MX"], ["esp.1", "La Liga"], ["eng.1", "Premier"], ["ger.1", "Bundesliga"], ["ita.1", "Serie A"], ["fra.1", "Ligue 1"], ["uefa.champions", "Champions"], ["uefa.europa", "Europa"], ["uefa.nations", "Nations League"], ["concacaf.nations.league", "Concacaf NL"]];
const CODE = {"mex.1": "LMX", "esp.1": "LL", "uefa.champions": "UCL", "uefa.europa": "UEL", "uefa.europa.conf": "UECL", "eng.1": "PL", "ger.1": "BUN", "ita.1": "SA", "fra.1": "L1",
  "por.1": "POR", "ned.1": "ERE", "tur.1": "TUR", "bel.1": "BEL", "aut.1": "AUT", "gre.1": "GRE", "nor.1": "NOR", "sco.1": "SCO", "den.1": "DEN", "sui.1": "SUI", "cze.1": "CZE",
  "concacaf.leagues.cup": "LC", "uefa.nations": "UNL", "concacaf.nations.league": "CNL", "esp.copa_del_rey": "CDR", "fifa.world": "WC", "uefa.euro": "EURO", "conmebol.america": "CA", "concacaf.gold": "GOLD", "concacaf.champions": "CC", "usa.1": "MLS"};
// Domestic cups, qualifiers and friendlies are often against much weaker teams: the model leaves them out
// National teams play few matches: World Cup, qualifiers, Euro, Copa América, Gold Cup and Nations League all count as real matches for them
const NATC = /^(fifa\.world|fifa\.worldq|uefa\.(nations|euro|euroq)|conmebol\.america|concacaf\.(nations|gold))/;
const klass = slug => NATC.test(slug) ? "" : /friendly/.test(slug) ? "FRI" : /qual/.test(slug) ? "QUAL" : (/^(uefa|concacaf)\./.test(slug) || /\.\d$/.test(slug)) ? "" : "CUP";
const days = (now, n) => Array.from({length: n}, (_, i) => ymd(dloc(new Date(now.getTime() + i * 864e5).toISOString(), "America/Mexico_City")));

export async function buildSOC(now = new Date(), nDays = 6) {
  const evs = []; let okBoards = 0;
  for (const [slug, lg] of LEAGUES) await pool(days(now, nDays), 3, async d => {
    const sb = await J(`${SITE}/${slug}/scoreboard?dates=${d}`); if (sb) okBoards++;
    for (const e of (sb && sb.events) || []) if (e.status.type.state === "pre" && !evs.some(x => x.e.id === e.id)) evs.push({e, slug, lg});
  });
  if (!okBoards) throw new Error("ESPN soccer scoreboards unavailable");
  const games = [], teamIds = {}, PBT = {}, TTRAW = [], XI = {}, PL = {}, WANT = new Set(), PGN = {n: 0};
  await pool(evs, 5, async ({e, slug, lg}) => {
    const c = e.competitions[0], H = c.competitors.find(x => x.homeAway === "home"), A = c.competitors.find(x => x.homeAway === "away");
    // Two clubs can share ESPN's abbreviation (Celtic and Celta are both "CEL"): the second one gets its own, so their data never mix
    for (const x of [H, A]) { const ab = x.team.abbreviation; if (teamIds[ab] && teamIds[ab] !== x.team.id) { const alt = String(x.team.shortDisplayName || x.team.displayName || ab).replace(/[^A-Za-z]/g, "").slice(0, 4).toUpperCase();
      x.team.abbreviation = !teamIds[alt] || teamIds[alt] === x.team.id ? alt : ab + "2"; } }
    const tm = x => ({abbr: x.team.abbreviation, name: x.team.displayName, logo: x.team.logo || "", record: (x.records && x.records[0] && x.records[0].summary) || ""});
    teamIds[H.team.abbreviation] = H.team.id; teamIds[A.team.abbreviation] = A.team.id;
    const base = `${CORE}/${slug}/events/${e.id}/competitions/${e.id}/odds`;
    const [o, pb] = await Promise.all([J(base + "?lang=en&region=us"), J(base + "/100/propBets?lang=en&region=us&limit=1000")]);
    // DraftKings side markets (price in current.over.decimal): both teams score, double chance, 1st half result, corners
    const items = (pb && pb.items) || [], of = n => items.filter(i => i.type && i.type.name === n), pr = i => i && i.current && i.current.over ? +i.current.over.decimal : null;
    const tid = i => ((i.team && i.team.$ref) || "").match(/teams\/(\d+)/)?.[1];
    const lines = dkLines(o) || {}, g = {id: e.id, lg, slug, date: e.date, venue: c.venue && c.venue.fullName, home: tm(H), away: tm(A), lines, cl: [], btts: null};
    const bt = of("Both Teams To Score"); if (bt.length >= 2 && pr(bt[0]) && pr(bt[1])) g.btts = [pr(bt[0]), pr(bt[1])];
    for (const i of of("Double Chance")) { const t = tid(i); if (t === H.team.id) lines.dc1 = pr(i); else if (t === A.team.id) lines.dc2 = pr(i); }
    const h1 = {}; for (const i of of("1st Half Moneyline")) { const t = tid(i); h1[t === H.team.id ? "h" : t === A.team.id ? "a" : "d"] = pr(i); }
    if (h1.h && h1.d && h1.a) g.h1 = h1;
    // Corners: over ladder then under ladder; main line = the one with the most even prices
    const co = of("Total Corners").map(i => ({l: i.current && i.current.target ? +i.current.target.value : null, p: pr(i)})).filter(x => x.l != null);
    const half = Math.floor(co.length / 2), lad = {};
    co.forEach((x, k) => { (lad[x.l] = lad[x.l] || {})[k < half ? "over" : "under"] = x.p; });
    g.cl = Object.keys(lad).map(Number).sort((a, b) => a - b);
    const main = g.cl.filter(l => lad[l].over && lad[l].under).sort((a, b) => Math.abs(lad[a].over - lad[a].under) - Math.abs(lad[b].over - lad[b].under))[0];
    if (main != null) g.corn = {line: main, over: lad[main].over, under: lad[main].under};
    // Goals per team: each team has an over ladder and an under ladder; the over one gets pricier as the line goes up
    for (const [side, T] of [["H", H], ["A", A]]) {
      const its = of("Team Total Goals").filter(i => tid(i) === T.team.id).map(i => ({l: i.current && i.current.target ? +i.current.target.value : null, p: pr(i)})).filter(x => x.l != null && x.p);
      const seen = {}, s1 = [], s2 = []; for (const x of its) { (seen[x.l] ? s2 : s1).push(x); seen[x.l] = 1; }
      const rising = s => s.length < 2 || s[s.length - 1].p > s[0].p === s[s.length - 1].l > s[0].l;
      const [ov, un] = rising(s1) ? [s1, s2] : [s2, s1], lad = {};
      ov.forEach(x => (lad[x.l] = lad[x.l] || {}).over = x.p); un.forEach(x => (lad[x.l] = lad[x.l] || {}).under = x.p);
      const ls = Object.keys(lad).map(Number).filter(l => lad[l].over && lad[l].under);
      if (ls.length) { g.tt = g.tt || {}; g.tt[side] = {lines: ls.sort((a, b) => a - b).map(l => [l, lad[l].over, lad[l].under])}; }
      if (!TTRAW.length && its.length) TTRAW.push({g: e.id, side, its});
    }
    // Corners per team (first price of each team's line = over, second = under)
    for (const [side, T] of [["H", H], ["A", A]]) { const it = of("Team Total Corners").filter(i => tid(i) === T.team.id && i.current && i.current.target);
      if (it.length >= 2 && pr(it[0]) && pr(it[1]) && it[0].current.target.value === it[1].current.target.value) (g.tc = g.tc || {})[side] = {line: +it[0].current.target.value, over: pr(it[0]), under: pr(it[1])}; }
    // Players' shots on target: "1+" and "2+" prices
    g.psot = of("Shots on Target Milestones").map(i => ({aid: (((i.athlete || {}).$ref || "").match(/athletes\/(\d+)/) || [])[1], t: i.current && i.current.target ? +i.current.target.value : null, p: pr(i)}))
      .filter(x => x.aid && (x.t === 1 || x.t === 2) && x.p && x.p >= 1.05 && x.p <= 5);
    for (const x of g.psot) WANT.add(x.aid);
    // Players' total shots: "1+" to "4+" prices
    g.pshot = of("Shots Milestones").map(i => ({aid: (((i.athlete || {}).$ref || "").match(/athletes\/(\d+)/) || [])[1], t: i.current && i.current.target ? +i.current.target.value : null, p: pr(i)}))
      .filter(x => x.aid && x.t >= 1 && x.t <= 4 && x.p && x.p >= 1.1 && x.p <= 5);
    for (const x of g.pshot) WANT.add(x.aid);
    // Anytime goalscorer prices
    g.pgoal = of("Anytime Goalscorer").map(i => ({aid: (((i.athlete || {}).$ref || "").match(/athletes\/(\d+)/) || [])[1], p: pr(i)})).filter(x => x.aid && x.p && x.p >= 1.1 && x.p <= 6);
    for (const x of g.pgoal) WANT.add(x.aid);
    PGN.n += of("Anytime Goalscorer").length;
    // Inventory of the side markets the book publishes (to know what else can be priced)
    for (const i of items) { const n = (i.type && i.type.name) || "?"; PBT[n] = PBT[n] || {n: 0, ex: null}; PBT[n].n++; if (!PBT[n].ex) PBT[n].ex = {team: tid(i) === H.team.id ? "H" : tid(i) === A.team.id ? "A" : tid(i) || null, ath: !!i.athlete, t: i.current && i.current.target ? i.current.target.value : null, p: pr(i), u: i.current && i.current.under ? +i.current.under.decimal : null}; }
    games.push(g);
  });
  games.sort((a, b) => a.date < b.date ? -1 : 1);

  // Each team's last 12 competitive matches in any competition, with corners from the box score
  const teams = {};
  await pool(Object.entries(teamIds), 4, async ([ab, id]) => {
    let s = await J(`${SITE}/all/teams/${id}/schedule`);
    // ESPN's "all" schedule comes back empty for some clubs (Bayern, Dec 2026): ask the league of their match instead
    if (!((s && s.events) || []).some(e => e.competitions[0].status.type.completed)) { const g0 = games.find(g => g.home.abbr === ab || g.away.abbr === ab);
      if (g0) { const s2 = await J(`${SITE}/${g0.slug}/teams/${id}/schedule`); if (s2 && (s2.events || []).length) s = s2; } }
    const done = ((s && s.events) || []).filter(e => e.competitions[0].status.type.completed && klass((e.league && e.league.slug) || "") !== "FRI")
      .sort((a, b) => a.date < b.date ? 1 : -1).slice(0, 12);
    teams[ab] = (await pool(done, 4, async e => {
      const c = e.competitions[0], me = c.competitors.find(x => x.team.id === id) || c.competitors.find(x => x.team.abbreviation === ab), op = c.competitors.find(x => x !== me);
      if (!me || !op) return null;
      const sc = x => Number(x.score && x.score.value != null ? x.score.value : x.score);
      const sm = await J(`${SITE}/all/summary?event=${e.id}`);
      const stat = (t, name) => { const T = ((sm && sm.boxscore && sm.boxscore.teams) || []).find(x => x.team.id === t.team.id); const st = T && (T.statistics || []).find(x => x.name === name); return st && st.displayValue !== "" ? parseFloat(st.displayValue) : null; };
      const corn = t => stat(t, "wonCorners");
      const slug = (e.league && e.league.slug) || "";
      // Who started (to know each team's usual eleven)
      const ros = ((sm && sm.rosters) || []).find(r => r.team && r.team.id === me.team.id);
      const xi = ros ? (ros.roster || []).filter(p => p.starter && p.athlete).map(p => [p.athlete.id, p.athlete.shortName || p.athlete.displayName]) : [];
      // Each player's shots in this match (for shots-on-target props)
      if (ros) for (const p of ros.roster || []) { if (!p.athlete || !p.stats) continue; const v = n => { const s = p.stats.find(x => x.name === n); return s ? +s.value || 0 : 0; };
        if (!v("appearances") && !p.starter) continue;
        const q = PL[p.athlete.id] = PL[p.athlete.id] || {n: p.athlete.shortName || p.athlete.displayName, t: ab, rows: []};
        q.rows.push([e.date, v("shotsOnTarget"), v("totalShots"), p.starter ? 1 : 0, v("totalGoals"), v("goalAssists"), klass(slug)]); }
      if (xi.length >= 10) (XI[ab] = XI[ab] || []).push({d: e.date, cls: klass(slug), xi});
      return [dloc(e.date).slice(5), CODE[slug] || ((e.league && e.league.abbreviation) || "?").slice(0, 5), op.team.abbreviation, me.homeAway === "home" ? "h" : "a", sc(me), sc(op), corn(me), corn(op), klass(slug),
        // How it plays: shots, shots on target and possession, for and against (indexes 9-13)
        stat(me, "totalShots"), stat(me, "shotsOnTarget"), stat(me, "possessionPct"), stat(op, "totalShots"), stat(op, "shotsOnTarget")];
    })).filter(Boolean);
    // Debug (Dec 18): a team with no rows (Bayern had none for days) prints what ESPN sent, to find why
    if (teams[ab].length < 3) { const ev = (s && s.events) || []; console.log("SOC pocos partidos:", ab, id, "eventos", ev.length, "terminados", done.length, JSON.stringify(ev.slice(0, 2).map(e => [e.date, e.league && e.league.slug, (e.competitions[0].competitors || []).map(x => x.team.id + ":" + x.team.abbreviation), e.competitions[0].status.type.completed]))); }
  });
  // Usual eleven: players who started at least 3 of the team's last 5 league / continental matches
  const meta = {};
  for (const [ab, list] of Object.entries(XI)) {
    const last5 = list.filter(x => x.cls !== "CUP").sort((a, b) => a.d < b.d ? 1 : -1).slice(0, 5), cnt = {};
    for (const m of last5) for (const [id, nm] of m.xi) (cnt[id] = cnt[id] || {nm, n: 0}).n++;
    // Starts in the last 10 matches of any kind (cups too): who is a real squad option and not just a kid getting minutes
    const s10 = {}; for (const m of list.slice().sort((a, b) => a.d < b.d ? 1 : -1).slice(0, 10)) for (const [id] of m.xi) s10[id] = (s10[id] || 0) + 1;
    if (last5.length >= 3) meta[ab] = {s10, reg: Object.entries(cnt).filter(([, v]) => v.n >= 3).sort((a, b) => b[1].n - a[1].n).map(([id, v]) => [id, v.nm, v.n]), of: last5.length};
  }
  // Confirmed lineups (out ~1 h before): games starting within 90 minutes get their eleven compared with the usual one
  await pool(games.filter(g => new Date(g.date) - now < 90 * 6e4 && new Date(g.date) > now), 4, async g => {
    const s = await J(`${SITE}/${g.slug}/summary?event=${g.id}`), ros = (s && s.rosters) || [];
    if (ros.length !== 2 || !ros.every(r => (r.roster || []).some(p => p.starter))) return;
    g.xi = {};
    for (const [k, T] of [["h", g.home], ["a", g.away]]) {
      const r = ros.find(x => x.homeAway === (k === "h" ? "home" : "away")), m = meta[T.abbr]; if (!r || !m) continue;
      const ids = new Set((r.roster || []).filter(p => p.starter && p.athlete).map(p => String(p.athlete.id)));
      // Who comes in for them: a player who already started 3+ of the last 10 is squad depth (Güler for Diomande), not a weaker team
      const regIds = new Set(m.reg.map(x => String(x[0]))), inn = (r.roster || []).filter(p => p.starter && p.athlete && !regIds.has(String(p.athlete.id))).map(p => [p.athlete.shortName || p.athlete.displayName, (m.s10 || {})[p.athlete.id] || 0]);
      g.xi[k] = {miss: m.reg.filter(([id]) => !ids.has(String(id))).map(x => x[1]), inn, depth: inn.filter(x => x[1] >= 3).length};
    }
  });
  // Champions within a few days of a league match: rotation before it, fatigue after it
  const yr = now.getUTCFullYear(), full = md => { const d = new Date(`${yr}-${md}T12:00:00Z`); return d - now > 60 * 864e5 ? new Date(`${yr - 1}-${md}T12:00:00Z`) : d; };
  for (const g of games.filter(g => g.lg !== "Champions" && g.lg !== "Europa")) {
    const gd = new Date(g.date), rot = {};
    for (const side of ["home", "away"]) {
      const ab = g[side].abbr, next = games.find(x => (x.lg === "Champions" || x.lg === "Europa") && (x.home.abbr === ab || x.away.abbr === ab) && new Date(x.date) > gd);
      const dn = next ? (new Date(next.date) - gd) / 864e5 : 99;
      const prev = (teams[ab] || []).find(r => r[1] === "UCL"), dp = prev ? (gd - full(prev[0])) / 864e5 : 99;
      if (dn <= 4) rot[side[0]] = {next: Math.round(dn)}; else if (dp >= 0 && dp <= 3.5) rot[side[0]] = {prev: Math.round(dp)};
    }
    if (rot.h || rot.a) g.rot = rot;
  }
  // Shot logs only for players with a shots-on-target price, last 10 league / continental matches, newest first
  const players = {}; for (const id of WANT) { const q = PL[id]; if (!q) continue; const rows = q.rows.filter(r => r[6] !== "CUP").sort((a, b) => a[0] < b[0] ? 1 : -1).slice(0, 10).map(r => r.slice(0, 6)); if (rows.length >= 5 && rows.filter(r => r[3]).length >= Math.max(4, Math.ceil(rows.length * 0.6))) players[id] = {n: q.n, t: q.t, rows}; }
  // Teams with little history in ESPN (leagues it does not cover): their recent results from FotMob instead
  try { const thin = {}; for (const g of games) for (const T of [g.home, g.away]) if (((teams[T.abbr] || []).filter(r => r && !["CUP", "QUAL", "FRI"].includes(r[8]))).length < 6) thin[T.abbr] = T.name;
    if (Object.keys(thin).length) { const fm = await fotmobRows(thin); for (const [ab, v] of Object.entries(fm)) if (v.rows.filter(r => !["CUP", "QUAL", "FRI"].includes(r[8])).length > ((teams[ab] || []).filter(r => r && !r[8]).length)) teams[ab] = v.rows;
      console.log("fotmob historial:", Object.keys(fm).length, "de", Object.keys(thin).length, "equipos con poco historial:", Object.entries(fm).map(([a, v]) => a + "=" + v.n).join(", ")); } } catch (e) { console.log("fotmob historial falló", e.message); }
  // Season xG and xG conceded per match (FotMob); a failure only leaves the model on goals
  let xg = {}; try { const names = {}; for (const g of games) { names[g.home.abbr] = g.home.name; names[g.away.abbr] = g.away.name; } const r = await fotmobXG(names); xg = r.teams; console.log("fotmob xG:", Object.keys(xg).length, "de", Object.keys(names).length, "equipos"); } catch (e) { console.log("fotmob falló", e.message); }
  // FotMob match-by-match (data/fm, filled by its own hourly job): xG of the last 10 league / continental matches replaces the season one
  try { const rd = f => JSON.parse(fs.readFileSync(new URL(`../data/fm/${f}`, import.meta.url), "utf8")), C = rd("cache.json").m, MP = rd("teams.json"); let n = 0;
    for (const [ab, t] of Object.entries(MP)) { const ms = (t.ms || []).map(id => C[id]).filter(m => m && m.xg && m.xg[0] != null && !/cup|pokal|copa|coupe|coppa|beker|ta[cç]a|kupa|puchar/i.test(m.comp)).slice(0, 10); if (ms.length < 4) continue;
      const side = m => m.h === t.id ? 0 : 1, av = f => +(ms.reduce((s, m) => s + f(m), 0) / ms.length).toFixed(2);
      xg[ab] = {...(xg[ab] || {}), n: t.n, p: ms.length, src: "10", xg: av(m => m.xg[side(m)]), xga: av(m => m.xg[1 - side(m)]), gf: av(m => m.sc[side(m)]), ga: av(m => m.sc[1 - side(m)]),
        sh: av(m => m.sh[side(m)] || 0), sot: av(m => m.sot[side(m)] || 0), pos: av(m => m.pos[side(m)] || 50), bc: av(m => m.bc[side(m)] || 0)}; n++; }
    console.log("fotmob partido a partido:", n, "equipos con xG de sus últimos partidos"); } catch (e) { console.log("fotmob caché no disponible:", e.message); }
  // Player explorer (app "Jugadores" soccer): everyone who played in the teams' recent league / continental matches.
  // row: [date, shots on target, shots, started, goals, assists], newest first
  const px = {}; for (const [id, q] of Object.entries(PL)) { const rows = q.rows.filter(r => r[6] !== "CUP").sort((a, b) => a[0] < b[0] ? 1 : -1).slice(0, 15).map(r => [String(dloc(r[0])).slice(0, 10)].concat(r.slice(1, 6))); if (rows.length >= 3) px[id] = {n: q.n, t: q.t, r: rows}; }
  return {asOf: now.toISOString(), games, teams, meta, players, xg, px, pgRaw: PGN.n, pbt: Object.fromEntries(Object.entries(PBT).map(([k, v]) => [k, v.n]))};
}
