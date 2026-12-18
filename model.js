// Shared math for the page (window.M) and the daily build (require("./model.js")).
// Keep it free of DOM and network code.
(function (root) {
  const M = {};
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  M.clamp = clamp;
  M.CAL = 0.8;
  M.phi = z => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };

  /* ---------- player props ---------- */
  // Hit rates shrunk toward 50% (+2.5 hits in 5 phantom games), weighted 40% season / 30% last 10 / 30% last season
  const sh = ([h, n]) => (h + 2.5) / (n + 5);
  const hitOf = (side, line, v) => side === "atd" ? v >= 1 : side === "over" ? v > line : v < line;
  // vc: this season's values (newest first), vp: last season's, vo: values against this opponent
  M.hitStats = (vc, vp, vo, line, side, vx) => {
    const cnt = a => [a.filter(v => hitOf(side, line, v)).length, a.length];
    const hc = cnt(vc), h10 = cnt(vc.concat(vp).slice(0, 10)), hp = cnt(vp), hh = cnt(vo || []);
    // Role change: if this season's average is 20%+ away from last season's (4+ games), this season and the recent
    // games weigh much more and last season much less (e.g. a guard rebounding more since the starting center went down)
    const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0, mc = mean(vc), mp = mean(vp);
    const changed = vc.length >= 4 && vp.length >= 10 && mp > 0 && Math.abs(mc - mp) / mp >= 0.2;
    const raw0 = !hp[1] ? 0.55 * sh(hc) + 0.45 * sh(h10) : changed ? 0.6 * sh(hc) + 0.25 * sh(h10) + 0.15 * sh(hp) : 0.4 * sh(hc) + 0.3 * sh(h10) + 0.3 * sh(hp);
    // Today's context: his games this season without the same teammates who are out today weigh 35% when there are 3+
    const hx = vx && vx.length >= 3 ? cnt(vx) : null, raw = hx ? 0.65 * raw0 + 0.35 * sh(hx) : raw0;
    // Calibration: the first graded days showed hit rates about 20% too optimistic (picks at ~68% hit ~60%)
    const pr = 0.5 + (raw - 0.5) * M.CAL;
    return {hc, h10, hp, hh, hx, pr0: pr, chg: changed ? +(mc / mp - 1).toFixed(2) : 0};
  };
  // Opponent-by-position factor f (1 = average) moves the probability up to 6 points
  M.withDef = (pr0, side, f) => clamp(pr0 + (side === "under" ? -1 : 1) * ((f || 1) - 1) * 0.3, 0.05, 0.95);
  M.defFactor = (raw, n, k) => raw == null ? 1 : clamp(1 + (raw - 1) * n / (n + k), 0.8, 1.2);
  // Recompute a prop at a new line (used by the Refresh button)
  M.repricePr = (c, line) => { const s = M.hitStats(c.vc || [], c.vp || [], c.vo || [], line, c.s, c.vx), pm = clamp(M.withDef(s.pr0, c.s, c.f) + (c.envAdj || 0) + (c.wadj || 0), 0.05, 0.95);
    return {...s, pm, pr: clamp((c.mkB != null ? M.blendProp(pm, c.mkB, c.sp) : pm) + (c.mvAdj || 0) + (c.calAdj || 0), 0.05, 0.95)}; };
  // Props lean on the book too: 50% our model, 50% the book's probability without its commission (it holds back the model's
  // extremes: the most "certain" props were the ones that failed most when the model went alone)
  // How much to trust the book vs our model is learned from graded props (see M.learnW); 0.5 until there is data
  M.PROP_W = {NBA: 0.5, NFL: 0.5};
  const pw = sp => typeof M.PROP_W === "number" ? M.PROP_W : (M.PROP_W[sp] != null ? M.PROP_W[sp] : 0.5);
  M.blendProp = (pm, mk, sp) => mk == null ? pm : clamp((1 - pw(sp)) * pm + pw(sp) * mk, 0.05, 0.95);
  // The weight that best predicted the graded props (lowest squared error), leaning to 0.5 with little data (half weight at 300 props)
  M.learnW = items => { const out = {};
    for (const sp of ["NBA", "NFL"]) { const P = items.filter(x => x.sport === sp && x.pm != null && x.mk != null && (x.hit === 0 || x.hit === 1)); if (P.length < 20) { out[sp] = {w: 0.5, n: P.length}; continue; }
      let best = null; for (let w = 0.1; w <= 0.95; w += 0.05) { const b = P.reduce((s, x) => s + ((1 - w) * x.pm + w * x.mk - x.hit) ** 2, 0) / P.length; if (!best || b < best.b) best = {w, b}; }
      const k = P.length / (P.length + 300); out[sp] = {w: +(0.5 + (best.w - 0.5) * k).toFixed(2), raw: +best.w.toFixed(2), n: P.length}; }
    return out; };
  // Line movement since we first saw the prop: harder line (or our price drifting 3+ points) = the book knows something
  M.lineMove = (c, ol, op) => { const dl = (c.l - ol) * (c.s === "over" ? 1 : -1), dimp = op && c.p ? 1 / op - 1 / c.p : 0;
    return dl > 0 || (dl === 0 && dimp >= 0.03) ? -1 : dl < 0 || (dl === 0 && dimp <= -0.03) ? 1 : 0; };
  // Game environment: a high total (explosive game) helps overs, a low one (defensive game) helps unders.
  // env = how far the game's total is from the league average, as a fraction; moves the pick up to 4 points.
  M.envTag = env => env >= 0.03 ? "ofensivo" : env <= -0.03 ? "defensivo" : "normal";
  M.envAdj = (env, side, k) => clamp(env * k, -0.04, 0.04) * (side === "under" ? -1 : 1);

  // Overs from players with a small or unstable role depend on getting volume
  M.lowRole = (c, sport) => c.s === "over" && (sport === "NBA" ? c.min < 24 :
    (c.pos === "RB" && (c.cr || 0) < 10 && ["CAR", "RUSHYDS", "RRY"].includes(c.m)) || (["WR", "TE"].includes(c.pos) && (c.tg || 0) < 4 && ["REC", "RECYDS"].includes(c.m)));
  // Margin over the line with the median of the last 10 (one huge night does not inflate it)
  M.score = (c, sport) => { const typ = c.md10 != null ? c.md10 : c.a10, marg = c.m === "ATD" || typ == null ? 0 : (c.s === "over" ? 1 : -1) * (typ - c.l) / Math.max(c.l, 1);
    // When our raw model sits far above the book (10+ points) those props have hit much less: they rank lower, not excluded
    const far = c.pm != null && c.mkB != null ? Math.max(0, c.pm - c.mkB - 0.08) : 0;
    return c.pr * 0.8 + clamp(marg, -0.2, 0.4) * 0.5 - far * 1.5 - (c.sm ? 0.06 : 0) - (c.q ? 0.04 : 0) - (M.lowRole(c, sport) ? 0.05 : 0) - (c.b2b && c.s === "over" ? 0.02 : 0); };
  M.CFG = {NBA: {sp: "NBA", perPlayer: 1, minPr: 0.62, hca: 2.5, sd: 12.5, prevW: 0.6, prevK: 10}, NFL: {sp: "NFL", perPlayer: 1, minPr: 0.62, hca: 1.5, sd: 12, prevW: 0.5, prevK: 6}};
  // Why a prop doesn't qualify (same filters for the top 10 and for each game's list); "" = it qualifies
  // Gates: each type of pick (e.g. NBA 3PM under, soccer player shots, NFL props) turns itself off and back on from the log.
  // Computed every build (scripts/gates.mjs) and shipped in latest.json; here only the lookup.
  M.GATES = {};
  // Dec 4: Pinnacle decides. A pick needs Pinnacle's price for that exact market and a price at least as good as Pinnacle's
  // fair (no-vig) price; our model only filters (it must not be clearly against). Markets without Pinnacle are not picks.
  // Why: Nov 5 - Dec 4, 658 picks at -8%; keeping only the ones where our model saw value was still -9% (our model is not
  // sharper than the market), and the closing line value was ~0 everywhere.
  M.PIN = true;
  // Our price source (DraftKings via ESPN) almost never beats Pinnacle's fair price, Stake can: so a pick is a market with
  // Pinnacle's price (the usual books only as a sanity check: 90%+ of fair), and the app tells you the minimum Stake must
  // pay (Pinnacle fair + 2%). The bet only exists if Stake pays that.
  M.PIN_MIN = 0.9; M.PIN_PAY = 1.02;
  // Dec 14, simple mode (what Marcelo wants): one pick per match, the most likely outcome by the market's own no-vig
  // probability (Pinnacle when we have it, DraftKings otherwise) among prices of 1.25+ (1.30 in NBA / NFL). No price
  // rules to check by hand. It predicts as well as the market does; it does not promise to beat it. 1 Up is out (its
  // formula said 80% and hit 66% in Dec 5-13).
  M.SIMPLE = true;
  // Dec 18: a pick, once published, stays (M.LOCK, filled from the day's snapshot). If the market later prefers something
  // else (lineups, injuries), the pick is kept and the change is shown as a warning (.alt), never swapped silently.
  M.LOCK = {};
  // Dec 18: 1 Up is back as an extra option (never the main pick). Its probability comes from the goals the market implies,
  // corrected by how 1 Ups really did (M.UP1OFF, learned from graded results: Nov 5 - Dec 13 the formula said 79%, hit 74.5%).
  // The price is not published anywhere, so the app shows the minimum Stake should pay instead.
  M.UP1OFF = -0.045;
  M.up1Of = gi => { if (!gi || !gi.mkL || (gi.H && gi.A && Math.min(gi.H.n, gi.A.n) < 6)) return null; let u = null;
    for (const sd of ["H", "A"]) { const raw = sd === "H" ? M.everAhead(gi.mkL.h, gi.mkL.a, 1) : M.everAhead(gi.mkL.a, gi.mkL.h, 1), pm = sd === "H" ? M.everAhead(gi.lh, gi.la, 1) : M.everAhead(gi.la, gi.lh, 1);
      const pr = Math.min(0.95, raw + M.UP1OFF); if (pr >= 0.60 && pm >= raw - 0.10 && (!u || pr > u.pr)) u = {side: sd, pr: +pr.toFixed(3), raw: +raw.toFixed(3)}; }
    return u; };
  // Soccer team goals split by side: unders held +3% in both halves of the log, "team scores" (overs) lost (Nov 23 review)
  M.socGK = c => c.k === "tt" ? `SOC|tt|${c.side}` : `SOC|${c.k}`;
  M.gateKey = (c, sport) => sport === "SOC" ? M.socGK(c) : c.kind === "game" || c.bet ? `${sport}|game|${c.bet || c.kind}` : sport === "NFL" ? "NFL|prop" : `${sport}|${c.m}|${c.s}`;
  M.gateOn = k => !(M.GATES[k] && M.GATES[k].on === false);
  M.fails = (c, sport) => { const cfg = M.CFG[sport]; if (M.PIN) return "sin precio de Pinnacle para comparar";
    const gk = M.gateKey(c, sport); if (!M.gateOn(gk)) return `en pausa: ${M.GATES[gk].why || "va perdiendo en el registro"}`;
    // NBA: when our model sees 10+ points more than the book, the book is usually right (Nov 2026 log: 46-50% hit, -8% to -18%)
    // Nov 19: the only NBA subset that held up in both halves of the log (Nov 4-11 and Nov 11-18) is the props where the book sees it
    // at least as likely as our model (unders: +10% and +4%). When our model sees more than the book, it was -5% to -20%.
    if (sport === "NBA" && c.pm != null && c.mkB != null && c.pm - c.mkB > 0) return `el modelo ve más que la casa (${Math.round(c.pm * 100)}% contra ${Math.round(c.mkB * 100)}%): en NBA solo entran los que la casa respalda igual o más`;
    return c.out ? "no juega" : !c.p ? "sin momio en la casa" : c.role === 0 ? "fuera de su rol" : c.pr < cfg.minPr ? `probabilidad baja (${Math.round(c.pr * 100)}%)` : c.e < -0.02 ? "momio caro para lo que estimamos" : ""; };
  // "Reading" prop for a game with no other pick: main-role player, 58%+, the book about as convinced as our model (at most 5 points
  // apart), a usual price, and a type of pick that is not paused. Small stake; tracked as its own tier.
  M.propRead = (cands, sport, gid) => M.PIN ? null : cands.filter(c => c.g === gid && c.p && !c.out && c.role !== 0 && c.pr >= 0.58 && (c.e == null || c.e >= -0.04) && c.pm != null && c.mkB != null && Math.abs(c.pm - c.mkB) <= 0.05 && M.gateOn(M.gateKey(c, sport)))
    .sort((a, b) => b.pr - a.pr)[0] || null;
  M.topPicks = (cands, sport, n = 10) => {
    const cfg = M.CFG[sport], out = [], per = {};
    for (const c of cands.slice().sort((a, b) => M.score(b, sport) - M.score(a, sport))) {
      // Same rule as game picks: support first, but never a price below what the probability is worth
      // Main-role players only (c.role 0 = bench / small or unstable role): their props swing with minutes and injuries
      if (M.fails(c, sport)) continue; if ((per[c.aid] || 0) >= cfg.perPlayer) continue;
      per[c.aid] = (per[c.aid] || 0) + 1; out.push(c); if (out.length === n) break;
    }
    return out;
  };

  // Second level: probable props that only pay what they are worth (58%+, at most 6 points under fair), so the top never goes empty
  M.probables = (cands, sport, n = 6, skip = []) => { const out = [], per = new Set(skip.map(c => c.aid)); if (M.PIN) return out;
    cands = cands.filter(c => M.gateOn(M.gateKey(c, sport)) && !(sport === "NBA" && c.pm != null && c.mkB != null && c.pm - c.mkB > 0));
    for (const c of cands.slice().sort((a, b) => M.score(b, sport) - M.score(a, sport))) {
      if (c.out || !c.p || c.role === 0 || c.pr < 0.58 || c.e < -0.06 || per.has(c.aid) || !M.fails(c, sport)) continue;
      per.add(c.aid); out.push(c); if (out.length === n) break; }
    return out; };

  /* ---------- calibration with real results ---------- */
  // Each group (sport × kind of pick) is corrected by how much it missed: hit rate minus the raw probability we gave.
  // Small groups lean on their sport and on the overall gap (k = 50 picks for half weight). Max ±5 points.
  M.CALIB = {};
  M.calAdj = k => M.CALIB[k] || 0;
  M.calGroup = x => `${x.sport}|${x.kind === "prop" ? "prop|" + x.s : x.kind === "game" ? "game" : "soc"}`;
  M.calibrate = items => {
    // Soccer only counts picks from the current model (book-weighted since Nov 2); the old ones came from a different model
    const done = items.filter(x => (x.hit === 0 || x.hit === 1) && x.pr != null && (x.sport !== "SOC" || x.date >= "2026-11-02") && (x.sport === "SOC" || x.kind !== "prop" || x.date >= "2026-11-04")), st = {}, K = 50;
    const add = (k, x) => { const s = st[k] = st[k] || {n: 0, w: 0, p: 0}; s.n++; s.w += x.hit; s.p += x.pr - (x.cal || 0); };
    for (const x of done) { add("ALL", x); add(x.sport, x); add(M.calGroup(x), x); if (x.sport === "SOC" && x.k) add("SOC|" + x.k, x); }
    const gap = k => st[k] ? {d: (st[k].w - st[k].p) / st[k].n, w: st[k].n / (st[k].n + K)} : {d: 0, w: 0};
    // Overall gap only shared between NBA and NFL (soccer markets work differently)
    for (const x of done) if (x.sport !== "SOC") add("US", x);
    const all = gap("US"), out = {_n: done.length};
    for (const k of ["NBA|prop|over", "NBA|prop|under", "NBA|game", "NFL|prop|over", "NFL|prop|under", "NFL|game", "SOC|soc"]) {
      // Props (new regime since Nov 4) only use their own results; the rest lean on their sport and the overall gap
      const isProp = k.includes("|prop|"), sp = isProp ? {d: 0, w: 0} : gap(k.split("|")[0]), g = gap(k), base = k.startsWith("SOC") || isProp ? 0 : all.w * all.d, spv = sp.w * sp.d + (1 - sp.w) * base;
      out[k] = +clamp(g.w * g.d + (1 - g.w) * spv, -0.05, 0.05).toFixed(3);
    }
    // Each soccer market learns its own correction (e.g. both-teams-score has been hitting far less than estimated), leaning on the overall soccer one
    for (const k of Object.keys(st).filter(k => /^SOC\|(?!soc$)/.test(k))) { const g = gap(k); out[k] = +clamp(g.w * g.d + (1 - g.w) * out["SOC|soc"], -0.08, 0.05).toFixed(3); }
    return out;
  };

  /* ---------- game lines (NBA / NFL) ---------- */
  M.teamForm = (T, cfg) => {
    const n = T.cur.length, diff = n ? T.cur.reduce((s, r) => s + r[3] - r[4], 0) / n : 0;
    const w = T.cur.filter(r => r[3] > r[4]).length, l = T.cur.filter(r => r[3] < r[4]).length, t = n - w - l;
    const net = (n * diff + cfg.prevK * cfg.prevW * T.prevDiff) / (n + cfg.prevK);
    return {n, w, l, t, diff, net, prevW: T.prevW, prevL: T.prevN - T.prevW, prevDiff: T.prevDiff, last: T.cur.slice().reverse()};
  };
  // Game total (over/under): what each team scores and allows (this season, leaning on last season early on),
  // scaled by the league average, minus tired legs.
  // Points the weather takes off an NFL game's total, and a short reason (open-air stadiums only)
  M.nflWx = w => { if (!w || w.indoor) return {pts: 0, why: ""}; let pts = 0; const why = [];
    if (w.wind >= 20 || w.gust >= 30) { pts -= 3; why.push("viento muy fuerte"); } else if (w.wind >= 15 || w.gust >= 25) { pts -= 1.5; why.push("viento fuerte"); }
    if ((w.snow || 0) >= 0.5 || w.espnSnow || (w.temp <= 32 && w.rain >= 50)) { pts -= 2; why.push("nieve"); } else if (w.rain >= 70 || (w.mm || 0) >= 2 || (w.espnRain && /heavy|storm|fuerte/i.test(w.cond || ""))) { pts -= 1; why.push("lluvia fuerte"); }
    if (w.temp != null && w.temp <= 20) { pts -= 1; why.push("frío extremo"); }
    return {pts, why: why.join(", ")}; };
  M.totalModel = (g, ctx, H, A) => {
    const L = g.lines || {}, line = Number(L.total); if (!line || !L.overOdds || !L.underOdds) return null;
    const T = ctx.teams, sp = ctx.sp || ctx.name, K = ctx.prevK || 8;
    const rate = t => { const x = T[t]; if (!x) return null; const n = x.cur.length, pf = n ? x.cur.reduce((s, r) => s + r[3], 0) / n : 0, pa = n ? x.cur.reduce((s, r) => s + r[4], 0) / n : 0;
      const ppf = x.prevPF || pf, ppa = x.prevPA || pa; return {n, pf: (n * pf + K * ppf) / (n + K), pa: (n * pa + K * ppa) / (n + K), cpf: pf, cpa: pa}; };
    if (!ctx.__lg) { const all = Object.keys(T).map(rate).filter(Boolean); ctx.__lg = all.reduce((s, r) => s + r.pf, 0) / (all.length || 1); }
    const h = rate(g.home.abbr), a = rate(g.away.abbr); if (!h || !a) return null;
    const lg = ctx.__lg, rest = g.rest || {};
    // Absences are not subtracted: long ones already show in this season's averages and the book prices the new ones
    const eh = h.pf * a.pa / lg - (rest.h === 1 ? 1 : 0), ea = a.pf * h.pa / lg - (rest.a === 1 ? 1 : 0);
    // NFL weather at kickoff: strong wind and snow/heavy rain cut scoring (passing and kicking suffer)
    const wxA = sp === "NFL" ? M.nflWx(g.wx).pts : 0;
    const proj = eh + ea + wxA, sd = sp === "NFL" ? 13 : 18, pm = 1 - M.phi((line - proj) / sd);
    const mk = (1 / L.overOdds) / (1 / L.overOdds + 1 / L.underOdds), cal = M.calAdj(`${sp}|game`);
    // The book weighs 60%; if the model is 30+ points away from it, it is probably missing something: no pick
    const pt = g.pin && g.pin.tot && g.pin.tot.line === line ? (1 / g.pin.tot.o) / (1 / g.pin.tot.o + 1 / g.pin.tot.u) : null;
    const pO = M.PIN ? (pt != null ? pt : mk) : clamp(0.4 * pm + 0.6 * mk, 0.02, 0.98), far = Math.abs(pm - mk) > 0.3;
    const opts = [{lbl: `Over ${line}`, side: "O", p: clamp(pO + cal, 0.02, 0.98), price: L.overOdds}, {lbl: `Under ${line}`, side: "U", p: clamp(1 - pO + cal, 0.02, 0.98), price: L.underOdds}]
      .map(o => ({...o, kind: "tot", line, imp: 1 / o.price, e: o.p - 1 / o.price, cal}));
    const best = M.PIN ? (pt == null ? null : opts.map(o => ({...o, pin: 1})).filter(o => o.price * o.p >= M.PIN_MIN && o.p >= 0.5 && (o.side === "O" ? pm >= o.p - 0.08 : 1 - pm >= o.p - 0.08)).sort((x, y) => y.price * y.p - x.price * x.p)[0] || null)
      : far ? null : opts.filter(o => o.p >= 0.60 && o.e >= -0.02).sort((x, y) => y.p - x.p)[0] || null;
    return {far, line, proj: +proj.toFixed(1), eh: +eh.toFixed(1), ea: +ea.toFixed(1), h, a, pm, mk, opts, best, play: !!best};
  };
  // ctx: {teams, outs, hca, sd, prevK, prevW}; outs[team] = [[name, minutes, points], ...]
  M.gameModel = (g, ctx) => {
    const H = M.teamForm(ctx.teams[g.home.abbr], ctx), A = M.teamForm(ctx.teams[g.away.abbr], ctx), L = g.lines || {};
    const inj = t => ((ctx.outs || {})[t] || []).reduce((s, x) => s + x[2], 0);
    H.inj = inj(g.home.abbr); A.inj = inj(g.away.abbr);
    // Second night of a back-to-back costs about 1.5 points (NBA)
    const rest = g.rest || {}, b2b = d => d === 1 ? 1.5 : 0; H.rest = rest.h; A.rest = rest.a;
    const margin = (H.net - H.inj - b2b(rest.h)) - (A.net - A.inj - b2b(rest.a)) + ctx.hca, sh = Number(L.spreadHome);
    const pH = M.phi(margin / ctx.sd), cH = M.phi((margin + sh) / ctx.sd);
    const opts = [
      {lbl: `${g.home.abbr} gana (moneyline)`, p: pH, price: L.mlHome, side: "H", kind: "ml"},
      {lbl: `${g.away.abbr} gana (moneyline)`, p: 1 - pH, price: L.mlAway, side: "A", kind: "ml"},
      {lbl: `${g.home.abbr} ${L.spreadHome} (spread)`, p: cH, price: L.spreadHomeOdds, side: "H", kind: "sp", line: Number(L.spreadHome)},
      {lbl: `${g.away.abbr} ${L.spreadAway} (spread)`, p: 1 - cH, price: L.spreadAwayOdds, side: "A", kind: "sp", line: Number(L.spreadAway)},
    ];
    // 50/50 with the market's no-vig probability: simple models overrate teams on last season's results
    const nv = (a, b) => a && b ? (1 / a) / (1 / a + 1 / b) : null;
    // Pinnacle (the sharpest book) is the market reference when we have it; DraftKings otherwise
    const pn = g.pin || {}, pinSp = pn.spr && pn.spr.h === sh;
    const mk = [pn.h && pn.a ? nv(pn.h, pn.a) : nv(L.mlHome, L.mlAway), pn.h && pn.a ? nv(pn.a, pn.h) : nv(L.mlAway, L.mlHome),
      pinSp ? nv(pn.spr.ph, pn.spr.pa) : nv(L.spreadHomeOdds, L.spreadAwayOdds), pinSp ? nv(pn.spr.pa, pn.spr.ph) : nv(L.spreadAwayOdds, L.spreadHomeOdds)];
    const cal = M.calAdj(`${ctx.sp || ctx.name}|game`), spN = ctx.sp || ctx.name, ea = M.EARLY[spN];
    const pinSrc = [!!(pn.h && pn.a), !!(pn.h && pn.a), !!pinSp, !!pinSp];
    opts.forEach((o, i) => { o.pm = o.p; o.mk = mk[i]; o.pin = pinSrc[i]; if (mk[i] != null) o.p = M.SIMPLE || (M.PIN && o.pin) ? mk[i] : 0.5 * o.p + 0.5 * mk[i];
      // Early payout (your books pay the moneyline as won if the lead reaches 20 in NBA / 17 in NFL): the extra chance it adds
      if (o.kind === "ml" && ea) { const mu = o.side === "H" ? margin : -margin, up = M.winOrLead(mu, ctx.sd, ea) - M.phi(mu / ctx.sd); o.early = +up.toFixed(3); o.p += up; }
      const nocal = M.SIMPLE ? mk[i] != null : M.PIN && o.pin; o.p = clamp(o.p + (nocal ? 0 : cal), 0.02, 0.98); o.cal = nocal ? 0 : cal; });
    const opts2 = opts.filter(o => o.price && (o.kind === "ml" || !isNaN(o.line))).map(o => ({...o, imp: 1 / o.price, e: o.p - 1 / o.price}));
    // Solid pick first: the most likely option (55%+) that also pays at least a little more than it should.
    // An underdog that only has value (wins less than 55%) is shown apart as a risky option, never as the pick.
    // Solid = the most likely option with 60%+ whose price is fair or better (at most 2 points below our estimate)
    // NBA spreads out of the picks since Nov 11 (3/8 in the log, −2.5 u); the NBA moneyline stays (27/37)
    // Price vs Pinnacle (the sharpest book): when we have its line, the pick's price must be at least 97% of Pinnacle's fair price.
    // First week of the test (Nov 17-23, 248 game prices): paying 3%+ under fair lost 15%; at fair or above won.
    const pinOk = o => M.PIN ? !!o.pin && o.mk != null && o.price * o.mk >= M.PIN_MIN && o.pm >= o.mk - 0.08 : !o.pin || o.mk == null || o.price * o.mk >= 0.97;
    // NBA spreads (Nov 23 review of ~300 graded spreads): when the model sees a blowout well past a big line it fails (11% and 36%
    // with 65%+); small lines with a moderate lean held up. So: NBA spreads only under 7 points and with the model under 65%,
    // judged as their own type (NBA|game|sp7) instead of the old paused "all spreads".
    const spOk = o => o.kind !== "sp" || ctx.sp !== "NBA" || (Math.abs(o.line) < 7 && o.pm < 0.65);
    const gk = o => ctx.sp === "NBA" && o.kind === "sp" ? "NBA|game|sp7" : `${ctx.sp}|game|${o.kind}`;
    const pickable = opts2.filter(o => M.gateOn(gk(o)) && pinOk(o) && spOk(o));
    const solid = pickable.filter(o => o.p >= 0.60 && o.e >= -0.02).sort((a, b) => b.p - a.p)[0];
    const value = solid ? null : opts2.filter(o => o.p < 0.60 && o.e >= 0.04 && (!M.PIN || pinOk(o))).sort((a, b) => b.e - a.e)[0] || null;
    // No solid one: the pick of the game is the most likely option (62%+) that only costs the book's usual commission, as long as
    // our model does not see it clearly below the book (8+ points) — same idea as soccer's "fair" tier, so every game can have a pick
    const fair = solid ? null : pickable.filter(o => o.p >= 0.62 && o.mk != null && o.price * o.mk >= 0.93 && o.pm >= o.mk - 0.08).sort((a, b) => b.p - a.p)[0] || null;
    // Still nothing: the most probable side (53%+) where our own model is not clearly against the book (within 3 points).
    // It is a "trend" pick, not a value one: e.g. a 1.57 favorite at 58%, or an underdog +5.5 when we see a closer game than the book
    const prob = solid || fair ? null : pickable.filter(o => o.p >= 0.53 && o.mk != null && o.pm >= o.mk - 0.03 && o.price * o.mk >= 0.9).sort((a, b) => b.p - a.p)[0] || null;
    // Clear favourite at a fair price (the book gives it 70%+ and pays at least 95% of fair): a pick even if our model sees less (Nov 25)
    const likely = solid || fair || prob ? null : opts2.filter(o => o.kind === "ml" && o.mk != null && o.mk >= 0.70 && o.price * o.mk >= 0.95 && M.gateOn(gk(o)) && (!M.PIN || pinOk(o))).sort((a, b) => b.mk - a.mk)[0] || null;
    // Still nothing: the most likely side at a fair price where our model is not clearly against the book ("reading" pick, small stake)
    const read = solid || fair || prob || likely ? null : pickable.filter(o => o.p >= 0.52 && o.mk != null && o.pm >= o.mk - 0.05 && o.pm - o.mk <= 0.10 && o.price * o.mk >= 0.94).sort((a, b) => b.p - a.p)[0] || null;
    const best = solid || fair || prob || likely || read || opts2.slice().sort((a, b) => b.e - a.e)[0];
    // Dec 16: no coin flips. A ~50% spread is not "the most likely" and flips side with any small price move, so the pick
    // needs 55%+; heavy favorites' moneyline counts from 1.15.
    if (M.SIMPLE) { const sb = opts2.filter(o => o.mk != null && o.p >= 0.55 && o.price >= (o.kind === "ml" ? 1.15 : 1.30)).sort((a, b) => b.p - a.p)[0] || null, t = M.totalModel(g, ctx, H, A);
      const lk = M.LOCK[g.id], lo = lk && opts2.find(o => o.kind === lk.bet && o.side === lk.side && o.mk != null);
      const best = lo || sb, alt = lo && lo !== sb ? (sb ? {lbl: sb.lbl, p: sb.p, price: sb.price} : {none: 1}) : null;
      return {H, A, margin, opts: opts2, best, play: !!best, tier: best ? "solid" : null, value: null, alt, tot: t ? {...t, play: false} : t}; }
    return {H, A, margin, opts: opts2, best, play: !!(solid || fair || prob || likely || read), tier: solid ? "solid" : fair ? "fair" : prob ? "prob" : likely ? "likely" : read ? "read" : null, value: fair || prob ? null : value, tot: (t => { if (t && !M.gateOn(`${ctx.sp}|game|tot`)) t.play = false; return t; })(M.totalModel(g, ctx, H, A))};
  };

  /* ---------- soccer ---------- */
  M.SOC_SKIP = new Set(["CUP", "QUAL", "FRI"]);
  // Continental competitions: teams from leagues of very different level (league-level adjustment, more weight to the book)
  M.UEFA = new Set(["Champions", "Europa"]);
  // National teams: thin, mixed-level history (qualifiers vs small countries, a World Cup months ago) -> lean more on the market, like in UEFA cups
  M.NAT = new Set(["Nations League", "Concacaf NL"]);
  // Domestic cups: one-off knockout ties, often against lower-division sides with thin data and rotated line-ups -> lean on the market too
  M.CUPS = new Set(["Copa del Rey"]);
  // "1 Up": the bet pays as a win if the team goes ahead by k (=1) goals at any moment of the match.
  // Goals arrive minute by minute (Poisson); we follow the score difference and stop when it reaches +k.
  M.everAhead = (lt, lo, k = 1, steps = 180) => {
    const ph = lt / steps, pa = lo / steps, W = 12; let dist = new Map([[0, 1]]), hit = 0;
    for (let s = 0; s < steps; s++) { const nx = new Map();
      for (const [d, m] of dist) { const up = d + 1;
        if (up >= k) hit += m * ph; else nx.set(up, (nx.get(up) || 0) + m * ph);
        if (d - 1 > -W) nx.set(d - 1, (nx.get(d - 1) || 0) + m * pa);
        nx.set(d, (nx.get(d) || 0) + m * (1 - ph - pa)); }
      dist = nx; }
    return hit;
  };
  // Moneyline with early payout (soccer: paid as won if the team goes k goals up at any moment): wins at the end OR ever k up
  M.winOrUp = (lt, lo, k = 2, steps = 180) => {
    const ph = lt / steps, pa = lo / steps, W = 12; let dist = new Map([[0, 1]]), hit = 0;
    for (let s = 0; s < steps; s++) { const nx = new Map();
      for (const [d, m] of dist) { const up = d + 1;
        if (up >= k) hit += m * ph; else nx.set(up, (nx.get(up) || 0) + m * ph);
        if (d - 1 > -W) nx.set(d - 1, (nx.get(d - 1) || 0) + m * pa);
        nx.set(d, (nx.get(d) || 0) + m * (1 - ph - pa)); }
      dist = nx; }
    let win = 0; for (const [d, m] of dist) if (d > 0) win += m;
    return hit + win;
  };
  // Same idea for NBA (20 points) / NFL (17 points): the margin as a random walk with drift (μ = expected margin, σ = spread of results);
  // pays if the team wins OR its lead reaches `a` at some point (reflection principle)
  M.winOrLead = (mu, sd, a) => { const pw = M.phi(mu / sd), hitAndLose = Math.exp(2 * a * mu / (sd * sd)) * M.phi((-2 * a - mu) / sd); return clamp(pw + hitAndLose, 0, 0.995); };
  M.EARLY = {SOC: 2, NBA: 20, NFL: 17};
  // Soccer: model weight vs the book (the book is sharper), and max disagreement allowed for a solid pick
  // The book is much sharper than a goals model: it weighs 70% (80% in Champions) and the model only confirms.
  // If model and book disagree by more than 12 points, the model is probably missing something (lineups, rotation): no pick.
  M.SOC = {w: 0.3, wCL: 0.2, gap: 0.12, hi: 0.08, minPr: 0.62, eMin: -0.03, minP: 1.2, alpha: 1};
  // Level of each domestic league (Champions: goals against a weak league count less). 1 = Premier League.
  M.SOC_LVL = {PL: 1, LL: 0.95, SA: 0.93, BUN: 0.92, L1: 0.88, POR: 0.82, ERE: 0.8, BEL: 0.78, TUR: 0.76, AUT: 0.74, SUI: 0.73, GRE: 0.72, SCO: 0.72, CZE: 0.72, DEN: 0.72, UKR: 0.72, NOR: 0.7, SRB: 0.7, CRO: 0.7, CYP: 0.68, LMX: 0.75, POL: 0.7, ISR: 0.68, ROU: 0.68, HUN: 0.67, BUL: 0.64, SVK: 0.66, SVN: 0.64, SWE: 0.7, POR2: 0.62, ARM: 0.58, OTH: 0.62};
  M.SOC_INTL = new Set(["UCL", "UEL", "UECL", "UEFA "]);
  // Goals each team is expected to score according to the book: total from the over/under price, split from the 1X2
  M.mktLambdas = (L, pois) => {
    if (!L.mlHome || !L.draw || !L.mlAway || !L.total || !L.overOdds || !L.underOdds) return null;
    const inv = 1 / L.mlHome + 1 / L.draw + 1 / L.mlAway, tH = (1 / L.mlHome) / inv, tA = (1 / L.mlAway) / inv, tO = (1 / L.overOdds) / (1 / L.overOdds + 1 / L.underOdds), line = Number(L.total);
    let best = null;
    for (let s = 0.8; s <= 5; s += 0.05) { let c = 0; for (let k = 0; k <= Math.floor(line); k++) c += pois(k, s); const d = Math.abs((1 - c) - tO); if (!best || d < best.d) best = {d, s}; }
    let bestR = null;
    for (let r = 0.12; r <= 0.88; r += 0.01) { const h = best.s * r, a = best.s - h; let pH = 0, pA = 0;
      for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) { const q = pois(i, h) * pois(j, a); if (i > j) pH += q; else if (j > i) pA += q; }
      const d = Math.abs((pH - pA) - (tH - tA)); if (!bestR || d < bestR.d) bestR = {d, h, a}; }
    return {h: bestR.h, a: bestR.a};
  };
  M.buildSoccer = D => {
    const K = 4, HFA = 1.12, AFA = 0.90;
    const pois = (k, l) => { let p = Math.exp(-l); for (let i = 1; i <= k; i++) p *= l / i; return p; };
    const rowsOf = abbr => (D.teams[abbr] || []).filter(r => !M.SOC_SKIP.has(r[8] || "")).slice(0, 10);
    const valC = r => r[6] != null && r[7] != null && (r[6] + r[7]) > 0;
    const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
    const lgTeams = {}; D.games.forEach(g => { (lgTeams[g.lg] = lgTeams[g.lg] || new Set()).add(g.home.abbr); lgTeams[g.lg].add(g.away.abbr); });
    const lgMu = {}, lgC = {};
    Object.entries(lgTeams).forEach(([lg, set]) => { const rows = [...set].flatMap(rowsOf); lgMu[lg] = mean(rows.map(r => r[4])) || 1.3; lgC[lg] = mean(rows.filter(valC).map(r => r[6])) || 5; });
    const strength = (abbr, lg) => {
      const rows = rowsOf(abbr), n = rows.length, mu = lgMu[lg], cm = lgC[lg], cr = rows.filter(valC), nc = cr.length;
      // Season xG (FotMob) is a steadier measure of how a team plays than goals: half the weight when we have 4+ matches of it
      const X = (D.xg || {})[abbr], gA = (rows.reduce((s, r) => s + r[4], 0) + K * mu) / (n + K), gD = (rows.reduce((s, r) => s + r[5], 0) + K * mu) / (n + K), wx = X && X.p >= 4 && !M.UEFA.has(lg) ? 0.5 : 0; // Champions: xG from leagues of very different level is not comparable
      return {n, x: X || null, att: (1 - wx) * gA + wx * (X ? X.xg : 0), def: (1 - wx) * gD + wx * (X ? X.xga : 0),
        cf: (cr.reduce((s, r) => s + r[6], 0) + K * cm) / (nc + K), ca: (cr.reduce((s, r) => s + r[7], 0) + K * cm) / (nc + K), nc};
    };
    // Domestic league of a team = its most frequent non-continental competition in the last matches
    const homeLg = abbr => { const c = {}; for (const r of (D.teams[abbr] || [])) if (!M.SOC_INTL.has(r[1]) && !r[8]) c[r[1]] = (c[r[1]] || 0) + 1;
      const top = Object.entries(c).sort((a, b) => b[1] - a[1])[0]; return top ? top[0] : null; };
    const lvl = abbr => M.SOC_LVL[homeLg(abbr)] || 0.74;
    const games = [], cands = [];
    for (const g of D.games) {
      const mu = lgMu[g.lg], H = strength(g.home.abbr, g.lg), A = strength(g.away.abbr, g.lg), L = g.lines || {};
      // Champions: scale attack up and defense down by the level of each team's league (goals in a weak league are worth less)
      if (M.UEFA.has(g.lg) && M.SOC.alpha) for (const [T, ab] of [[H, g.home.abbr], [A, g.away.abbr]]) { const f = Math.pow(lvl(ab) / 0.88, M.SOC.alpha); T.att *= f; T.def /= f; T.lvl = lvl(ab); }
      // Rotation only when the lineup is confirmed (g.xi, from ↻ Actualizar): each usual starter missing weakens the team a little.
      // A Champions match nearby is only a warning, never assumed (the book already prices what it knows)
      const xi = g.xi || {}, tweak = (T, x) => { if (!x || !x.miss) return; const k = Math.max(0, x.miss.length - (x.depth || 0) * 0.75); /* a regular sub (3+ starts of 10) costs only a quarter */ T.att *= Math.max(0.85, 1 - 0.03 * k); T.def *= Math.min(1.12, 1 + 0.02 * k); };
      tweak(H, xi.h); tweak(A, xi.a);
      const lh = H.att * A.def / mu * HFA, la = A.att * H.def / mu * AFA;
      const Mx = []; for (let i = 0; i <= 10; i++) { Mx.push([]); for (let j = 0; j <= 10; j++) Mx[i].push(pois(i, lh) * pois(j, la)); }
      const P = f => { let s = 0; for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) if (f(i, j)) s += Mx[i][j]; return s; };
      const pH = P((i, j) => i > j), pD = P((i, j) => i === j), pA = P((i, j) => i < j);
      const lc = (H.cf + A.ca) / 2 * 1.05 + (A.cf + H.ca) / 2 * 0.95;
      const pCornOver = line => { let c = 0; for (let k = 0; k <= Math.floor(line); k++) c += pois(k, lc); return 0.5 + ((1 - c) - 0.5) * 0.8; };
      const sumInv = (L.mlHome && L.draw && L.mlAway) ? 1 / L.mlHome + 1 / L.draw + 1 / L.mlAway : null;
      // Market reference: Pinnacle's no-vig 1X2 when we have it (sharper than DraftKings); prices to bet stay DraftKings'
      const pn = g.pin && g.pin.h && g.pin.d && g.pin.a ? g.pin : null, pInv = pn ? 1 / pn.h + 1 / pn.d + 1 / pn.a : null;
      const nv3 = k => !sumInv ? null : pn ? (1 / pn[k]) / pInv : (1 / L[{h: "mlHome", d: "draw", a: "mlAway"}[k]]) / sumInv;
      const nv2 = (a, b) => a && b ? (1 / a) / (1 / a + 1 / b) : null;
      // 1 Up anchored to the book: the goals each team is expected to score according to its 1X2 and total prices,
      // then the same minute-by-minute walk; mixed with the model's like every other market
      const wM0 = (M.UEFA.has(g.lg) || M.NAT.has(g.lg) || M.CUPS.has(g.lg)) ? M.SOC.wCL : M.SOC.w, mkL = M.mktLambdas(pn ? {...L, mlHome: pn.h, draw: pn.d, mlAway: pn.a} : L, pois);
      const up = (a, b) => M.everAhead(a, b, 1), u1H = mkL ? wM0 * up(lh, la) + (1 - wM0) * up(mkL.h, mkL.a) : up(lh, la), u1A = mkL ? wM0 * up(la, lh) + (1 - wM0) * up(mkL.a, mkL.h) : up(la, lh);
      const gi = {id: g.id, pin: !!pn, fav: M.socFav(L), lh, la, lc, pH, pD, pA, pBTTS: P((i, j) => i > 0 && j > 0), H, A, up1H: u1H, up1A: u1A, mkL};
      games.push(gi);
      // Model weight vs the market: lower in Champions, where teams come from leagues of very different level
      const wM = (M.UEFA.has(g.lg) || M.NAT.has(g.lg) || M.CUPS.has(g.lg)) ? M.SOC.wCL : M.SOC.w;
      const cal0 = M.calAdj("SOC|soc");
      const add = o => { if (pn && ["1x2", "dc"].includes(o.k) && o.mk != null) o.pin = +(o.mk - (o.early || 0)).toFixed(4);
        const cal = M.CALIB["SOC|" + o.k] != null ? M.CALIB["SOC|" + o.k] : cal0, blend = o.pin != null && M.PIN ? o.pin : clamp((o.mk != null ? wM * o.pm + (1 - wM) * o.mk : 0.5 + (o.pm - 0.5) * 0.7) + cal, 0.02, 0.98); cands.push({g: g.id, ...o, pr: +blend.toFixed(3), imp: o.p ? +(1 / o.p).toFixed(3) : null, e: o.p ? +(blend - 1 / o.p).toFixed(3) : null, cal, ucl: M.UEFA.has(g.lg) ? 1 : 0, al: M.socAligned(o, M.socFav(L)) ? 1 : 0, thin: Math.min(H.n, A.n) < 6 ? 1 : 0, gap: o.mk != null ? +(o.pm - o.mk).toFixed(3) : null}); };
      const hN = g.home.abbr, aN = g.away.abbr;
      // Early payout (2 goals up = won): the extra chance over just winning, from the book-anchored expected goals
      const upE = (a, b) => mkL ? Math.max(0, M.winOrUp(a, b, M.EARLY.SOC) - M.winOrUp(a, b, 99)) : 0, eH = mkL ? upE(mkL.h, mkL.a) : 0, eA = mkL ? upE(mkL.a, mkL.h) : 0;
      if (L.mlHome) add({k: "1x2", side: "H", lbl: `Gana ${hN}`, pm: pH + eH, mk: nv3("h") + eH, p: L.mlHome, early: +eH.toFixed(3)});
      if (L.draw) add({k: "1x2", side: "D", lbl: "Empate", pm: pD, mk: nv3("d"), p: L.draw});
      if (L.mlAway) add({k: "1x2", side: "A", lbl: `Gana ${aN}`, pm: pA + eA, mk: nv3("a") + eA, p: L.mlAway, early: +eA.toFixed(3)});
      const sh = Number(L.spreadHome), sa = Number(L.spreadAway);
      const mk1 = sumInv ? nv3("h") + nv3("d") : null, mk2 = sumInv ? nv3("a") + nv3("d") : null;
      // Double chance: the book's price when it offers the +0.5 handicap; otherwise estimated from its 1X2 prices
      // (combining two outcomes keeps the book's margin; 1.5% off to be conservative)
      const dcEst = (a, b) => a && b ? +(0.985 / (1 / a + 1 / b)).toFixed(2) : null;
      const dc1 = sh === 0.5 ? L.spreadHomeOdds : (L.dc1 || null), dc2 = sa === 0.5 ? L.spreadAwayOdds : (L.dc2 || null);
      add({k: "dc", side: "1X", lbl: `${hN} o empate`, pm: pH + pD, mk: mk1, p: dc1 || dcEst(L.mlHome, L.draw), est: !dc1 && !!dcEst(L.mlHome, L.draw)});
      add({k: "dc", side: "X2", lbl: `${aN} o empate`, pm: pA + pD, mk: mk2, p: dc2 || dcEst(L.mlAway, L.draw), est: !dc2 && !!dcEst(L.mlAway, L.draw)});
      // Handicap (asian): half lines win/lose; whole lines refund on a push, so the probability counts only decided games
      if (!isNaN(sh) && Math.abs(sh) >= 1 && Math.abs(sh * 4) % 2 === 0) {
        const pW = P((i, j) => i - j + sh > 0), pL = P((i, j) => i - j + sh < 0), dec = pW + pL, mk = nv2(L.spreadHomeOdds, L.spreadAwayOdds);
        add({k: "hc", side: "H", lbl: `${hN} ${L.spreadHome}`, line: sh, pm: pW / dec, mk, p: L.spreadHomeOdds});
        add({k: "hc", side: "A", lbl: `${aN} ${L.spreadAway}`, line: sa, pm: pL / dec, mk: mk != null ? 1 - mk : null, p: L.spreadAwayOdds});
      }
      // Double chance at half time: about 44% of the goals come before the break
      if (g.h1) { const l1 = lh * 0.44, l2 = la * 0.44; let a1 = 0, a2 = 0, s1 = 0;
        for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) { const q = pois(i, l1) * pois(j, l2); s1 += q; if (i >= j) a1 += q; if (j >= i) a2 += q; }
        const inv = 1 / g.h1.h + 1 / g.h1.d + 1 / g.h1.a, m1 = (1 / g.h1.h + 1 / g.h1.d) / inv, m2 = (1 / g.h1.a + 1 / g.h1.d) / inv;
        add({k: "dc1h", side: "1X", lbl: `${hN} o empate al medio tiempo`, pm: a1 / s1, mk: m1, p: dcEst(g.h1.h, g.h1.d), est: true});
        add({k: "dc1h", side: "X2", lbl: `${aN} o empate al medio tiempo`, pm: a2 / s1, mk: m2, p: dcEst(g.h1.a, g.h1.d), est: true}); }
      if (L.total) { const t = Number(L.total), po = P((i, j) => i + j > t), mk = nv2(L.overOdds, L.underOdds);
        add({k: "tot", side: "O", lbl: `Más de ${t} goles`, line: t, pm: po, mk, p: L.overOdds});
        add({k: "tot", side: "U", lbl: `Menos de ${t} goles`, line: t, pm: 1 - po, mk: mk != null ? 1 - mk : null, p: L.underOdds}); }
      // Goals per team (each line of the book's ladder with sensible prices)
      if (g.tt) for (const [sd, lam, nm] of [["H", lh, hN], ["A", la, aN]]) for (const [l, ov, un] of (g.tt[sd] || {}).lines || []) {
        let c0 = 0; for (let k = 0; k <= Math.floor(l); k++) c0 += pois(k, lam); const mk = nv2(ov, un);
        if (ov >= 1.15 && ov <= 2.6) add({k: "tt", side: "O", team: sd, lbl: `${nm} más de ${l} goles`, line: l, pm: 1 - c0, mk, p: ov});
        if (un >= 1.15 && un <= 2.6) add({k: "tt", side: "U", team: sd, lbl: `${nm} menos de ${l} goles`, line: l, pm: c0, mk: 1 - mk, p: un}); }
      // Corners per team: each team's corners won and the rival's corners conceded (home a bit more)
      if (g.tc) for (const [sd, nm, lam] of [["H", hN, (H.cf + A.ca) / 2 * 1.05], ["A", aN, (A.cf + H.ca) / 2 * 0.95]]) { const t = g.tc[sd]; if (!t) continue;
        let c0 = 0; for (let k = 0; k <= Math.floor(t.line); k++) c0 += pois(k, lam); const po = 0.5 + ((1 - c0) - 0.5) * 0.8, mk = nv2(t.over, t.under);
        add({k: "tc", side: "O", team: sd, lbl: `${nm} más de ${t.line} corners`, line: t.line, pm: po, mk, p: t.over});
        add({k: "tc", side: "U", team: sd, lbl: `${nm} menos de ${t.line} corners`, line: t.line, pm: 1 - po, mk: mk != null ? 1 - mk : null, p: t.under}); }
      // Players' shots on target (1+ / 2+): how often he got there in his last 10 matches, as a regular starter (6+ starts of 10),
      // nudged by how many shots on target the rival allows; the book's price has a bigger commission (~7%)
      for (const x of g.psot || []) { const P0 = (D.players || {})[x.aid]; if (!P0 || P0.rows.length < 5) continue; const st = P0.rows.filter(r => r[3]); if (st.length < Math.max(4, Math.ceil(P0.rows.length * 0.6))) continue; const P = st.length >= 5 ? {...P0, rows: st} : P0;
        const xiMiss = g.xi && g.xi[P.t === g.home.abbr ? "h" : "a"]; if (xiMiss && xiMiss.miss.some(n => n === P.n)) continue;
        const hit = P.rows.filter(r => r[1] >= x.t).length, n = P.rows.length, base = (hit + 1) / (n + 2);
        const opp = P.t === g.home.abbr ? g.away.abbr : g.home.abbr, oR = (D.teams[opp] || []).filter(r => !r[8] && r[13] != null).slice(0, 10);
        const oA = oR.length ? oR.reduce((s, r) => s + r[13], 0) / oR.length : null, f = oA ? clamp(oA / 4.2, 0.8, 1.25) : 1;
        const pm = clamp(base * (1 + (f - 1) * 0.5), 0.03, 0.97), mk = Math.min(0.95, (1 / x.p) / 1.07);
        add({k: "psot", side: "O", aid: x.aid, pl: P.n, team: P.t === g.home.abbr ? "H" : "A", line: x.t, lbl: `${P.n} ${x.t}+ tiros a puerta`, pm, mk, p: x.p, ph: [hit, n], md: (a => a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2)(P.rows.map(r => r[1] || 0).sort((a, b) => a - b))}); }
      // Players' total shots (1+ to 4+): same idea, his last 10 matches nudged by how many shots the rival allows (~12 a match)
      for (const x of g.pshot || []) { const P0 = (D.players || {})[x.aid]; if (!P0 || P0.rows.length < 5) continue; const st = P0.rows.filter(r => r[3]); if (st.length < Math.max(4, Math.ceil(P0.rows.length * 0.6))) continue; const P = st.length >= 5 ? {...P0, rows: st} : P0;
        const xiMiss = g.xi && g.xi[P.t === g.home.abbr ? "h" : "a"]; if (xiMiss && xiMiss.miss.some(n => n === P.n)) continue;
        const hit = P.rows.filter(r => r[2] >= x.t).length, n = P.rows.length, base = (hit + 1) / (n + 2);
        const opp = P.t === g.home.abbr ? g.away.abbr : g.home.abbr, oR = (D.teams[opp] || []).filter(r => !r[8] && r[12] != null).slice(0, 10);
        const oA = oR.length ? oR.reduce((s, r) => s + r[12], 0) / oR.length : null, f = oA ? clamp(oA / 12, 0.8, 1.25) : 1;
        const pm = clamp(base * (1 + (f - 1) * 0.5), 0.03, 0.97), mk = Math.min(0.95, (1 / x.p) / 1.07);
        add({k: "pshot", side: "O", aid: x.aid, pl: P.n, team: P.t === g.home.abbr ? "H" : "A", line: x.t, lbl: `${P.n} ${x.t}+ tiros`, pm, mk, p: x.p, ph: [hit, n], md: (a => a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2)(P.rows.map(r => r[2] || 0).sort((a, b) => a - b))}); }
      // Anytime goalscorer: his goals per match in the last 10 (regular starters), scaled by how many goals the book expects
      // from his team today vs what it usually scores; goalscorer prices carry a bigger commission (~8%)
      for (const x of g.pgoal || []) { const P = (D.players || {})[x.aid]; if (!P || P.rows.length < 5 || P.rows[0].length < 5) continue; if (P.rows.filter(r => r[3]).length < Math.max(4, Math.ceil(P.rows.length * 0.6))) continue;
        const side = P.t === g.home.abbr ? "H" : "A", tR = (D.teams[P.t] || []).filter(r => !r[8]).slice(0, 10), tAvg = tR.length ? tR.reduce((s, r) => s + r[4], 0) / tR.length : 1.4;
        const lamT = mkL ? (side === "H" ? mkL.h : mkL.a) : (side === "H" ? lh : la), sc = clamp(lamT / Math.max(tAvg, 0.5), 0.6, 1.6);
        const gl = P.rows.reduce((s, r) => s + r[4], 0), n = P.rows.length, rate = (gl + 0.5) / (n + 1), pm = clamp(1 - Math.exp(-rate * sc), 0.03, 0.9);
        add({k: "pgoal", side: "Y", aid: x.aid, pl: P.n, team: side, lbl: `${P.n} anota`, pm, mk: Math.min(0.95, (1 / x.p) / 1.08), p: x.p, ph: [P.rows.filter(r => r[4] > 0).length, n], gl}); }
      const mkB = g.btts ? nv2(g.btts[0], g.btts[1]) : null;
      add({k: "btts", side: "Y", lbl: "Ambos anotan: Sí", pm: gi.pBTTS, mk: mkB, p: g.btts ? g.btts[0] : null});
      add({k: "btts", side: "N", lbl: "Ambos anotan: No", pm: 1 - gi.pBTTS, mk: mkB != null ? 1 - mkB : null, p: g.btts ? g.btts[1] : null});
      // Corners: priced line when SportsGameOdds has one (Champions), otherwise the middle of ESPN's ladder
      const corn = g.corn || (g.cl && g.cl.length ? {line: g.cl[Math.floor(g.cl.length / 2)]} : null);
      if (corn) { const po = pCornOver(corn.line), mk = nv2(corn.over, corn.under);
        add({k: "cor", side: "O", lbl: `Más de ${corn.line} corners`, line: corn.line, pm: po, mk, p: corn.over || null});
        add({k: "cor", side: "U", lbl: `Menos de ${corn.line} corners`, line: corn.line, pm: 1 - po, mk: mk != null ? 1 - mk : null, p: corn.under || null}); }
    }
    // Reading of THIS match: how often each pick happened in both teams' recent matches (last 8 league/cup-proper games each side,
    // from the point of view of the pick: e.g. "Monza scores" = Monza scored in x/8 and Fiorentina conceded in y/8). c.sup = average.
    const G0 = Object.fromEntries(D.games.map(g => [g.id, g]));
    for (const c of cands) { const g = G0[c.g]; if (!g) continue; const s = M.socSupport(c, rowsOf(g.home.abbr).slice(0, 8), rowsOf(g.away.abbr).slice(0, 8), g); if (s) { c.sup = s.sup; c.supTxt = s.txt; } }
    return {games, cands, lgMu, lgC, rowsOf};
  };
  // Soccer picks need support too: priced ones must hit at least 52% (value alone is not enough)
  // Our model far ABOVE the book (8+ points) is a warning, not support: the book usually knows something we do not
  // Soccer totals and half-time double chance out since Nov 10 (5/13 and 1/4 in the log)
  M.pinPass = c => c.pin != null && c.p && !c.est && c.p >= 1.25 && c.pin >= 0.45 && c.p * c.pin >= M.PIN_MIN && (c.pm == null || c.pm >= c.pin - 0.08);
  M.socOk = c => M.SIMPLE ? ["1x2", "dc"].includes(c.k) && c.p >= 1.25 && (!c.est || c.pin != null) : M.PIN ? M.pinPass(c) : M.gateOn(M.socGK(c)) && !c.thin && c.al !== 0 && (c.gap == null || (c.gap >= -M.SOC.gap && c.gap <= M.SOC.hi)) && (c.p ? (c.p >= M.SOC.minP && c.e >= M.SOC.eMin && c.pr >= M.SOC.minPr) : (c.pr >= 0.62 && c.pr <= 0.75));
  // Ranked by probability; value adds at most 5 points, and picks without a price start a bit lower
  M.socScore = c => c.pr + (c.p ? 0 : -0.03);
  // Top lists only take picks with a price in hand (real or estimated)
  // One pick per match: the solid one if there is one; otherwise the most likely option (62%+) that pays 1.25+ and only loses
  // the book's usual commission (up to 7 points) with model and book agreeing; 1 Up when it is clearly more likely (price to check)
  // Coherence with the favorite: when one team has 50%+ to win (book, no commission), no pick that needs the other team to deliver
  // (the underdog scoring, both teams scoring, the underdog or draw / with goals): those are the same bet repeated and fall together
  M.socFav = L => { if (!L || !L.mlHome || !L.draw || !L.mlAway) return null; const inv = 1 / L.mlHome + 1 / L.draw + 1 / L.mlAway, h = (1 / L.mlHome) / inv, a = (1 / L.mlAway) / inv;
    return h >= 0.5 ? {side: "H", p: h} : a >= 0.5 ? {side: "A", p: a} : null; };
  M.socAligned = (c, fav) => { if (!fav) return true; const dog = fav.side === "H" ? "A" : "H";
    if (c.k === "btts" && c.side === "Y") return false;
    if (c.k === "tt" && c.team === dog && c.side === "O") return false;
    if (c.k === "tt" && c.team === fav.side && c.side === "U") return false;
    if (["1x2", "hc"].includes(c.k) && c.side === dog) return false;
    if (["dc", "dc1h"].includes(c.k) && c.side === (dog === "H" ? "1X" : "X2")) return false;
    return true; };
  // Why a soccer pick: short reasons from the teams' last matches, and whether our numbers back it or it leans on the market.
  // Returns {lines: [plain text], back: "ok" | "market" | null, pm, mk}
  M.socSupport = (c, H, A, g) => {
    if (H.length < 5 || A.length < 5) return null;
    const fr = (r, f) => r.filter(f).length / r.length, n = (r, f) => `${r.filter(f).length}/${r.length}`;
    const hA = g.home.abbr, aA = g.away.abbr, mine = c.team === "H" ? H : A, opp = c.team === "H" ? A : H, mA = c.team === "H" ? hA : aA, oA = c.team === "H" ? aA : hA;
    const two = (f1, r1, f2, r2, t1, t2) => ({sup: (fr(r1, f1) + fr(r2, f2)) / 2, txt: `${t1} ${n(r1, f1)} · ${t2} ${n(r2, f2)}`});
    if (c.k === "tt" && c.side === "O") return two(x => x[4] > c.line, mine, x => x[5] > c.line, opp, `${mA} metió más de ${c.line} en`, `${oA} recibió más de ${c.line} en`);
    if (c.k === "tt" && c.side === "U") return two(x => x[4] < c.line, mine, x => x[5] < c.line, opp, `${mA} metió menos de ${c.line} en`, `${oA} recibió menos de ${c.line} en`);
    if (c.k === "btts") { const f = x => x[4] > 0 && x[5] > 0, g2 = c.side === "N" ? x => !f(x) : f; return two(g2, H, g2, A, `${c.side === "N" ? "No anotaron ambos" : "Anotaron ambos"} en ${hA}`, aA); }
    if (c.k === "tot") { const f = c.side === "O" ? x => x[4] + x[5] > c.line : x => x[4] + x[5] < c.line; return two(f, H, f, A, `${c.side === "O" ? "Más" : "Menos"} de ${c.line} goles en ${hA}`, aA); }
    if (c.k === "dc") return c.side === "1X" ? two(x => x[4] >= x[5], H, x => x[4] <= x[5], A, `${hA} no perdió en`, `${aA} no ganó en`) : two(x => x[4] >= x[5], A, x => x[4] <= x[5], H, `${aA} no perdió en`, `${hA} no ganó en`);
    if (c.k === "1x2") return c.side === "H" ? two(x => x[4] > x[5], H, x => x[4] < x[5], A, `${hA} ganó`, `${aA} perdió`) : c.side === "A" ? two(x => x[4] > x[5], A, x => x[4] < x[5], H, `${aA} ganó`, `${hA} perdió`) : two(x => x[4] === x[5], H, x => x[4] === x[5], A, `Empates de ${hA}`, aA);
    if ((c.k === "psot" || c.k === "pshot" || c.k === "pgoal") && c.ph && c.ph[1] >= 5) return {sup: c.ph[0] / c.ph[1], txt: `${c.pl}: ${c.ph[0]}/${c.ph[1]} en sus últimos partidos`};
    return null;
  };
  // A pick the match itself backs strongly (75%+ of both teams' recent games, model at least as high as the book, usual price)
  // may come from a market the log paused: the match decides, the market history does not veto it
  // Team markets only: player shots revived this way lost (pshot 8/13 -20%, psot 11/17 -13%, Nov 24-Dec 1)
  M.matchBacked = c => !M.isPl(c) && c.sup != null && c.sup >= 0.75 && c.pm != null && c.mk != null && c.pm >= c.mk && c.pm - c.mk <= M.SOC.hi && c.p >= 1.25 && c.pr >= 0.6 && c.p * c.mk >= 0.92;
  M.socWhy = (teams, g, c, gi) => {
    const pc = x => Math.round(x * 100) + "%", rows = ab => (teams[ab] || []).filter(r => !r[8]).slice(0, 10), H = rows(g.home.abbr), A = rows(g.away.abbr), out = [];
    const cnt = (r, f) => r.filter(f).length, avg = (r, f) => r.length ? (r.reduce((s, x) => s + f(x), 0) / r.length).toFixed(1) : "–";
    let pm = c.pm, mk = c.mk;
    if (c.k === "up1" && gi) { const hS = c.side === "H"; pm = hS ? M.everAhead(gi.lh, gi.la, 1) : M.everAhead(gi.la, gi.lh, 1); mk = gi.mkL ? (hS ? M.everAhead(gi.mkL.h, gi.mkL.a, 1) : M.everAhead(gi.mkL.a, gi.mkL.h, 1)) : null; }
    const sideOf = c.k === "up1" || c.k === "1x2" || c.k === "dc" ? (c.side === "1X" || c.side === "H" ? "H" : c.side === "X2" || c.side === "A" ? "A" : null) : null;
    if (c.k === "btts") { const f = x => x[4] > 0 && x[5] > 0; out.push(`Ambos anotaron en ${cnt(H, f)}/${H.length} de ${g.home.abbr} y ${cnt(A, f)}/${A.length} de ${g.away.abbr}`); }
    else if (c.k === "tot") { const f = x => x[4] + x[5] > c.line; out.push(`Más de ${c.line} en ${cnt(H, f)}/${H.length} de ${g.home.abbr} y ${cnt(A, f)}/${A.length} de ${g.away.abbr}`); }
    else if (c.k === "tt") { const mine = c.team === "H" ? H : A, opp = c.team === "H" ? A : H, ab = c.team === "H" ? g.home.abbr : g.away.abbr, ob = c.team === "H" ? g.away.abbr : g.home.abbr;
      out.push(`${ab} mete ${avg(mine, x => x[4])} por partido · ${ob} recibe ${avg(opp, x => x[5])}`); }
    else if (sideOf) { const T = sideOf === "A" ? g.away : g.home, O = sideOf === "A" ? g.home : g.away, TR = sideOf === "A" ? A : H, OR = sideOf === "A" ? H : A;
      const w = r => r.filter(x => x[4] > x[5]).length, l = r => r.filter(x => x[4] < x[5]).length;
      if (TR.length) out.push(`${T.abbr}: ${w(TR)} ganados de ${TR.length}, mete ${avg(TR, x => x[4])} y recibe ${avg(TR, x => x[5])} por partido`);
      if (OR.length) out.push(`${O.abbr}: ${l(OR)} perdidos de ${OR.length}, recibe ${avg(OR, x => x[5])} por partido`);
      const X = (gi && (sideOf === "A" ? gi.A : gi.H) || {}).x; if (X) out.push(`${T.abbr} genera ${X.xg} xG y concede ${X.xga} por partido${X.gf - X.xg >= 0.4 ? " (anota más de lo que genera: puede bajar)" : X.xg - X.gf >= 0.4 ? " (genera más de lo que anota: puede subir)" : ""}`);
      if (c.k === "up1" && TR.length) out.push(`${T.abbr} anotó en ${cnt(TR, x => x[4] > 0)} de ${TR.length} (para el 1 Up basta ir arriba una vez)`);
      if (g.xi) { const m = (g.xi[sideOf === "A" ? "a" : "h"] || {}).miss || []; if (m.length) out.unshift(`⚠️ ${T.abbr} sin ${m.length} titulares`); } }
    if (c.k === "pgoal") out.unshift(`${c.pl}: ${c.gl} goles en sus últimos ${c.ph[1]} (anotó en ${c.ph[0]})`);
    if (c.k === "pshot") out.unshift(`${c.pl} llegó a ${c.line}+ tiros en ${c.ph[0]} de sus últimos ${c.ph[1]}${c.md != null ? ` · lo normal en él: ${c.md}` : ""}`);
    if (c.k === "psot") out.unshift(`${c.pl} llegó a ${c.line}+ tiros a puerta en ${c.ph[0]} de sus últimos ${c.ph[1]}`);
    if (c.k === "tc") { const mine = c.team === "H" ? H : A, opp = c.team === "H" ? A : H, ab = c.team === "H" ? g.home.abbr : g.away.abbr, ob = c.team === "H" ? g.away.abbr : g.home.abbr, cr = mine.filter(x => x[6] != null), co = opp.filter(x => x[7] != null);
      if (cr.length && co.length) out.unshift(`${ab} saca ${(cr.reduce((s, x) => s + x[6], 0) / cr.length).toFixed(1)} corners · ${ob} concede ${(co.reduce((s, x) => s + x[7], 0) / co.length).toFixed(1)}`); }
    if (c.k === "1x2" && c.early >= 0.005) out.push(`Con pago anticipado (2 goles arriba = ganado): +${Math.round(c.early * 100)} pts`);
    // Our numbers vs the market (Pinnacle when we have it): the honest part
    let back = null;
    if (pm != null && mk != null) { const d = pm - mk, src = g.pin && ["1x2", "dc", "up1"].includes(c.k) ? "mercado (Pinnacle)" : "casa";
      if (d > M.SOC.hi) { back = "far"; out.push(`Nuestro modelo ${pc(pm)} · ${src} ${pc(mk)}: vemos de más; la casa probablemente sabe algo que no`); }
      else if (d >= -0.05) { back = "ok"; out.push(`Nuestro modelo ${pc(pm)} · ${src} ${pc(mk)}: coinciden`); }
      else { // Model lower: does the raw form still back it? (our goals model is known to be conservative with big favorites)
        const TR = sideOf === "A" ? A : H, OR = sideOf === "A" ? H : A, wr = TR.length ? TR.filter(x => x[4] > x[5]).length / TR.length : 0,
          lr = OR.length ? OR.filter(x => x[4] < x[5]).length / OR.length : 0, sc = TR.length ? TR.filter(x => x[4] > 0).length / TR.length : 0;
        // The streak does not count if today's team is not that team: 3+ real substitutes (not regular rotation) in the lineup
        const xq = g.xi && g.xi[sideOf === "A" ? "a" : "h"], subs = xq ? xq.miss.length - (xq.depth || 0) : 0;
        const form = subs < 3 && sideOf && TR.length >= 6 && (c.k === "dc" ? wr + (TR.filter(x => x[4] === x[5]).length / TR.length) >= 0.75 : wr >= 0.7 && (lr >= 0.3 || wr >= 0.85) && (c.k !== "up1" || sc >= 0.8));
        back = form ? "form" : "market";
        out.push(form ? `Nuestro modelo de goles ${pc(pm)} · ${src} ${pc(mk)}: el modelo es conservador con favoritos, pero la racha lo respalda`
          : `Nuestro modelo solo ${pc(pm)} · ${src} ${pc(mk)}: se apoya en el mercado, no en nuestras estadísticas`); } }
    return {lines: out.length > 4 ? [...out.slice(0, 3), out[out.length - 1]] : out, back, pm, mk};
  };
  // Main markets (result, handicap) carry the book's lowest commission (~3% vs 6-8% on team goals, shots, both-score):
  // when two options are close, the pick of the match goes to the main one (Nov 17 review of every graded candidate)
  const pri = c => (["1x2", "hc"].includes(c.k) ? 0.03 : 0) + (c.sup != null ? 0.4 * (c.sup - 0.65) : 0);
  M.socGamePick = (cands, gi) => {
    // Too few matches of either team in the data (e.g. a league ESPN does not cover): no pick
    if (gi && gi.H && gi.A && Math.min(gi.H.n, gi.A.n) < 6) return null;
    const fav = gi && gi.fav, cs = cands.filter(c => c.p && M.socAligned(c, fav) && !M.isPl(c)), solid = cs.filter(c => M.socOk(c)).sort((a, b) => M.socScore(b) + pri(b) - M.socScore(a) - pri(a))[0];
    if (solid) return {c: solid, tier: "solid"};
    // The model must not see it as less likely than the book (it only confirms; it never rides on the book alone)
    // "Pays what it's worth": the book's commission on this price is the usual one (up to 8% over its own fair price), and our
    // calibrated probability is 60%+ (judging the price against our more conservative number would count the commission twice)
    const okPrice = c => c.mk != null ? c.p * c.mk >= 0.92 : c.e >= -0.07;
    // In Champions the goals model underrates favorites (teams from different leagues): for picks ON the favorite it may sit
    // up to 15 points under the book; everywhere else it must not be under the book
    const onFav = c => fav && ((["1x2", "hc"].includes(c.k) && c.side === fav.side) || (["dc", "dc1h"].includes(c.k) && c.side === (fav.side === "H" ? "1X" : "X2")) || (c.k === "tt" && c.team === fav.side && c.side === "O"));
    const lo = c => c.ucl && onFav(c) ? -0.15 : -0.05;
    const fair = cs.filter(c => c.p >= 1.25 && c.pr >= 0.6 && okPrice(c) && (c.gap == null || (c.gap >= lo(c) && c.gap <= M.SOC.hi))).sort((a, b) => b.pr + pri(b) - a.pr - pri(a))[0];
    let u = gi ? (gi.up1H >= gi.up1A ? {side: "H", pr: gi.up1H} : {side: "A", pr: gi.up1A}) : null;
    if (u && gi.mkL) { const hS = u.side === "H", pm = hS ? M.everAhead(gi.lh, gi.la, 1) : M.everAhead(gi.la, gi.lh, 1), mk = hS ? M.everAhead(gi.mkL.h, gi.mkL.a, 1) : M.everAhead(gi.mkL.a, gi.mkL.h, 1); if (pm - mk > M.SOC.hi) u = null; }
    // A pick with a price first; 1 Up (no price in the source) only when there is nothing else
    if (fair) return {c: fair, tier: "fair"};
    return u && u.pr >= 0.7 ? {up1: u, tier: "up1"} : null;
  };
  // Up to 3 backed picks per match: the main one plus other markets that also pass (60%+, usual commission, model agrees,
  // coherent with the favorite), never two of the same family (e.g. two team-goal lines) and never forced
  const fam = c => c.k === "psot" || c.k === "pshot" || c.k === "pgoal" ? "pl" + c.aid : ["dc", "1x2", "hc", "dc1h"].includes(c.k) ? "res" : c.k === "tt" || c.k === "tc" ? c.k + c.team : c.k;
  M.socBacked = (cands, gi) => { const fav = gi && gi.fav, okPrice = c => c.mk != null ? c.p * c.mk >= 0.92 : c.e >= -0.07;
    // Player overs: what is normal for him (median) must reach the line; a hit rate built on a couple of big nights is not a tendency
    return cands.filter(c => c.p && c.p >= 1.25 && c.pr >= 0.6 && !c.thin && !(M.isPl(c) && c.md != null && c.md < c.line) && okPrice(c) && M.socAligned(c, fav) && (c.gap == null || (c.gap >= (c.ucl && !M.isPl(c) ? -0.15 : -0.05) && c.gap <= M.SOC.hi))).sort((a, b) => b.pr - a.pr); };
  // Player markets (shots, shots on target, goalscorer) are only secondary picks: never the pick of the match, at most 2,
  // and after the team markets that also pass
  M.isPl = c => c.k === "psot" || c.k === "pshot" || c.k === "pgoal";
  // "Reading" pick: when nothing passes the strict filters, the team market this match backs best, as long as the price is fair
  // (usual commission), our model is not below the book nor far above it, and the teams' recent games do not contradict it.
  // Paused markets are allowed here (the match decides); player markets are not. Tracked as its own tier ("read").
  M.socRead = (cands, gi) => {
    if (gi && gi.H && gi.A && Math.min(gi.H.n, gi.A.n) < 6) return null;
    // Tightened Dec 2 (first week: 4/10, -42%): our model at least as high as the book, 62%+, and the match backing it in 65%+ of recent games
    const ok = c => !M.isPl(c) && c.p && c.p >= 1.25 && c.pr >= 0.62 && c.pm != null && c.mk != null && c.pm >= c.mk && c.pm - c.mk <= 0.10 && c.p * c.mk >= 0.92 && c.sup != null && c.sup >= 0.65 && !c.thin && c.al !== 0;
    return cands.filter(ok).sort((a, b) => (b.pr + pri(b)) - (a.pr + pri(a)))[0] || null; };
  // "Very likely": the clear favourite at a fair price (the book, Pinnacle when we have it, gives it 75%+ and the price is at least
  // 95% of fair), backed by the teams' recent games. Our goals model underrates big favourites, so here the market leads (Nov 24).
  M.socLikely = (cands, gi) => {
    if (gi && gi.H && gi.A && Math.min(gi.H.n, gi.A.n) < 6) return null;
    const ok = c => ["1x2", "hc", "tt"].includes(c.k) && c.p && c.p >= 1.1 && c.mk != null && c.mk >= 0.75 && c.p * c.mk >= 0.95 && !(c.sup != null && c.sup < 0.6) && !c.thin;
    return cands.filter(ok).sort((a, b) => b.mk - a.mk)[0] || null; };
  M.socGamePicks = (cands, gi, max = 3) => {
    // Pinnacle mode: the market (1X2 / double chance) that pays more than Pinnacle's fair price, the most likely first; one per match
    // 1 Up too: its fair price comes from the goals Pinnacle's 1X2 (and the total) imply, with no weight for our model;
    // our model only has to not be clearly below it. Best of the two by probability.
    if (M.SIMPLE) { const pp = c => c.pin != null ? c.pin : c.mk != null ? c.mk : c.pr;
      // 55%+ (no coin flips), and the favourite's "o empate" counts even when our feed has no price for it (estimated from
      // Pinnacle; shown with ≈). Dec 18: Lazio o empate (70%) was missing, so Frosinone o empate (54%) came out as the pick.
      const c = cands.filter(x => M.socOk(x) && pp(x) >= 0.55).sort((a, b) => pp(b) - pp(a))[0]; if (c && c.pin == null && c.mk != null) c.pr = +c.mk.toFixed(3);
      const lk = gi && M.LOCK[gi.id], lc = lk && cands.find(x => x.k === lk.k && x.side === lk.side && M.socOk(x));
      if (lc && lc !== c) { if (lc.pin == null && lc.mk != null) lc.pr = +lc.mk.toFixed(3); return [{c: lc, tier: "pin", alt: c ? {lbl: c.lbl, p: pp(c), price: c.p} : {none: 1}}]; }
      return c ? [{c, tier: "pin"}] : []; }
    if (M.PIN) { const c = cands.filter(M.pinPass).sort((a, b) => b.pr - a.pr)[0];
      let u = null; if (gi && gi.pin && gi.mkL && !(gi.H && gi.A && Math.min(gi.H.n, gi.A.n) < 6)) for (const sd of ["H", "A"]) {
        const pr = sd === "H" ? M.everAhead(gi.mkL.h, gi.mkL.a, 1) : M.everAhead(gi.mkL.a, gi.mkL.h, 1), pm = sd === "H" ? M.everAhead(gi.lh, gi.la, 1) : M.everAhead(gi.la, gi.lh, 1);
        if (pr >= 0.70 && pm >= pr - 0.08 && (!u || pr > u.pr)) u = {side: sd, pr: +pr.toFixed(3), pin: 1}; }
      if (u && (!c || u.pr > c.pr + 0.05)) return [{up1: u, tier: "pin"}];
      return c ? [{c, tier: "pin"}] : u ? [{up1: u, tier: "pin"}] : []; }
    const all0 = cands;
    // Paused types only show when this match backs them strongly (M.matchBacked); a match that contradicts a pick drops it
    cands = cands.filter(c => (M.gateOn(M.socGK(c)) || M.matchBacked(c)) && !(c.sup != null && c.sup < 0.5));
    const main = M.socGamePick(cands, gi);
    // A clear favourite at a fair price beats an estimated 1 Up
    if (main && main.up1) { const lk = M.socLikely(all0, gi); if (lk) return [{c: lk, tier: "likely"}]; }
    // No team pick: the backed player picks (if any) still show, so the match list and the top never disagree
    if (!main) { if (gi && gi.H && gi.A && Math.min(gi.H.n, gi.A.n) < 6) return []; const seen = new Set(), out = [];
      const lk = M.socLikely(all0, gi); if (lk) { out.push({c: lk, tier: "likely"}); seen.add(fam(lk)); }
      const rd = lk ? null : M.socRead(all0, gi); if (rd) { out.push({c: rd, tier: "read"}); seen.add(fam(rd)); }
      for (const c of M.socBacked(cands, gi).filter(M.isPl)) { if (out.length >= 2 || seen.has(fam(c))) continue; seen.add(fam(c)); out.push({c, tier: M.socOk(c) ? "solid" : "fair", pl: 1}); } return out; }
    const out = [main], seen = new Set(main.c ? [fam(main.c)] : ["up1"]), B = M.socBacked(cands, gi);
    let npl = 0;
    for (const c of [...B.filter(c => !M.isPl(c)), ...B.filter(M.isPl)]) { if (out.length >= max) break; if (main.c === c || seen.has(fam(c))) continue;
      if (M.isPl(c) && npl >= 2) continue; if (M.isPl(c)) npl++; seen.add(fam(c)); out.push({c, tier: M.socOk(c) ? "solid" : "fair"}); }
    return out; };
  // 🛡️ Safest picks: only low-risk markets (double chance, a team scoring / a team under its goal line), 72%+, our model and the
  // book within 4 points (nobody "sees more"), full history of both teams and no real substitutes on the side the pick depends on
  M.socSafe = (cands, gi, g) => { if (M.PIN) return []; if (!gi || !gi.H || !gi.A || Math.min(gi.H.n, gi.A.n) < 6) return []; cands = cands.filter(c => M.gateOn(M.socGK(c)));
    const subs = k => { const x = g && g.xi && g.xi[k]; return x ? x.miss.length - (x.depth || 0) : 0; }, fav = gi.fav;
    // Since Nov 10: at 1.18-1.29 a pick must hit 80%+ to win money and they were hitting 75%: only 1.30+ or a very high estimate (78%+)
    return cands.filter(c => c.p && c.p >= 1.18 && c.pr >= 0.72 && (c.p >= 1.3 || c.pr >= 0.78) && c.mk != null && Math.abs(c.pm - c.mk) <= 0.04 && !c.thin && c.al !== 0 && M.socAligned(c, fav) &&
      ((c.k === "dc" && subs(c.side === "1X" ? "h" : "a") < 3) || (c.k === "tt" && ((c.side === "U" && subs(c.team === "H" ? "h" : "a") < 6) || (c.side === "O" && c.line === 0.5 && subs(c.team === "H" ? "h" : "a") < 3)))))
      .sort((a, b) => b.pr - a.pr).slice(0, 1); };
  // NBA: unders of main-role players, 66%+, model and book within 5 points, not questionable, the usual (median) well under the line
  M.nbaSafe = (cands) => M.PIN ? [] : cands.filter(c => c.p && c.s === "under" && c.role !== 0 && !c.q && !c.out && c.pr >= 0.66 && c.pm != null && c.mkB != null && Math.abs(c.pm - c.mkB) <= 0.05 && c.md10 != null && c.md10 <= c.l - Math.max(0.5, c.l * 0.12))
    .sort((a, b) => b.pr - a.pr);
  // Best 2- and 3-leg parlays from the safest picks (different games): highest chance that all legs hit
  M.safeParlays = list => { const out = [], L = list.slice(0, 8);
    for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) { if (L[i].g === L[j].g) continue; out.push([L[i], L[j]]);
      for (let k = j + 1; k < L.length; k++) if (L[k].g !== L[i].g && L[k].g !== L[j].g) out.push([L[i], L[j], L[k]]); }
    const pr = a => a.reduce((s, c) => s * c.pr, 1), pz = a => a.reduce((s, c) => s * c.p, 1);
    const best = n => out.filter(a => a.length === n).sort((a, b) => pr(b) - pr(a))[0];
    return [best(2), best(3)].filter(Boolean).map(a => ({legs: a, pr: pr(a), p: pz(a)})); };
  M.socTop = (cands, gamesById, lg, n = 10) => { const out = [], per = {};
    for (const c of cands.filter(c => c.p && M.socOk(c)).sort((a, b) => M.socScore(b) - M.socScore(a))) { if (lg && gamesById[c.g].lg !== lg) continue; if (per[c.g]) continue; per[c.g] = 1; out.push(c); if (out.length === n) break; }
    return out; };

  if (typeof module !== "undefined" && module.exports) module.exports = M; else root.M = M;
})(typeof window !== "undefined" ? window : globalThis);
