import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins/magic-link";

// FGG worker: static assets first, plus a tiny D1-backed wall API.
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function noStore(resp) {
  const h = new Headers(resp.headers);
  h.set("cache-control", "no-store");
  return new Response(resp.body, { status: resp.status, headers: h });
}

const AVATARS = ["🙂", "🌟", "💃", "🚀", "🎨", "🦊", "🔥"];

let dbReady = false;
async function dashToken(key) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(String(key)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, enc.encode("fgauth-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function safeEq(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b))),
  ]);
  const va = new Uint8Array(ha), vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function dashOk(req, env) {
  if (!env.AUTH_KEY) return false;
  const m = (req.headers.get("cookie") || "").match(/fgauth=([a-f0-9]{64})/);
  if (!m) return false;
  return safeEq(m[1], await dashToken(env.AUTH_KEY));
}

function monthMeta(period) {
  const d = new Date(period + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);
  return { days: d.getUTCDate() };
}

function arrays(rows) {
  const dayTo = (json, idx) => {
    const a = JSON.parse(json || "[]");
    return (i) => (a[i] == null ? 0 : a[i]);
  };
  return { dayTo };
}

// Rebuild a month's daily arrays from report_metrics and store as one report_months row.
async function compactMonth(env, domain, month) {
  await ensureDb(env);
  const { days: nDays } = monthMeta(month);
  const rows = (await env.DB.prepare("SELECT day, clicks, impressions, position, visits, requests, bytes FROM report_metrics WHERE domain = ? AND day >= ? AND day <= ? ORDER BY day")
    .bind(domain, month + "-01", month + "-" + String(nDays).padStart(2, "0")).all()).results || [];
  const cl = [], im = [], vs = [], rq = [], by = [];
  let cClicks = 0, cImpr = 0, cVisits = 0, cReq = 0, cBytes = 0, pSum = 0;
  for (let i = 0; i < nDays; i++) {
    const r = rows.find((x) => Number(x.day.slice(8)) === i + 1) || {};
    cl.push(Number(r.clicks) || 0);
    im.push(Number(r.impressions) || 0);
    vs.push(Number(r.visits) || 0);
    rq.push(Number(r.requests) || 0);
    by.push(Number(r.bytes) || 0);
    cClicks += Number(r.clicks) || 0;
    cImpr += Number(r.impressions) || 0;
    cVisits += Number(r.visits) || 0;
    cReq += Number(r.requests) || 0;
    cBytes += Number(r.bytes) || 0;
    pSum += (Number(r.position) || 0) * (Number(r.impressions) || 0);
  }
  const pos = cImpr > 0 ? pSum / cImpr : 0;
  await env.DB.prepare("INSERT INTO report_months (domain, month, days, clicks_arr, impressions_arr, visits_arr, requests_arr, bytes_arr, clicks, impressions, visits, requests, bytes, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, month) DO UPDATE SET days = excluded.days, clicks_arr = excluded.clicks_arr, impressions_arr = excluded.impressions_arr, visits_arr = excluded.visits_arr, requests_arr = excluded.requests_arr, bytes_arr = excluded.bytes_arr, clicks = excluded.clicks, impressions = excluded.impressions, visits = excluded.visits, requests = excluded.requests, bytes = excluded.bytes, position = excluded.position")
    .bind(domain, month, nDays, JSON.stringify(cl), JSON.stringify(im), JSON.stringify(vs), JSON.stringify(rq), JSON.stringify(by), cClicks, cImpr, cVisits, cReq, cBytes, pos).run();
  return { clicks: cClicks, impressions: cImpr, visits: cVisits, requests: cReq, bytes: cBytes, position: pos, days: nDays };
}

const fmtB2 = (b) => {
  if (!b) return "0 B";
  const f = (x) => x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2);
  return b >= 1024 ** 3 ? f(b / 1024 ** 3) + " GB" : b >= 1024 ** 2 ? f(b / 1024 ** 2) + " MB" : b >= 1024 ? f(b / 1024) + " KB" : Math.round(b) + " B";
};

async function renderTrend(env, domain, stat) {
  const rows = (await env.DB.prepare("SELECT month, clicks, impressions, visits, requests, bytes, position FROM report_months WHERE domain = ? ORDER BY month").bind(domain).all()).results || [];
  const spd = (await env.DB.prepare("SELECT month, score FROM report_speed WHERE domain = ? AND strategy = 'mobile'").bind(domain).all()).results || [];
  const scoreBy = {};
  for (const s of spd) if (s.score) scoreBy[s.month] = s.score;
  const STATS = { clicks: "clicks", impressions: "impressions", ctr: "CTR", position: "avg position", visits: "visits", requests: "requests", bytes: "bytes served", score: "Pagespeed score" };
  const key = Object.prototype.hasOwnProperty.call(STATS, stat) ? stat : "clicks";
  const pts = rows.map((r) => {
    let v = 0;
    if (key === "ctr") v = r.impressions > 0 ? (r.clicks / r.impressions) * 100 : 0;
    else if (key === "position") v = r.position || 0;
    else if (key === "score") v = scoreBy[r.month] || 0;
    else v = r[key] || 0;
    return { m: r.month, v };
  }).filter((p2) => key !== "score" || p2.v > 0);
  const fmtV = (v) => key === "bytes" ? fmtB2(v) : key === "ctr" ? v.toFixed(1) + "%" : key === "position" ? v.toFixed(1) : Math.round(v).toLocaleString();
  const max = Math.max(1, ...pts.map((p2) => p2.v));
  const peak = pts.reduce((a, p2) => (p2.v > a.v ? p2 : a), { v: 0, m: "" });
  const bars = pts.map((p2) =>
    '<div class="bw" title="' + p2.m + " \u2014 " + fmtV(p2.v) + '"><div class="bar" style="height:' + Math.max(2, (p2.v / max) * 100) + '%"></div><span class="lbl">' + p2.m + '</span></div>').join("");
  const picker = Object.keys(STATS).map((k) => '<a class="' + (k === key ? "on" : "") + '" href="/api/reports/trend?domain=' + domain + '&stat=' + k + '">' + STATS[k] + '</a>').join("");
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>trend \u2014 ' + domain + '</title><style>'
    + 'body{margin:0;padding:22px 20px;background:#fafafa;color:#22252a;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif}'
    + 'h1{font-size:18px;margin:0 0 2px}.sub{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8a8f98;margin-bottom:14px}'
    + '.pick{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 16px}.pick a{font-size:11.5px;padding:5px 10px;border:1px solid #e4e4e7;border-radius:999px;color:#22252a;text-decoration:none;background:#fff}.pick a.on{background:#22252a;color:#fff;border-color:#22252a}'
    + '.chart{display:flex;align-items:flex-end;gap:3px;height:190px;padding:8px 2px 0;border-bottom:1px solid #e4e4e7}.bw{flex:1;min-width:8px;height:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center}.bar{width:100%;background:#22252a;border-radius:2px 2px 0 0}.lbl{font-size:8.5px;color:#8a8f98;margin-top:4px;transform:rotate(-55deg);transform-origin:top center;height:26px}'
    + '.peak{margin:14px 2px 0;font-size:11px;color:#8a8f98}</style></head><body>'
    + '<h1>' + domain + '</h1><div class="sub">trend \u2014 by month \u2014 ' + STATS[key] + '</div>'
    + '<div class="pick">' + picker + '</div>'
    + (pts.length ? '<div class="chart">' + bars + '</div><div class="peak">peak ' + fmtV(peak.v) + ' (' + peak.m + ')</div>' : '<p class="peak">no data yet</p>')
    + '</body></html>';
}

async function archiveReport(env, domain, period, origin, s, admin, dry, linkMap) {
  let html = await renderPeriodReport(env, domain, period);
  if (!html) return null;
  const known = (await env.DB.prepare("SELECT period_start, period_end, token FROM reports WHERE domain = ? AND token IS NOT NULL ORDER BY id DESC").bind(domain).all()).results || [];
  const map = { ...(linkMap || {}) };
  for (const k of known) {
    const per = k.period_start.slice(0, 7) === k.period_end ? k.period_end
      : k.period_end.slice(0, 4) + "-Q" + (Math.floor((Number(k.period_end.slice(5, 7)) - 1) / 3) + 1);
    if (!map[per]) map[per] = k.token;
  }
  for (const [m, tok] of Object.entries(map)) {
    html = html.split("/api/reports/view?domain=" + domain + "&period=" + m + '"').join("/reports/" + tok + '"');
  }
  html = html.replace(/<a href="\/api\/reports\/view\?[^"]*"[^>]*>([^<]*)<\/a>/g, "$1");
  const token = crypto.randomUUID();
  const key = "reports/" + domain + "/" + period + ".html";
  const qm2 = /^(\d{4})-Q([1-4])$/.exec(period);
  const start = qm2 ? qm2[1] + "-" + String((Number(qm2[2]) - 1) * 3 + 1).padStart(2, "0") + "-01" : period + "-01";
  const end = qm2 ? qm2[1] + "-" + String(Number(qm2[2]) * 3).padStart(2, "0") : period;
  const recipients = [...new Set([s.email, ...admin].filter(Boolean))];
  const subject = "Site report \u2014 " + domain + " \u2014 " + period;
  if (!dry) {
    await env.FILES.put(key, html).catch(() => {});
    await env.DB.prepare("INSERT INTO reports (domain, period_start, period_end, recipients, subject, r2_key, token) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(domain, start, end, recipients.join(","), subject, key, token).run();
  }
  return { token, subject, recipients, html };
}

async function buildDigest(env, month, origin, links) {
  const doms = ((await env.DB.prepare("SELECT DISTINCT domain FROM report_months WHERE month = ?").bind(month).all()).results || []).map((r) => r.domain);
  if (!doms.length) return null;
  const MON = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const nice = MON[Number(month.slice(5, 7)) - 1] + " " + month.slice(0, 4);
  const cell = (v, l, pad, color) => '<td style="padding:' + (pad || '10px 12px') + ';text-align:right"><div style="font-size:17px;font-weight:700;color:' + (color || '#22252a') + '">' + v + '</div><div style="font-size:9.5px;letter-spacing:.09em;text-transform:uppercase;color:#8a8f98">' + l + '</div></td>';
  const cards = [];
  for (const domain of doms) {
    const r = (await env.DB.prepare("SELECT clicks, impressions, position, visits, requests, visits_arr FROM report_months WHERE domain = ? AND month = ?").bind(domain, month).first()) || {};
    const sp = (await env.DB.prepare("SELECT score FROM report_speed WHERE domain = ? AND month = ? AND strategy = 'mobile'").bind(domain, month).first()) || {};
    const clicks = r.clicks || 0, impressions = r.impressions || 0;
    const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
    const score = sp.score || null;
    const dot = score == null ? "#8a8f98" : score >= 90 ? "#7e9c82" : score >= 50 ? "#c9963f" : "#b3443c";
    const href = (links && links[domain]) ? origin + "/reports/" + links[domain] : "#";
    const va = JSON.parse(r.visits_arr || "[]");
    let peakV = -1, peakI = -1;
    va.forEach((v, i) => { if ((v || 0) > peakV) { peakV = v || 0; peakI = i; } });
    const peakLabel = (peakI < 0 || peakV <= 0) ? "\u2014" : MON[Number(month.slice(5, 7)) - 1].slice(0, 3) + " " + (peakI + 1);
    cards.push(
      '<table role="presentation" width="100%" style="border-collapse:collapse;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;margin:0 0 14px">'
      + '<tr><td style="padding:14px 16px 2px"><a href="https://' + domain + '" style="color:#7e9c82;text-decoration:none;font-size:15px;font-weight:700">' + domain + '</a></td></tr>'
      + '<tr><td><table role="presentation" width="100%" style="border-collapse:collapse"><tr>'
      + cell(clicks.toLocaleString(), "clicks", "13px 12px 8px") + cell(impressions.toLocaleString(), "impressions", "13px 12px 8px") + cell(peakLabel, "peak day", "13px 12px 8px")
      + '</tr><tr>'
      + cell(r.position ? r.position.toFixed(1) : "\u2014", "position", "2px 12px 10px") + cell((r.visits || 0).toLocaleString(), "visits", "2px 12px 10px")
      + cell(score == null ? "\u2014" : String(score), "speed", "2px 12px 10px")
      + '</tr></table></td></tr>'
      + '<tr><td style="padding:4px 16px 16px;text-align:right"><a href="' + href + '" style="display:inline-block;background:#7e9c82;color:#ffffff;text-decoration:none;font-size:12.5px;font-weight:700;padding:9px 16px;border-radius:8px">View full report \u2192</a></td></tr>'
      + '</table>');
  }
  const html = '<div style="background:#f4f4f5;padding:24px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">'
    + '<table role="presentation" width="600" align="center" style="width:100%;max-width:600px;border-collapse:collapse">'
    + '<tr><td style="padding:0 4px 18px"><div style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#8a8f98">FGG \u2014 site reports</div>'
    + '<div style="font-size:22px;font-weight:800;color:#22252a;margin-top:2px">' + nice + '</div></td></tr>'
    + cards.join("")
    + '<tr><td style="padding:6px 4px 0;font-size:11px;color:#8a8f98">Monthly digest \u00b7 all sites \u00b7 links open the full report</td></tr>'
    + '</table></div>';
  return { subject: "FGG site reports \u2014 " + nice, html };
}

async function runTick(env, origin, dry, force) {
  const now = new Date();
  const mp = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit" }).formatToParts(now);
  const yMel = Number(mp.find((x) => x.type === "year").value);
  const mMel = Number(mp.find((x) => x.type === "month").value);
  const d = new Date(Date.UTC(yMel, mMel - 2, 1)); // previous Melbourne month
  const lastMonth = d.toISOString().slice(0, 7);
  const qMonth = d.getUTCMonth() + 1;
  const isQuarterEnd = [3, 6, 9, 12].includes(qMonth);
  const quarter = d.getUTCFullYear() + "-Q" + Math.ceil(qMonth / 3);
  // completion flag (Frank 2026-12-08): the row means "done", not "claimed" —
  // it is written after the tasks + emails below; at-least-once, force re-sends.
  if (!dry && !force) {
    const done = await env.DB.prepare("SELECT 1 AS x FROM report_ticks WHERE month = ?").bind(lastMonth).first();
    if (done) return { ok: true, skipped: "already ran for " + lastMonth };
  }
  const sites = (await env.DB.prepare("SELECT domain, coalesce(report_cadence, 'quarterly') AS cadence, coalesce(email, '') AS email FROM sites").all()).results || [];
  const doms = new Set(sites.map((s) => s.domain));
  for (const r of (await env.DB.prepare("SELECT DISTINCT domain FROM report_months").all()).results || []) doms.add(r.domain);
  const admin = adminSeed(env);
  const sent = [], notes = [], links = {};
  for (const domain of doms) {
    const s = sites.find((x) => x.domain === domain) || { cadence: "quarterly", email: "" };
    // every site's MONTH report is archived for the digest's "View full report"
    const qPer = lastMonth.slice(0, 4) + "-Q" + (Math.floor((Number(lastMonth.slice(5, 7)) - 1) / 3) + 1);
      await archiveReport(env, domain, qPer, origin, s, admin, dry);
      const mArch = await archiveReport(env, domain, lastMonth, origin, s, admin, dry);
      const led = (await env.DB.prepare("SELECT DISTINCT period_start, period_end FROM reports WHERE domain = ?").bind(domain).all()).results || [];
      const pers = new Set();
      for (const k of led) pers.add(k.period_start.slice(0, 7) === k.period_end ? k.period_end : k.period_end.slice(0, 4) + "-Q" + (Math.floor((Number(k.period_end.slice(5, 7)) - 1) / 3) + 1));
      for (const per of pers) { if (per !== lastMonth && per !== qPer) await archiveReport(env, domain, per, origin, s, admin, dry); }
    if (mArch) links[domain] = mArch.token;
    else notes.push(domain + ": no data for " + lastMonth);
    if (s.cadence === "off") continue;
    const period = s.cadence === "monthly" ? lastMonth : (isQuarterEnd ? quarter : null);
    if (!period) continue;
    let arch = null;
    if (period === lastMonth) arch = mArch;
    else {
      // quarter send: archive each month too, and wire the quarter's month
      // links to those token pages (they must open without a login)
      const qm3 = /^(\d{4})-Q([1-4])$/.exec(period);
      const tokByMonth = {};
      if (qm3) {
        for (let i = 0; i < 3; i++) {
          const m = qm3[1] + "-" + String((Number(qm3[2]) - 1) * 3 + 1 + i).padStart(2, "0");
          const ma = (m === lastMonth) ? mArch : await archiveReport(env, domain, m, origin, s, admin, dry);
          if (ma) tokByMonth[m] = ma.token;
        }
      }
      arch = await archiveReport(env, domain, period, origin, s, admin, dry, tokByMonth);
    }
    if (!arch) { notes.push(domain + ": no data for " + period); continue; }
    if (!dry && arch.recipients.length && env.RESEND_API_KEY) {
      await fetch("https://api.resend.com/emails", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY }, body: JSON.stringify({
        from: "Frank Gao <frank@frankg.com.au>", to: arch.recipients, subject: arch.subject,
        html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif"><p>Your site report for <b>' + period + '</b> is ready.</p><p><a href="' + origin + '/reports/' + arch.token + '" style="background:#7e9c82;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">View the report</a></p></div>',
      })}).then(async (rr) => { if (!rr.ok) notes.push("send failed " + rr.status + " for " + domain); }).catch((e) => { notes.push("send error for " + domain + ": " + String(e).slice(0, 120)); });
    }
    sent.push(domain + " \u2192 " + period);
  }
  const digest = await buildDigest(env, lastMonth, origin, links);
  if (!dry && digest && admin.length && env.RESEND_API_KEY) {
    await fetch("https://api.resend.com/emails", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY }, body: JSON.stringify({
      from: "Frank Gao <frank@frankg.com.au>", to: admin, subject: digest.subject, html: digest.html,
    })}).then(async (rr) => { if (!rr.ok) notes.push("digest send failed " + rr.status); }).catch((e) => { notes.push("digest send error: " + String(e).slice(0, 120)); });
  }
  if (!dry) await env.DB.prepare("INSERT OR IGNORE INTO report_ticks (month) VALUES (?)").bind(lastMonth).run();
  return { ok: true, month: lastMonth, quarter: isQuarterEnd ? quarter : null, sent, notes, digestHtml: dry && digest ? digest.html : undefined };
}

async function renderPeriodReport(env, domain, period) {
  await ensureDb(env);
  const C = (t) => (t == null ? 0 : t);
  let months = [];
  let label = "";
  if (period === "current") {
    const cur = await loadRolling(env, domain, 30);
    if (!cur) return null;
    cur.speed = (await env.DB.prepare("SELECT * FROM report_speed WHERE domain = ? ORDER BY month DESC, strategy LIMIT 2").bind(domain).all()).results || [];
    return htmlReport(env, domain, "Last 30 days (to " + cur.dates[cur.dates.length - 1] + ")", cur, await buildNav(env, domain, cur.dates[cur.dates.length - 1].slice(0, 7)));
  }
  const qm = /^(\d{4})-Q([1-4])$/.exec(period);
  if (qm) {
    const yq = Number(qm[1]), qq = Number(qm[2]);
    const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mk = (yy, q2) => [0, 1, 2].map((i) => yy + "-" + String((q2 - 1) * 3 + 1 + i).padStart(2, "0"));
    months = mk(yq, qq);
    label = "Q" + qq + " " + yq + " (" + MON[(qq - 1) * 3] + "\u2013" + MON[(qq - 1) * 3 + 2] + ")";
    const qCur = await loadMonths(env, domain, months);
    if (!qCur) return null;
    qCur.span = 3;
    qCur.quarterly = true;
    qCur.monthLinks = months;
    const sp = (await env.DB.prepare("SELECT * FROM report_speed WHERE domain = ? AND strategy = 'mobile' AND month IN (?, ?, ?)").bind(domain, ...months).all()).results || [];
    qCur.speed = sp.length ? [{ score: Math.round(sp.reduce((a, x) => a + (x.score || 0), 0) / sp.length),
      lcp_ms: Math.round(sp.reduce((a, x) => a + (x.lcp_ms || 0), 0) / sp.length),
      inp_ms: Math.round(sp.reduce((a, x) => a + (x.inp_ms || 0), 0) / sp.length),
      cls: Math.round(sp.reduce((a, x) => a + (x.cls || 0), 0) / sp.length * 1000) / 1000 }] : [];
    const qNav = await buildNav(env, domain, period);
    return htmlReport(env, domain, label, qCur, qNav);
  }
  if (!/^\d{4}-\d{2}$/.test(period)) return null;
  months = [period];
  label = period;
  const cur = await loadMonths(env, domain, months);
  if (cur) cur.speed = (await env.DB.prepare("SELECT * FROM report_speed WHERE domain = ? AND month = ? ORDER BY strategy").bind(domain, period).all()).results || [];
  const nav = await buildNav(env, domain, period);
  return htmlReport(env, domain, label, cur, nav);
}

async function loadMonths(env, domain, months) {
  if (!months.length) return null;
  const inList = months.map(() => "?").join(",");
  const rows = (await env.DB.prepare("SELECT * FROM report_months WHERE domain = ? AND month IN (" + inList + ") ORDER BY month").bind(domain, ...months).all()).results || [];
  if (!rows.length) return null;
  const cl = [], im = [], vs = [], rq = [], dates = [];
  let clicks = 0, impressions = 0, visits = 0, requests = 0, bytes = 0, pSum = 0;
  for (const r of rows) {
    const ca = JSON.parse(r.clicks_arr || "[]"), ia = JSON.parse(r.impressions_arr || "[]"), va = JSON.parse(r.visits_arr || "[]"), ra = JSON.parse(r.requests_arr || "[]");
    for (let i = 0; i < ca.length; i++) {
      cl.push(ca[i] || 0); im.push(ia[i] || 0); vs.push(va[i] || 0); rq.push(ra[i] || 0);
      dates.push(r.month + "-" + String(i + 1).padStart(2, "0"));
    }
    clicks += r.clicks; impressions += r.impressions; visits += r.visits; requests += r.requests; bytes += r.bytes; pSum += (r.position || 0) * (r.impressions || 0);
  }
  const pts = async (kind, lim) => (await env.DB.prepare("SELECT label, coalesce(SUM(clicks),0) c, coalesce(SUM(impressions),0) i, coalesce(SUM(visits),0) v, CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) ELSE 0 END p FROM report_breakdowns WHERE domain = ? AND kind = ? AND month IN (" + inList + ") GROUP BY label ORDER BY v DESC, i DESC LIMIT ?").bind(domain, kind, ...months, lim || 8).all()).results || [];
  return {
    months, clicks, impressions, visits, requests, bytes, dates,
    position: impressions > 0 ? pSum / impressions : 0,
    daily: { clicks: cl, impressions: im, visits: vs, requests: rq },
    queries: await pts("query"), pages: await pts("page", 8), devices: await pts("device", 5),
    countries: await pts("country", 8), cfPages: await pts("cfpage", 8), cfCountries: await pts("cfcountry", 8),
    usage: (await env.DB.prepare("SELECT coalesce(SUM(requests),0) q, coalesce(SUM(cpu_ms),0) c, coalesce(SUM(bytes),0) b, coalesce(MAX(r2_bytes),0) r2, coalesce(MAX(r2_objects),0) r2o, coalesce(MAX(d1_bytes),0) d1, coalesce(SUM(kv_ops),0) kv, coalesce(MAX(kv_bytes),0) kvb, coalesce(SUM(r2_reads),0) r2r, coalesce(SUM(r2_writes),0) r2w, coalesce(SUM(d1_reads),0) d1r, coalesce(SUM(d1_writes),0) d1w FROM report_usage WHERE domain = ? AND month IN (" + inList + ")").bind(domain, ...months).first()) || {},
  };
}

// Rolling "current": 30 day-slots ending at the newest data day — newest bar at the
// right edge, the window fills leftwards as history accumulates.
async function loadRolling(env, domain, want) {
  await ensureDb(env);
  const maxRow = await env.DB.prepare("SELECT max(day) AS d FROM report_metrics WHERE domain = ?").bind(domain).first().catch(() => null);
  if (!maxRow || !maxRow.d) return null;
  const end = new Date(maxRow.d + "T00:00:00Z");
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (want - 1));
  const s0 = start.toISOString().slice(0, 10), s1 = maxRow.d;
  const rows = (await env.DB.prepare("SELECT * FROM report_metrics WHERE domain = ? AND day >= ? AND day <= ? ORDER BY day").bind(domain, s0, s1).all()).results || [];
  const byDay = {};
  for (const r of rows) byDay[r.day] = r;
  const daily = { clicks: [], impressions: [], visits: [], requests: [] };
  const dates = [];
  let clicks = 0, impressions = 0, visits = 0, requests = 0, bytes = 0, pSum = 0;
  for (let i = 0; i < want; i++) {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const r = byDay[iso] || {};
    const c = Number(r.clicks) || 0, im2 = Number(r.impressions) || 0, v2 = Number(r.visits) || 0, q2 = Number(r.requests) || 0;
    daily.clicks.push(c); daily.impressions.push(im2); daily.visits.push(v2); daily.requests.push(q2);
    dates.push(iso);
    clicks += c; impressions += im2; visits += v2; requests += q2;
    bytes += Number(r.bytes) || 0;
    pSum += (Number(r.position) || 0) * im2;
  }
  const pts = async (kind, lim) => (await env.DB.prepare("SELECT label, coalesce(SUM(clicks),0) c, coalesce(SUM(impressions),0) i, coalesce(SUM(visits),0) v, CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) ELSE 0 END p FROM report_points WHERE domain = ? AND kind = ? AND day >= ? AND day <= ? GROUP BY label ORDER BY v DESC, i DESC LIMIT ?").bind(domain, kind, s0, s1, lim || 8).all()).results || [];
  return {
    clicks, impressions, visits, requests, bytes, dates,
    position: impressions > 0 ? pSum / impressions : 0,
    daily,
    queries: await pts("query"), pages: await pts("page", 8), devices: await pts("device", 5),
    countries: await pts("country", 8), cfPages: await pts("cfpage", 8), cfCountries: await pts("cfcountry", 8),
    usage: (await env.DB.prepare("SELECT coalesce(SUM(requests),0) q, coalesce(SUM(cpu_ms),0) c, coalesce(SUM(bytes),0) b, coalesce(MAX(r2_bytes),0) r2, coalesce(MAX(r2_objects),0) r2o, coalesce(MAX(d1_bytes),0) d1, coalesce(SUM(kv_ops),0) kv, coalesce(MAX(kv_bytes),0) kvb, coalesce(SUM(r2_reads),0) r2r, coalesce(SUM(r2_writes),0) r2w, coalesce(SUM(d1_reads),0) d1r, coalesce(SUM(d1_writes),0) d1w FROM report_usage WHERE domain = ? AND month >= ? AND month <= ?").bind(domain, s0.slice(0, 7), s1.slice(0, 7)).first()) || {},
  };
}

async function buildNav(env, domain, period) {
  const rows = (await env.DB.prepare("SELECT period_start, period_end FROM reports WHERE domain = ? ORDER BY id DESC").bind(domain).all()).results || [];
  const perOf = (k) => k.period_start.slice(0, 7) === k.period_end ? k.period_end
    : k.period_end.slice(0, 4) + "-Q" + (Math.floor((Number(k.period_end.slice(5, 7)) - 1) / 3) + 1);
  const seen = new Set(), months = [];
  for (const k of rows) {
    const per = perOf(k);
    if (!seen.has(per)) { seen.add(per); if (!/^\d{4}-Q[1-4]$/.test(per)) months.push(per); }
  }
  months.sort();
  const link = (per) => '<a href="/api/reports/view?domain=' + domain + '&period=' + per + '" style="color:#8a8f98">' + per + '</a>';
  const bold = (per) => '<b style="color:#22252a">' + per + '</b>';
  const qOf = (m) => m.slice(0, 4) + "-Q" + (Math.floor((Number(m.slice(5, 7)) - 1) / 3) + 1);
  const mStep = (m, d) => { const dt = new Date(m + "-01T00:00:00Z"); dt.setUTCMonth(dt.getUTCMonth() + d); return dt.toISOString().slice(0, 7); };
  const qStep = (q, d) => { const tn = Number(q.slice(0, 4)) * 4 + (Number(q.slice(6)) - 1) + d; return Math.floor(tn / 4) + "-Q" + ((tn % 4) + 1); };
  const isQ = /^\d{4}-Q[1-4]$/.test(period);
  let parts = [];
  for (let d = -2; d <= 2; d++) {
    const per = isQ ? qStep(period, d) : mStep(period, d);
    if (per === period) parts.push(bold(per));
    else if (seen.has(per)) parts.push(link(per));
  }
  if (isQ) {
    const mm = months.filter((m) => qOf(m) === period);
    if (mm.length) parts.push('<a href="/api/reports/view?domain=' + domain + '&period=' + mm[mm.length - 1] + '" style="color:#8a8f98">monthly</a>');
  } else {
    parts.push('<a href="/api/reports/view?domain=' + domain + '&period=' + qOf(period) + '" style="color:#8a8f98">quarterly</a>');
  }
  return '<div class="period">' + parts.join(' · ') + '</div>';
}

function htmlReport(env, domain, label, cur, nav) {
  if (!cur) return null;
  const C = (t) => (t == null ? 0 : t);
  const ctr = cur.impressions > 0 ? (cur.clicks / cur.impressions * 100).toFixed(1) + "%" : "—";
  const pos = C(cur.position).toFixed(1);
  const GB = 1024 * 1024 * 1024;
  const MB = 1024 * 1024;
  const fmtBytes = (b) => {
    if (!b) return "0 B";
    const f = (x) => x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2);
    return b >= GB ? f(b / GB) + " GB" : b >= MB ? f(b / MB) + " MB" : b >= 1024 ? f(b / 1024) + " KB" : Math.round(b) + " B";
  };
  const span = cur.span || 1;
  const LQ = (n) => fmtSig(n * span).replace(/\.00?(?= )/, "");
  const speedPanel = (rws) => {
    if (!rws || !rws.length) return "";
    const dot = (v, th) => "<span style=\"color:" + (v <= th[0] ? "#7e9c82" : v <= th[1] ? "#c9963f" : "#b3443c") + "\">●</span>";
    const s = rws[0];
    const scd = s.score >= 90 ? "#7e9c82" : s.score >= 50 ? "#c9963f" : "#b3443c";
    return "<div class=\"panel g\"><h2>PageSpeed <span style=\"font-size:9px;color:#8a8f98\">(Lighthouse, mobile)</span></h2><div class=\"in\"><table>"
      + "<tr><td>score</td><td class=\"num\">" + s.score + "/100</td><td class=\"num\"><span style=\"color:" + scd + "\">●</span></td></tr>"
      + "<tr><td>LCP <span style=\"color:#8a8f98\">(biggest object)</span></td><td class=\"num\">" + (s.lcp_ms / 1000).toFixed(1) + " s</td><td class=\"num\">" + dot(s.lcp_ms, [2500, 4000]) + "</td></tr>"
      + "<tr><td>INP <span style=\"color:#8a8f98\">(tap reaction)</span></td><td class=\"num\">" + s.inp_ms + " ms</td><td class=\"num\">" + dot(s.inp_ms, [200, 500]) + "</td></tr>"
      + "<tr><td>CLS <span style=\"color:#8a8f98\">(page sliding)</span></td><td class=\"num\">" + s.cls + "</td><td class=\"num\">" + dot(s.cls, [0.1, 0.25]) + "</td></tr>"
      + "</table></div></div>";
  };
  const fmtSig = (v) => {
    if (!v) return "0";
    const a = Math.abs(v);
    const u = a >= 1e9 ? [1e9, " B"] : a >= 1e6 ? [1e6, " M"] : a >= 1e3 ? [1e3, " K"] : [1, ""];
    const x = v / u[0];
    return x.toFixed(x >= 100 ? 0 : x >= 10 ? 1 : 2) + u[1];
  };
  const rows = (arr, cols) => (arr && arr.length ? arr.map((x) => "<tr>" + cols(x) + "</tr>").join("") : '<tr><td colspan="4" style="color:#8a8f98">— no data —</td></tr>');
  const bars = (arr) => {
    const peak = Math.max(1, ...arr);
    return arr.map((v, i) => '<div class="b" title="day ' + (i + 1) + ": " + v + '" style="height:' + Math.max(3, Math.round(v / peak * 74)) + 'px"></div>').join("");
  };
  const peakOf = (arr) => {
    const p = Math.max(...arr);
    return { val: p, idx: arr.indexOf(p) };
  };
  const mkDiv = (dates, i, color) => {
    if (!dates || i <= 0) return "";
    const m = dates[i].slice(0, 7), pm = dates[i - 1].slice(0, 7);
    if (m === pm) return "";
    const nm = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(m.slice(5, 7)) - 1];
    return '<div class="mdiv" style="border-color:' + color + '"><i>' + nm + "</i></div>";
  };
  const spark = (arr, color, dates) => {
    const peak = Math.max(1, ...arr);
    return '<div class="spark" style="--bar:' + color + '"><div class="plot">' + arr.map((v, i) => mkDiv(dates, i, color) + '<div class="bwrap" data-i="' + i + '" title="' + (dates ? dates[i] : "day " + (i + 1)) + ": " + v + '"><div class="b" style="height:' + Math.max(2, (v / peak) * 100).toFixed(1) + '%"></div></div>').join("") + '</div></div><div class="dayinfo"></div>';
  };
  // nested: green impression bar with a black click-bar overlaying its bottom clicks/impressions fraction
  const nested = (impr, clicks, dates) => {
    const peak = Math.max(1, ...impr);
    return '<div class="spark nested"><div class="plot">' + impr.map((iv, i) => {
      const cv = clicks[i] || 0;
      const h = Math.max(2, (iv / peak) * 100);
      const frac = iv > 0 ? Math.min(1, cv / iv) : 0;
      return mkDiv(dates, i, "#9dc4a3") + '<div class="bwrap" data-i="' + i + '" title="' + (dates ? dates[i] : "day " + (i + 1)) + ": " + cv + " clicks / " + iv + ' impressions"><div class="b impr" style="height:' + h.toFixed(1) + '%"></div><div class="b clk" style="height:' + (frac * h).toFixed(1) + '%"></div></div>';
    }).join("") + '</div></div><div class="dayinfo"></div>';
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Site report — ${domain} — ${label}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: "Helvetica Neue", Arial, sans-serif; color: #22252a; background: #fff; padding: 28px 22px 34px; }
  .sheet { max-width: 1100px; margin: 0 auto; }
  .kick { font-size: 10px; letter-spacing: 0.18em; text-transform: uppercase; color: #8a8f98; display: flex; gap: 12px; flex-wrap: wrap; }
  h1 { font-size: 26px; letter-spacing: -0.01em; margin: 6px 0 12px; }
  .period { font-size: 10px; letter-spacing: 0.18em; color: #8a8f98; padding: 6px 2px 8px; margin-bottom: 20px; line-height: 1.8; }
  .period a, .period b { display: inline-block; padding: 7px 5px; }
  .dayinfo { min-height: 13px; font-size: 9.5px; letter-spacing: .06em; color: #8a8f98; padding: 2px 4px 0; }
  .bwrap.sel, .plot .b.sel { outline: 2px solid #22252a; outline-offset: 1px; }
  .kpis { display: grid; grid-template-columns: repeat(6, 1fr); gap: 10px; margin-bottom: 16px; }
  .kpi { border: 1.5px solid #22252a; padding: 8px 10px; }
  .kpi.g { border-top: 4px solid #9dc4a3; }
  .kpi.c { border-top: 4px solid #e9b38c; }
  .kpi .l { font-size: 9.5px; letter-spacing: 0.13em; text-transform: uppercase; color: #8a8f98; }
  .kpi .v { font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
  @media (max-width: 800px) { .cols { grid-template-columns: 1fr; } .kpis { grid-template-columns: repeat(3, 1fr); } }
  .panel { border: 1.5px solid #22252a; margin-bottom: 14px; }
  .panel h2 { font-size: 11px; letter-spacing: 0.14em; text-transform: uppercase; padding: 6px 10px; border-bottom: 1.5px solid #22252a; }
  .panel.g h2 { background: #b8d8be; }
  .panel.c h2 { background: #f6dcc4; }
  .panel .in { padding: 8px 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  td { padding: 3px 2px; border-bottom: 1px solid #e6e8eb; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.sub { padding-left: 14px; color: #6b7280; }
  th { font-size: 9.5px; letter-spacing: 0.1em; text-transform: uppercase; color: #8a8f98; text-align: left; padding: 3px 2px; }
  th.num { text-align: right; }
  .spark { display: flex; align-items: stretch; gap: 2px; height: 168px; padding: 10px 2px 0; }
  .spark .b { flex: 1; background: var(--bar, #22252a); min-width: 3px; }
  .spark.nested { align-items: stretch; }
  .plot { flex: 1; display: flex; align-items: flex-end; gap: 2px; }
  .bwrap { flex: 1; min-width: 3px; height: 100%; position: relative; display: flex; align-items: flex-end; }
  .bwrap .b.impr { background: #9dc4a3; width: 100%; }
  .bwrap .b.clk { background: #22252a; width: 100%; position: absolute; left: 0; bottom: 0; }
  .mdiv { flex: 0 0 14px; border-left: 1px dashed; position: relative; }
  .mdiv i { position: absolute; top: -8px; left: 2px; font-size: 8px; font-style: normal; color: #8a8f98; letter-spacing: .05em; }
  .sparkx { display: flex; justify-content: space-between; font-size: 9px; color: #8a8f98; padding: 3px 2px 2px; }
  footer { margin-top: 14px; border-top: 1.5px solid #22252a; padding-top: 7px; display: flex; justify-content: space-between; font-size: 9.5px; letter-spacing: 0.12em; text-transform: uppercase; color: #8a8f98; }
</style></head><body><div class="sheet">
  <div class="kick"><b>SITE REPORT</b><span>generated ${new Date().toISOString().slice(0, 10)}</span><span style="color:#6b7280">Google ~2d delay · Cloudflare live</span></div>
  <h1>${domain}</h1>
  ${nav || ''}
  <div class="kpis">
    <div class="kpi g"><div class="l">Search clicks</div><div class="v">${cur.clicks}</div></div>
    <div class="kpi g"><div class="l">Impressions</div><div class="v">${cur.impressions.toLocaleString()}</div></div>
    <div class="kpi g"><div class="l">Click rate</div><div class="v">${ctr}</div></div>
    <div class="kpi g"><div class="l">Avg position</div><div class="v">${pos}</div></div>
    <div class="kpi c"><div class="l">Visits</div><div class="v">${cur.visits.toLocaleString()}</div></div>
    <div class="kpi c"><div class="l">Requests</div><div class="v">${cur.requests.toLocaleString()}</div></div>
  </div>
  <div class="cols">
    <div>
      <div class="panel g"><h2>Search by day</h2><div class="in">
        ${nested(cur.daily.impressions, cur.daily.clicks, cur.dates)}
        <div class="sparkx"><span>impressions (green) with clicks (black) inside</span><span>peak ${peakOf(cur.daily.impressions).val} impr · ${peakOf(cur.daily.clicks).val} clicks (${cur.dates[peakOf(cur.daily.impressions).idx]})</span></div></div></div>
      <div class="panel g"><h2>Search — top queries</h2><div class="in"><table><tr><th>query</th><th class="num">clicks</th><th class="num">impr.</th><th class="num">pos</th></tr>${rows(cur.queries, (x) => "<td>" + x.label + '</td><td class="num">' + C(x.c) + '</td><td class="num">' + C(x.i).toLocaleString() + '</td><td class="num">' + C(x.p).toFixed(0) + "</td>")}</table></div></div>
      <div class="panel g"><h2>Search — top pages</h2><div class="in"><table><tr><th>page</th><th class="num">clicks</th><th class="num">impr.</th></tr>${rows(cur.pages, (x) => "<td>" + x.label + '</td><td class="num">' + C(x.c) + '</td><td class="num">' + C(x.i).toLocaleString() + "</td>")}</table></div></div>
      <div class="panel g"><h2>Devices</h2><div class="in"><table><tr><th>device</th><th class="num">clicks</th><th class="num">impr.</th></tr>${rows(cur.devices, (x) => "<td>" + x.label + '</td><td class="num">' + C(x.c) + '</td><td class="num">' + C(x.i).toLocaleString() + "</td>")}</table></div></div>
      <div class="panel g"><h2>Countries</h2><div class="in"><table><tr><th>country</th><th class="num">clicks</th><th class="num">impr.</th></tr>${rows(cur.countries, (x) => "<td>" + x.label + '</td><td class="num">' + C(x.c) + '</td><td class="num">' + C(x.i).toLocaleString() + "</td>")}</table></div></div>
      ${speedPanel(cur.speed)}
    </div>
    <div>
      <div class="panel c"><h2>Visits by day <span style="font-size:9px;color:#8a8f98">(incl. scanners)</span></h2><div class="in">
        ${spark(cur.daily.visits, "#22252a", cur.dates)}<div class="sparkx"><span>visits</span><span>peak ${peakOf(cur.daily.visits).val} (${cur.dates[peakOf(cur.daily.visits).idx]})</span></div></div></div>
      <div class="panel c"><h2>Top pages — traffic</h2><div class="in"><table><tr><th>page</th><th class="num">visits</th></tr>${rows(cur.cfPages, (x) => "<td>" + x.label + '</td><td class="num">' + C(x.v).toLocaleString() + "</td>")}</table></div></div>
      <div class="panel c"><h2>Countries — traffic</h2><div class="in"><table><tr><th>country</th><th class="num">visits</th></tr>${rows(cur.cfCountries, (x) => "<td>" + x.label + '</td><td class="num">' + C(x.v).toLocaleString() + "</td>")}</table></div></div>
      <div class="panel c"><h2>Workers — usage</h2><div class="in"><table><tr><th>metric</th><th class="num">used</th><th class="num">${cur.quarterly ? "quarterly" : "monthly"}</th><th class="num">%</th></tr>
        <tr><td>bytes served</td><td class="num">${fmtBytes(C(cur.bytes))}</td><td class="num">no limit</td><td class="num">egress free</td></tr>
        <tr><td>invocations</td><td class="num">${fmtSig(C(cur.usage.q))}</td><td class="num">${LQ(10000000)}</td><td class="num">${(C(cur.usage.q) / (10000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td>CPU</td><td class="num">${fmtSig(C(cur.usage.c))} ms</td><td class="num">${LQ(30000000)} ms</td><td class="num">${(C(cur.usage.c) / (30000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td>R2</td><td class="num">${fmtBytes(C(cur.usage.r2))}</td><td class="num">10 GB</td><td class="num">${(C(cur.usage.r2) / (10 * GB) * 100).toFixed(3)}%</td></tr>
        <tr><td class="sub">R2 reads</td><td class="num">${fmtSig(C(cur.usage.r2r))}</td><td class="num">${LQ(10000000)}</td><td class="num">${(C(cur.usage.r2r) / (10000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td class="sub">R2 writes</td><td class="num">${fmtSig(C(cur.usage.r2w))}</td><td class="num">${LQ(1000000)}</td><td class="num">${(C(cur.usage.r2w) / (1000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td>D1${cur.usage.d1x ? ' <span style="color:#8a8f98">(' + cur.usage.d1x + ')</span>' : ""}</td><td class="num">${fmtBytes(C(cur.usage.d1))}</td><td class="num">5 GB</td><td class="num">${(C(cur.usage.d1) / (5 * GB) * 100).toFixed(3)}%</td></tr>
        <tr><td class="sub">D1 rows read</td><td class="num">${fmtSig(C(cur.usage.d1r))}</td><td class="num">${LQ(25000000000)}</td><td class="num">${(C(cur.usage.d1r) / (25000000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td class="sub">D1 rows written</td><td class="num">${fmtSig(C(cur.usage.d1w))}</td><td class="num">${LQ(50000000)}</td><td class="num">${(C(cur.usage.d1w) / (50000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td>KV</td><td class="num">${fmtSig(C(cur.usage.kv))} ops</td><td class="num">${LQ(11000000)}</td><td class="num">${(C(cur.usage.kv) / (11000000 * span) * 100).toFixed(3)}%</td></tr>
        <tr><td class="sub">KV storage</td><td class="num">${fmtBytes(C(cur.usage.kvb))}</td><td class="num">1 GB</td><td class="num">${(C(cur.usage.kvb) / GB * 100).toFixed(3)}%</td></tr>
      </table></div></div>
    </div>
  </div>
  <footer><span>site-report · ${label.toLowerCase()}</span><span>search = Google · traffic = Cloudflare (bots excluded)</span></footer>
</div><script>
(function () {
  var D = ${JSON.stringify({ dates: cur.dates, clicks: cur.daily.clicks, impressions: cur.daily.impressions, visits: cur.daily.visits })};
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-i]');
    if (!b) return;
    var i = Number(b.getAttribute('data-i'));
    document.querySelectorAll('.bwrap.sel, .b.sel').forEach(function (x) { x.classList.remove('sel'); });
    document.querySelectorAll('[data-i="' + i + '"]').forEach(function (x) { x.classList.add('sel'); });
    var txt = (D.dates[i] || ('day ' + (i + 1))) + ' · ' + (D.clicks[i] || 0) + ' clicks · ' + (D.impressions[i] || 0) + ' impressions · ' + (D.visits[i] || 0) + ' visits';
    document.querySelectorAll('.dayinfo').forEach(function (x) { x.textContent = txt; });
  });
})();
</script></body></html>`;
}

async function keyOk(req, env) {
  if (!env.AUTH_KEY) return false;
  const k = req.headers.get("x-fgg-key") || "";
  if (!k) return false;
  return safeEq(k, env.AUTH_KEY);
}

let authInst = null;
function getAuth(env) {
  if (!authInst) {
    authInst = betterAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET,
      baseURL: "https://frankg.com.au",
      trustedOrigins: ["https://frankg.com.au", "https://www.frankg.com.au", "https://fgg.frankgqz.workers.dev"],
      socialProviders: {
        google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, prompt: "select_account" },
      },
      emailAndPassword: { enabled: true },
      plugins: [
        magicLink({
          expiresIn: 60 * 15,
          disableSignUp: true,
          sendMagicLink: async ({ email, url }) => {
            const known = await env.DB.prepare("SELECT id FROM user WHERE lower(email) = lower(?)").bind(String(email)).first();
            if (!known) return;
            const html = '<p>Hi \u2014 here is your sign-in link for the FGG dashboard.</p>' +
              '<p><a href="' + url + '">Sign in to your dashboard</a></p>' +
              '<p>The link works once and expires in 15 minutes. If you did not ask for it, you can ignore this email.</p>';
            await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY },
              body: JSON.stringify({
                from: "Frank Gao <frank@frankg.com.au>",
                to: [email],
                subject: "Your FGG dashboard link",
                text: "Sign in to your FGG dashboard (works once, expires in 15 minutes): " + url,
                html,
              }),
            });
          },
        }),
      ],
      user: {
        additionalFields: {
          role: { type: "string", defaultValue: "client", input: false },
        },
      },
    });
  }
  return authInst;
}

function adminSeed(env) {
  return String(env.ADMIN_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
}

async function adminOk(req, env) {
  if (env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
    const s = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
    if (s && s.user) {
      if (s.user.role === "admin") return s.user;
      const email = String(s.user.email || "").toLowerCase();
      const promote = async () => {
        await env.DB.prepare("UPDATE user SET role = 'admin' WHERE lower(email) = lower(?)").bind(email).run().catch(() => {});
        return s.user;
      };
      if (adminSeed(env).includes(email)) return promote();
      const anyAdmin = await env.DB.prepare("SELECT count(*) AS n FROM user WHERE role = 'admin'").first().catch(() => null);
      if (!anyAdmin || Number(anyAdmin.n) === 0) {
        const oldest = await env.DB.prepare("SELECT email FROM user ORDER BY createdAt ASC, id ASC LIMIT 1").first().catch(() => null);
        if (oldest && String(oldest.email).toLowerCase() === email) return promote();
      }
      return null;
    }
  }
  if (await dashOk(req, env)) return { email: "key", name: "backup key" };
  return null;
}

async function ensureDb(env) {
  if (!dbReady) {
    await (async () => {
      await env.DB.exec("CREATE TABLE IF NOT EXISTS wall (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '🙂', body TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS likes (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL DEFAULT 0)");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS submissions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL, business TEXT NOT NULL, answers TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))");
      await env.DB.exec("INSERT OR IGNORE INTO likes (id, n) VALUES (1, 0)");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS upload_counts (day TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', amount INTEGER NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', session_id TEXT NOT NULL DEFAULT '', created_at TEXT DEFAULT (datetime('now')), paid_at TEXT)");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS sites (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, domain TEXT NOT NULL UNIQUE, build_amount INTEGER NOT NULL DEFAULT 200, build_paid_at TEXT, care_amount INTEGER NOT NULL DEFAULT 200, care_from TEXT, created_at TEXT DEFAULT (datetime('now')))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL, recipients TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', r2_key TEXT NOT NULL DEFAULT '', sent_at TEXT DEFAULT (datetime('now')))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_metrics (domain TEXT NOT NULL, day TEXT NOT NULL, clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (domain, day))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_points (domain TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0, PRIMARY KEY (domain, day, kind, label))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_usage (domain TEXT NOT NULL, month TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0, cpu_ms REAL NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, r2_bytes INTEGER NOT NULL DEFAULT 0, r2_objects INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (domain, month))");
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN r2_bytes INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN r2_objects INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN d1_bytes INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN kv_ops INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN kv_bytes INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN r2_reads INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN r2_writes INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN d1_reads INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("ALTER TABLE report_usage ADD COLUMN d1_writes INTEGER NOT NULL DEFAULT 0").catch(() => {});
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_speed (domain TEXT NOT NULL, month TEXT NOT NULL, strategy TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0, lcp_ms INTEGER NOT NULL DEFAULT 0, inp_ms INTEGER NOT NULL DEFAULT 0, cls REAL NOT NULL DEFAULT 0, fixes TEXT NOT NULL DEFAULT '', PRIMARY KEY (domain, month, strategy))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_ticks (month TEXT PRIMARY KEY, ran_at TEXT DEFAULT (datetime('now')))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_months (domain TEXT NOT NULL, month TEXT NOT NULL, days INTEGER NOT NULL DEFAULT 30, clicks_arr TEXT NOT NULL DEFAULT '[]', impressions_arr TEXT NOT NULL DEFAULT '[]', visits_arr TEXT NOT NULL DEFAULT '[]', requests_arr TEXT NOT NULL DEFAULT '[]', bytes_arr TEXT NOT NULL DEFAULT '[]', clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0, PRIMARY KEY (domain, month))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS report_breakdowns (domain TEXT NOT NULL, month TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, clicks INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0, visits INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0, PRIMARY KEY (domain, month, kind, label))");
      await env.DB.exec("ALTER TABLE sites ADD COLUMN report_cadence TEXT NOT NULL DEFAULT 'quarterly'").catch(() => {});
      await env.DB.exec("ALTER TABLE sites ADD COLUMN revision_state TEXT NOT NULL DEFAULT 'unused'").catch(() => {});
      await env.DB.exec("ALTER TABLE sites ADD COLUMN edit_state TEXT NOT NULL DEFAULT 'none'").catch(() => {});
      await env.DB.exec("ALTER TABLE sites ADD COLUMN edit_note TEXT NOT NULL DEFAULT ''").catch(() => {});
      await env.DB.exec("CREATE TABLE IF NOT EXISTS clients (email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', business TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'paying', created_at TEXT DEFAULT (datetime('now')))");
      await env.DB.exec("CREATE TABLE IF NOT EXISTS site_time (domain TEXT NOT NULL, month TEXT NOT NULL, minutes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (domain, month))");
      await env.DB.exec("ALTER TABLE clients ADD COLUMN status TEXT NOT NULL DEFAULT 'paying'").catch(() => {});
      await env.DB.exec("ALTER TABLE reports ADD COLUMN token TEXT NOT NULL DEFAULT ''").catch(() => {});
      await env.DB.exec("UPDATE reports SET token = lower(hex(randomblob(8))) WHERE token = ''").catch(() => {});
      await env.DB.exec("UPDATE sites SET care_amount = 100 WHERE care_amount = 200 AND domain IN ('ggagency.com.au', 'lumidance.com.au')").catch(() => {});
      await env.DB.prepare("INSERT OR IGNORE INTO sites (email, domain, build_amount, build_paid_at, care_amount, care_from) VALUES (?, ?, 200, '2026-08-30', 200, '2026-08-30')").bind("haylee.trinh@gmail.com", "ggagency.com.au").run().catch(() => {});
      await env.DB.prepare("INSERT OR IGNORE INTO sites (email, domain, build_amount, build_paid_at, care_amount, care_from) VALUES (?, ?, 200, '2026-10-27', 200, '2026-10-27')").bind("haylee.trinh@gmail.com", "lumidance.com.au").run().catch(() => {});
      await env.DB.exec("create table if not exists \"user\" (\"id\" text not null primary key, \"name\" text not null, \"email\" text not null unique, \"emailVerified\" integer not null, \"image\" text, \"createdAt\" date not null, \"updatedAt\" date not null, \"role\" text not null default 'client')");
      await env.DB.exec("create table if not exists \"session\" (\"id\" text not null primary key, \"expiresAt\" date not null, \"token\" text not null unique, \"createdAt\" date not null, \"updatedAt\" date not null, \"ipAddress\" text, \"userAgent\" text, \"userId\" text not null references \"user\" (\"id\") on delete cascade)");
      await env.DB.exec("create table if not exists \"account\" (\"id\" text not null primary key, \"accountId\" text not null, \"providerId\" text not null, \"userId\" text not null references \"user\" (\"id\") on delete cascade, \"accessToken\" text, \"refreshToken\" text, \"idToken\" text, \"accessTokenExpiresAt\" date, \"refreshTokenExpiresAt\" date, \"scope\" text, \"password\" text, \"createdAt\" date not null, \"updatedAt\" date not null)");
      await env.DB.exec("create table if not exists \"verification\" (\"id\" text not null primary key, \"identifier\" text not null, \"value\" text not null, \"expiresAt\" date not null, \"createdAt\" date not null, \"updatedAt\" date not null)");
      try { await env.DB.exec("alter table \"user\" add column \"role\" text not null default 'client'"); } catch {}
      await env.DB.exec("create index if not exists \"session_userId_idx\" on \"session\" (\"userId\")");
      await env.DB.exec("create index if not exists \"account_userId_idx\" on \"account\" (\"userId\")");
      await env.DB.exec("create index if not exists \"verification_identifier_idx\" on \"verification\" (\"identifier\")");
    })();
    dbReady = true;
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/wall" && req.method === "GET") {
        await ensureDb(env);
        const likes = (await env.DB.prepare("SELECT n FROM likes WHERE id = 1").first())?.n ?? 0;
        const { results } = await env.DB.prepare(
          "SELECT id, name, avatar, body, created_at FROM wall ORDER BY id DESC LIMIT 50"
        ).all();
        return json({ likes, comments: results });
      }
      if (url.pathname === "/api/wall" && req.method === "POST") {
        await ensureDb(env);
        const { name = "", body = "", avatar = "🙂" } = await req.json().catch(() => ({}));
        const n = String(name).trim().slice(0, 24);
        const b = String(body).trim().slice(0, 280);
        if (!n || !b) return json({ error: "name and body required" }, 400);
        await env.DB.prepare("INSERT INTO wall (name, avatar, body) VALUES (?, ?, ?)")
          .bind(n, AVATARS.includes(avatar) ? avatar : "🙂", b)
          .run();
        return json({ ok: true }, 201);
      }
      if (url.pathname === "/api/delete" && req.method === "POST") {
        await ensureDb(env);
        const { id } = await req.json().catch(() => ({}));
        const n = Number(id);
        if (!Number.isInteger(n)) return json({ error: "id required" }, 400);
        await env.DB.prepare("DELETE FROM wall WHERE id = ?").bind(n).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/like" && req.method === "POST") {
        await ensureDb(env);
        await env.DB.prepare("UPDATE likes SET n = n + 1 WHERE id = 1").run();
        const likes = (await env.DB.prepare("SELECT n FROM likes WHERE id = 1").first())?.n ?? 0;
        return json({ likes });
      }
      if (url.pathname === "/preferences" || url.pathname === "/preferences/") {
        return Response.redirect(url.origin + "/picks" + url.search, 301);
      }
      if (url.pathname === "/picks" || url.pathname === "/picks/") {
        return noStore(await env.ASSETS.fetch(new Request(new URL("picks.html", url.origin), req)));
      }
      if (url.pathname === "/intake" || url.pathname === "/intake/") {
        return Response.redirect(url.origin + "/picks" + url.search, 301);
      }
      if (url.pathname === "/pay" || url.pathname === "/pay/") {
        return Response.redirect(url.origin + "/payment" + url.search, 301);
      }
      if (url.pathname === "/intake.html") {
        return Response.redirect(url.origin + "/picks" + url.search, 301);
      }
      if (url.pathname === "/favicon.ico") {
        return Response.redirect(url.origin + "/favicon.png", 301);
      }
      if (url.pathname === "/sitemap.xml") {
        const pages = ["/", "/picks", "/payment", "/legal"];
        const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
          + pages.map((p) => "  <url><loc>" + url.origin + p + "</loc></url>").join("\n")
          + "\n</urlset>\n";
        return new Response(xml, { headers: { "content-type": "application/xml", "cache-control": "public, max-age=3600" } });
      }
      if (url.pathname === "/payment" || url.pathname === "/payment/") {
        return noStore(await env.ASSETS.fetch(new Request(new URL("/payment.html", url.origin), req)));
      }
      if (url.pathname === "/api/checkout" && req.method === "GET") {
        // three modes: deposit (fixed $200) - full (server-computed) - custom (clamped)
        const mode = String(url.searchParams.get("mode") || "deposit");
        const email = String(url.searchParams.get("email") || "").slice(0, 160);
        const name = String(url.searchParams.get("name") || "").slice(0, 120);
        const note = String(url.searchParams.get("note") || "").slice(0, 120);
        const PRICES = { fancy: 200, math: 50, db: 50, cms: 100, shop: 100, login: 100 };
        const ids = String(url.searchParams.get("ids") || "").split(",").map((x) => x.trim()).filter(Boolean);
        const rev = Math.max(0, parseInt(url.searchParams.get("rev") || "2", 10) || 0);
        const pages = Math.max(1, parseInt(url.searchParams.get("pages") || "1", 10) || 1);
        let full = 200;
        for (const id of ids) if (PRICES[id]) full += PRICES[id];
        full += Math.max(0, rev - (ids.includes("fancy") ? 3 : 2)) * 50;
        full += Math.max(0, pages - 5) * 50;
        if (url.searchParams.get("rush") === "1") full += 100;
        let amount, what;
        if (mode === "care") { amount = 100; what = "care \u2014 billed every 6 months"; }
        else if (mode === "full") { amount = full; what = "website build \u2014 paid in full"; }
        else if (mode === "custom") {
          const n = Math.round(Number(url.searchParams.get("amount") || "0"));
          if (!(n >= 1 && n <= 20000)) return Response.redirect(url.origin + "/payment?pay=cancelled", 302);
          amount = n; what = "website build \u2014 custom amount";
        } else { amount = 200; what = "website build deposit (balance billed later)"; }
        await ensureDb(env);
        let payId = 0;
        try {
          const ins = await env.DB.prepare("INSERT INTO payments (email, name, note, amount, mode, status) VALUES (?, ?, ?, ?, ?, 'pending')").bind(email, name, note, amount, mode).run();
          payId = ins && ins.meta && ins.meta.last_row_id;
        } catch {}
        const origin = url.origin;
        if (!env.STRIPE_SECRET_KEY) return Response.redirect(origin + "/payment?pay=unavailable", 302);
        const body = new URLSearchParams({
          mode: mode === "care" ? "subscription" : "payment",
          "line_items[0][quantity]": "1",
          "line_items[0][price_data][currency]": "aud",
          "line_items[0][price_data][unit_amount]": String(amount * 100),
          "line_items[0][price_data][product_data][name]": "FGG \u2014 " + what + (note ? " (" + note + ")" : ""),
          success_url: origin + "/paid?session={CHECKOUT_SESSION_ID}",
          cancel_url: origin + "/payment?pay=cancelled",
        });
        if (mode === "care") { body.set("line_items[0][price_data][recurring][interval]", "month"); body.set("line_items[0][price_data][recurring][interval_count]", "6"); }
        if (email) body.set("customer_email", email);
        const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
          method: "POST",
          headers: {
            authorization: "Bearer " + env.STRIPE_SECRET_KEY,
            "content-type": "application/x-www-form-urlencoded",
          },
          body,
        });
        const sess = await r.json().catch(() => null);
        if (sess && sess.id && payId) {
          await env.DB.prepare("UPDATE payments SET session_id = ? WHERE id = ?").bind(String(sess.id), payId).run().catch(() => {});
        }
        if (!sess || !sess.url) return Response.redirect(origin + "/payment?pay=unavailable", 302);
        return Response.redirect(sess.url, 302);
      }
      if (url.pathname === "/dashboard" || url.pathname === "/dashboard/") {
        return noStore(await env.ASSETS.fetch(new Request(new URL("/dashboard.html", url.origin), req)));
      }
      if (url.pathname.startsWith("/api/auth/")) {
        await ensureDb(env);
        return getAuth(env).handler(req);
      }
      if (url.pathname === "/api/dash-logout" && req.method === "POST") {
        const h = new Headers({ "content-type": "application/json" });
        h.append("set-cookie", "fgauth=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
        h.append("set-cookie", "__Secure-better-auth.session_token=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: h });
      }
      if (url.pathname === "/api/dash-login" && req.method === "POST") {
        if (!env.AUTH_KEY) return json({ error: "dashboard not configured" }, 503);
        const d = await req.json().catch(() => ({}));
        if (!(await safeEq(String(d.key || ""), env.AUTH_KEY))) return json({ error: "nope" }, 401);
        const token = await dashToken(env.AUTH_KEY);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: {
          "content-type": "application/json",
          "set-cookie": "fgauth=" + token + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000",
        } });
      }
      if (url.pathname === "/paid") {
        const sid = String(url.searchParams.get("session") || "");
        if (sid && env.STRIPE_SECRET_KEY) {
          const r = await fetch("https://api.stripe.com/v1/checkout/sessions/" + encodeURIComponent(sid), {
            headers: { authorization: "Bearer " + env.STRIPE_SECRET_KEY },
          });
          const sess = await r.json().catch(() => null);
          if (sess && sess.payment_status === "paid") {
            await ensureDb(env);
            await env.DB.prepare("UPDATE payments SET status = 'paid', paid_at = datetime('now') WHERE session_id = ?").bind(sid).run().catch(() => {});
            return Response.redirect(url.origin + "/payment?paid=1", 302);
          }
        }
        return Response.redirect(url.origin + "/payment?pay=cancelled", 302);
      }
      if (url.pathname === "/api/sites" && req.method === "GET") {
        await ensureDb(env);
        const who = await adminOk(req, env);
        if (!who) return json({ error: "unauthorized" }, 401);
        const rows = await env.DB.prepare("SELECT id, email, domain, build_amount, build_paid_at, care_amount, care_from FROM sites ORDER BY lower(email), domain").all();
        return json({ ok: true, sites: (rows && rows.results) || [] });
      }
      if (url.pathname === "/api/sites" && req.method === "POST") {
        await ensureDb(env);
        const who = await adminOk(req, env);
        if (!who) return json({ error: "unauthorized" }, 401);
        const b = await req.json().catch(() => ({}));
        const email = String(b.email || "").trim().toLowerCase().slice(0, 160);
        const domain = String(b.domain || "").trim().toLowerCase().slice(0, 160);
        const buildAmount = Math.max(0, Math.round(Number(b.build_amount || 200)));
        const buildPaidAt = String(b.build_paid_at || "").slice(0, 10);
        const careAmount = Math.max(0, Math.round(Number(b.care_amount || 200)));
        const careFrom = String(b.care_from || "").slice(0, 10);
        if (!email.includes("@") || !domain) return json({ error: "email and domain required" }, 400);
        await env.DB.prepare("INSERT OR IGNORE INTO sites (email, domain, build_amount, build_paid_at, care_amount, care_from) VALUES (?, ?, ?, ?, ?, ?)").bind(email, domain, buildAmount, buildPaidAt, careAmount, careFrom).run();
        return json({ ok: true });
      }
      if (url.pathname === "/api/my-sites" && req.method === "GET") {
        await ensureDb(env);
        let email = null;
        if (env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
          const sess = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
          if (sess && sess.user) email = String(sess.user.email || "").toLowerCase();
        }
        if (!email) return json({ error: "unauthorized" }, 401);
        const rows = await env.DB.prepare("SELECT id, domain, build_amount, build_paid_at, care_amount, care_from FROM sites WHERE lower(email) = ? ORDER BY domain").bind(email).all();
        return json({ ok: true, sites: (rows && rows.results) || [] });
      }
      if (url.pathname === "/api/payments" && req.method === "GET") {
        await ensureDb(env);
        const who = await adminOk(req, env);
        if (!who) return json({ error: "unauthorized" }, 401);
        const rows = await env.DB.prepare("SELECT id, email, name, note, amount, mode, status, created_at, paid_at FROM payments ORDER BY id DESC LIMIT 200").all();
        return json({ ok: true, payments: (rows && rows.results) || [] });
      }
      if (url.pathname === "/api/me" && req.method === "GET") {
        if (env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
          const s = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
          if (s && s.user) return json({ ok: true, user: { email: s.user.email || "", name: s.user.name || "", image: s.user.image || "", role: s.user.role || "client" } });
        }
        return json({ ok: true, user: null });
      }
      if (url.pathname === "/api/dashboard" && req.method === "GET") {
        await ensureDb(env);
        const who = await adminOk(req, env);
        if (!who) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const rows = await env.DB.prepare("SELECT id, name, email, business, answers, created_at FROM submissions ORDER BY created_at DESC, id DESC LIMIT 200").all();
        const clients = (rows.results || []).map((r) => {
          let a = {};
          try { a = JSON.parse(r.answers || "{}"); } catch {}
          const qa = Array.isArray(a.qa) ? a.qa : [];
          const find = (frag) => {
            const row = qa.find((x) => Array.isArray(x) && String(x[0] || "").toLowerCase().includes(frag));
            return row ? String(row[1] || "") : "";
          };
          return {
            id: r.id, name: r.name, email: r.email, business: r.business,
            phone: find("phone"), heard: find("hear"), created: r.created_at,
            phase: "intake", qa, quote: String(a.quote || ""),
            files: Array.isArray(a.files) ? a.files : [], payCount: 0,
          };
        });
        return json({ ok: true, clients, intakes: clients.length, now: new Date().toISOString().slice(0, 10), user: { email: who.email, name: who.name } });
      }
      if (url.pathname === "/api/reports/roster" && req.method === "GET") {
        if (!(await keyOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const rows = await env.DB.prepare("SELECT email, domain FROM sites WHERE care_from IS NOT NULL AND care_from != '' ORDER BY domain").all();
        return json({ ok: true, sites: (rows && rows.results) || [] });
      }
      if (url.pathname === "/api/reports/metrics" && req.method === "POST") {
        if (!(await keyOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const domain = String(d.domain || "").trim().toLowerCase();
        if (!domain || !Array.isArray(d.days)) return json({ error: "bad request" }, 400);
        let n = 0;
        for (const row of d.days) {
          const day = String(row.day || "").slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          await env.DB.prepare("INSERT INTO report_metrics (domain, day, clicks, impressions, position, visits, requests, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, day) DO UPDATE SET clicks = excluded.clicks, impressions = excluded.impressions, position = excluded.position, visits = excluded.visits, requests = excluded.requests, bytes = excluded.bytes")
            .bind(domain, day, Number(row.clicks) || 0, Number(row.impressions) || 0, Number(row.position) || 0, Number(row.visits) || 0, Number(row.requests) || 0, Number(row.bytes) || 0).run();
          n++;
        }
        if (Array.isArray(d.points)) {
          const repl = new Set();
          for (const pt of d.points) {
            const day = String(pt.day || "").slice(0, 10);
            const kind = String(pt.kind || "").slice(0, 12);
            if (/^\d{4}-\d{2}-\d{2}$/.test(day) && kind) repl.add(day + "|" + kind);
          }
          for (const key of repl) {
            const [day, kind] = key.split("|");
            await env.DB.prepare("DELETE FROM report_points WHERE domain = ? AND day = ? AND kind = ?").bind(domain, day, kind).run();
          }
          for (const pt of d.points) {
            const day = String(pt.day || "").slice(0, 10);
            const kind = String(pt.kind || "").slice(0, 12);
            const label = String(pt.label || "").slice(0, 200);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !kind || !label) continue;
            await env.DB.prepare("INSERT INTO report_points (domain, day, kind, label, clicks, impressions, visits, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, day, kind, label) DO UPDATE SET clicks = excluded.clicks, impressions = excluded.impressions, visits = excluded.visits, position = excluded.position")
              .bind(domain, day, kind, label, Number(pt.clicks) || 0, Number(pt.impressions) || 0, Number(pt.visits) || 0, Number(pt.position) || 0).run();
          }
        }
        if (Array.isArray(d.usage)) {
          for (const u of d.usage) {
            const month = String(u.month || "").slice(0, 7);
            if (!/^\d{4}-\d{2}$/.test(month)) continue;
            await env.DB.prepare("INSERT INTO report_usage (domain, month, requests, cpu_ms, bytes, r2_bytes, r2_objects, d1_bytes, kv_ops, kv_bytes, r2_reads, r2_writes, d1_reads, d1_writes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, month) DO UPDATE SET requests = excluded.requests, cpu_ms = excluded.cpu_ms, bytes = excluded.bytes, r2_bytes = excluded.r2_bytes, r2_objects = excluded.r2_objects, d1_bytes = excluded.d1_bytes, kv_ops = excluded.kv_ops, kv_bytes = excluded.kv_bytes, r2_reads = excluded.r2_reads, r2_writes = excluded.r2_writes, d1_reads = excluded.d1_reads, d1_writes = excluded.d1_writes")
              .bind(domain, month, Number(u.requests) || 0, Number(u.cpu_ms) || 0, Number(u.bytes) || 0, Number(u.r2_bytes) || 0, Number(u.r2_objects) || 0, Number(u.d1_bytes) || 0, Number(u.kv_ops) || 0, Number(u.kv_bytes) || 0, Number(u.r2_reads) || 0, Number(u.r2_writes) || 0, Number(u.d1_reads) || 0, Number(u.d1_writes) || 0).run();
          }
        }
        if (Array.isArray(d.speed)) {
          for (const s of d.speed) {
            const sm = String(s.month || "").slice(0, 7);
            if (!/^\d{4}-\d{2}$/.test(sm)) continue;
            await env.DB.prepare("INSERT INTO report_speed (domain, month, strategy, score, lcp_ms, inp_ms, cls, fixes) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain, month, strategy) DO UPDATE SET score = excluded.score, lcp_ms = excluded.lcp_ms, inp_ms = excluded.inp_ms, cls = excluded.cls, fixes = excluded.fixes")
              .bind(domain, sm, String(s.strategy || "mobile"), Number(s.score) || 0, Number(s.lcp_ms) || 0, Number(s.inp_ms) || 0, Number(s.cls) || 0, String(s.fixes || "").slice(0, 300)).run();
          }
        }
        // write-time compaction: tally every touched month into report_months + breakdowns
        const touched = new Set();
        for (const row of d.days) {
          const day = String(row.day || "").slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(day)) touched.add(day.slice(0, 7));
        }
        for (const pt of (d.points || [])) {
          const day = String(pt.day || "").slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(day)) touched.add(day.slice(0, 7));
        }
        for (const m of touched) await compactMonth(env, domain, m);
        // breakdowns: re-sum each touched month's report_points -> report_breakdowns (idempotent)
        for (const m of touched) {
          await env.DB.prepare("DELETE FROM report_breakdowns WHERE domain = ? AND month = ?").bind(domain, m).run();
          await env.DB.prepare("INSERT INTO report_breakdowns (domain, month, kind, label, clicks, impressions, visits, position) SELECT ?, ?, kind, label, SUM(clicks), SUM(impressions), SUM(visits), CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) ELSE 0 END FROM report_points WHERE domain = ? AND day >= ? AND day <= ? GROUP BY kind, label").bind(domain, m, domain, m + "-01", m + "-31").run();
        }
        return json({ ok: true, days: n });
      }
      if (url.pathname === "/api/reports/compact" && req.method === "POST") {
        // materialize a month's report immediately (no waiting for the fortnight)
        const who = await adminOk(req, env).catch(() => null);
        if (!who && !(await keyOk(req, env))) return json({ error: "unauthorized" }, 401);
        const d = await req.json().catch(() => ({}));
        const domain = String(d.domain || "").trim().toLowerCase();
        const month = String(d.month || "").slice(0, 7);
        if (!domain || !/^\d{4}-\d{2}$/.test(month)) return json({ error: "bad request" }, 400);
        await compactMonth(env, domain, month);
        await env.DB.prepare("DELETE FROM report_breakdowns WHERE domain = ? AND month = ?").bind(domain, month).run();
        await env.DB.prepare("INSERT INTO report_breakdowns (domain, month, kind, label, clicks, impressions, visits, position) SELECT ?, ?, kind, label, SUM(clicks), SUM(impressions), SUM(visits), CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) ELSE 0 END FROM report_points WHERE domain = ? AND day >= ? AND day <= ? GROUP BY kind, label").bind(domain, month, domain, month + "-01", month + "-31").run();
        return json({ ok: true, domain, month });
      }
      if (url.pathname === "/api/reports/periods" && req.method === "GET") {
        if (!(await keyOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const rows = await env.DB.prepare("SELECT domain, min(month) AS first, max(month) AS last, count(*) AS n FROM report_months GROUP BY domain ORDER BY domain").all();
        return json({ ok: true, periods: (rows && rows.results) || [] });
      }
      if (url.pathname === "/api/reports/trend" && req.method === "GET") {
        const isAdmin = !!(await adminOk(req, env).catch(() => null));
        const domain = String(url.searchParams.get("domain") || "").trim().toLowerCase();
        const stat = String(url.searchParams.get("stat") || "clicks");
        let allowed = isAdmin || (await keyOk(req, env));
        if (!allowed && domain) {
          let email = null;
          if (env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
            const sess = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
            if (sess && sess.user) email = String(sess.user.email || "").toLowerCase();
          }
          if (email) {
            await ensureDb(env);
            const mine = await env.DB.prepare("SELECT count(*) AS n FROM sites WHERE lower(email) = ? AND domain = ?").bind(email, domain).first().catch(() => null);
            allowed = !!(mine && mine.n > 0);
          }
        }
        if (!allowed || !domain) return json({ error: "unauthorized" }, 401);
        return new Response(await renderTrend(env, domain, stat), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/reports/alert" && req.method === "POST") {
        const who = (await adminOk(req, env).catch(() => null)) || ((await keyOk(req, env)) ? { email: "machine" } : null);
        if (!who) return json({ error: "unauthorized" }, 401);
        const d = await req.json().catch(() => ({}));
        const admin = adminSeed(env);
        if (env.RESEND_API_KEY && admin.length) {
          const safe = String(d.message || "").slice(0, 1500).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
          await fetch("https://api.resend.com/emails", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY }, body: JSON.stringify({
            from: "Frank Gao <frank@frankg.com.au>", to: admin, subject: "FGG report run alert",
            html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif"><p style="font-weight:700">The FGG site-reports run hit a problem:</p><pre style="background:#f4f4f5;padding:12px;border-radius:8px;white-space:pre-wrap">' + safe + '</pre></div>',
          })}).catch(() => {});
        }
        return json({ ok: true });
      }
      if (url.pathname === "/api/reports/tick" && req.method === "POST") {
        const who = (await adminOk(req, env).catch(() => null)) || ((await keyOk(req, env)) ? { email: "machine" } : null);
        if (!who) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        return json(await runTick(env, url.origin, !!d.dry, !!d.force));
      }
      if (url.pathname === "/api/reports/view" && req.method === "GET") {
        const isAdmin = !!(await adminOk(req, env).catch(() => null));
        const domain = String(url.searchParams.get("domain") || "").trim().toLowerCase();
        const period = String(url.searchParams.get("period") || "current");
        let allowed = isAdmin || (await keyOk(req, env));
        if (!allowed) {
          let email = null;
          if (env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
            const sess = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
            if (sess && sess.user) email = String(sess.user.email || "").toLowerCase();
          }
          if (email && domain) {
            await ensureDb(env);
            const mine = await env.DB.prepare("SELECT count(*) AS n FROM sites WHERE lower(email) = ? AND domain = ?").bind(email, domain).first().catch(() => null);
            allowed = !!(mine && mine.n > 0);
          }
        }
        if (!allowed) return json({ error: "unauthorized" }, 401);
        const html = await renderPeriodReport(env, domain, period);
        if (!html) return json({ error: "no data" }, 404);
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      const tblOk = async (req2, env2) => (await adminOk(req2, env2).catch(() => null)) || ((await keyOk(req2, env2)) ? "api-key" : null);
      if (url.pathname === "/api/clients-table" && req.method === "GET") {
        if (!(await tblOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        let cl = (await env.DB.prepare("SELECT email, name, business, phone, status FROM clients ORDER BY lower(name), email").all()).results || [];
        const pays = (await env.DB.prepare("SELECT email, amount, note, mode, paid_at FROM payments WHERE status = 'paid' ORDER BY coalesce(paid_at, created_at)").all()).results || [];
        const sit = (await env.DB.prepare("SELECT domain, email FROM sites ORDER BY domain").all()).results || [];
        // leads: quote-form submissions not yet a client row
        const subs = (await env.DB.prepare("SELECT email, name, business, created_at FROM submissions ORDER BY id DESC").all()).results || [];
        const seen = new Set(cl.map((c) => c.email.toLowerCase()));
        for (const s of subs) {
          const em = String(s.email || "").toLowerCase();
          if (!em || seen.has(em)) continue;
          seen.add(em);
          cl.push({ email: em, name: s.name || "", business: s.business || "", phone: "", status: "lead" });
        }
        cl.sort((a, b) => String(a.name || a.email).toLowerCase() < String(b.name || b.email).toLowerCase() ? -1 : 1);
        const pickRows = (await env.DB.prepare("SELECT email FROM submissions").all()).results || [];
        const pickSet = new Set(pickRows.map((x) => String(x.email || "").toLowerCase()));
        for (const c of cl) {
          c.total_paid = 0; c.payments = []; c.sites = []; c.has_picks = pickSet.has(String(c.email || "").toLowerCase());
        }
        const by = {};
        for (const c of cl) by[c.email.toLowerCase()] = c;
        for (const x of pays) {
          const c = by[String(x.email || "").toLowerCase()];
          if (c) { c.total_paid += x.amount || 0; c.payments.push(x); }
        }
        for (const s of sit) {
          const c = by[String(s.email || "").toLowerCase()];
          if (c) c.sites.push(s.domain);
        }
        return json({ ok: true, clients: cl });
      }
      if (url.pathname === "/api/clients-table" && req.method === "POST") {
        const who = await tblOk(req, env);
        if (!who) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const email = String(d.email || "").trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "bad email" }, 400);
        const st = ["lead", "paying"].includes(String(d.status || "")) ? String(d.status) : "paying";
        await env.DB.prepare("INSERT INTO clients (email, name, business, phone, status) VALUES (?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET name = excluded.name, business = excluded.business, phone = excluded.phone, status = excluded.status")
          .bind(email, String(d.name || "").slice(0, 80), String(d.business || "").slice(0, 80), String(d.phone || "").slice(0, 40), st).run();
        return json({ ok: true, email });
      }
      if (url.pathname === "/api/picks" && req.method === "GET") {
        if (!(await tblOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const em = String(new URL(req.url).searchParams.get("email") || "").trim().toLowerCase();
        const row = await env.DB.prepare("SELECT answers, created_at FROM submissions WHERE lower(email) = ? ORDER BY id DESC LIMIT 1").bind(em).first();
        let qa = [];
        try { qa = JSON.parse((row && row.answers) || "[]"); } catch {}
        return json({ ok: true, email: em, at: (row && row.created_at) || "", qa });
      }
      if (url.pathname === "/api/payments-manual" && req.method === "POST") {
        if (!(await tblOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const email = String(d.email || "").trim().toLowerCase();
        const amount = Math.round(Number(d.amount) || 0);
        if (!email || !(amount >= 1 && amount <= 100000)) return json({ error: "bad request" }, 400);
        await env.DB.prepare("INSERT INTO payments (email, name, note, amount, mode, status, paid_at) VALUES (?, '', ?, ?, 'manual', 'paid', ?)")
          .bind(email, String(d.note || "").slice(0, 80), amount, String(d.date || "").slice(0, 10) || new Date().toISOString().slice(0, 10)).run();
        return json({ ok: true, email, amount });
      }
      if (url.pathname === "/api/sites-table" && req.method === "GET") {
        if (!(await tblOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const rows = (await env.DB.prepare("SELECT s.domain, s.email, s.build_amount, s.build_paid_at, s.care_amount, s.care_from, s.revision_state, s.edit_state, s.edit_note, coalesce(s.report_cadence, 'quarterly') AS report_cadence, coalesce(c.name, '') AS client_name FROM sites s LEFT JOIN clients c ON lower(c.email) = lower(s.email) ORDER BY s.domain").all()).results || [];
        const cut = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
        for (const r of rows) {
          const k = await env.DB.prepare("SELECT coalesce(sum(visits), 0) AS v, coalesce(sum(clicks), 0) AS c FROM report_metrics WHERE domain = ? AND day >= ?").bind(r.domain, cut).first();
          r.visitors30 = k ? k.v : 0;
          r.clicks30 = k ? k.c : 0;
          const m = await env.DB.prepare("SELECT max(month) AS m FROM report_months WHERE domain = ?").bind(r.domain).first();
          r.last_month = (m && m.m) || "";
        }
        const tm = (await env.DB.prepare("SELECT domain, month, minutes FROM site_time ORDER BY month DESC").all()).results || [];
        const nowMo = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Melbourne" }).slice(0, 7);
        for (const r of rows) {
          const mine = tm.filter((x) => x.domain === r.domain).slice(0, 12);
          r.time_rows = mine;
          r.time_total = mine.reduce((n, x) => n + (x.minutes || 0), 0);
          r.time_month = (mine.find((x) => x.month === nowMo) || {}).minutes || 0;
        }
        return json({ ok: true, sites: rows });
      }
      if (url.pathname === "/api/sites-table" && req.method === "POST") {
        if (!(await tblOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const domain = String(d.domain || "").trim().toLowerCase();
        if (!domain) return json({ error: "bad domain" }, 400);
        const st = (v, allow) => allow.includes(String(v || "")) ? String(v) : allow[0];
        await env.DB.prepare("INSERT INTO sites (email, domain, build_amount, build_paid_at, care_amount, care_from, revision_state, edit_state, edit_note, report_cadence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO UPDATE SET email = excluded.email, build_amount = excluded.build_amount, build_paid_at = excluded.build_paid_at, care_amount = excluded.care_amount, care_from = excluded.care_from, revision_state = excluded.revision_state, edit_state = excluded.edit_state, edit_note = excluded.edit_note, report_cadence = excluded.report_cadence")
          .bind(String(d.email || "").trim().toLowerCase(), domain, Math.round(Number(d.build_amount) || 0), String(d.build_paid_at || "").slice(0, 10), Math.round(Number(d.care_amount) || 0), String(d.care_from || "").slice(0, 10), st(d.revision_state, ["unused", "used"]), st(d.edit_state, ["none", "open", "done"]), String(d.edit_note || "").slice(0, 120), st(d.report_cadence, ["off", "monthly", "quarterly"])).run();
        return json({ ok: true, domain });
      }
      if (url.pathname === "/api/site-time" && req.method === "POST") {
        const who = await tblOk(req, env);
        if (!who) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const domain = String(d.domain || "").trim().toLowerCase();
        const delta = Math.round(Number(d.delta) || 0);
        if (!domain || !delta || Math.abs(delta) > 1440) return json({ error: "bad request" }, 400);
        const month = new Date().toLocaleDateString("en-CA", { timeZone: "Australia/Melbourne" }).slice(0, 7);
        await env.DB.prepare("INSERT INTO site_time (domain, month, minutes) VALUES (?, ?, MAX(0, ?)) ON CONFLICT(domain, month) DO UPDATE SET minutes = MAX(0, minutes + ?)")
          .bind(domain, month, delta, delta).run();
        return json({ ok: true, domain, month, delta });
      }
      if (url.pathname === "/api/sites/cadence" && req.method === "POST") {
        const who = await adminOk(req, env).catch(() => null);
        if (!who && !(await keyOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const domain = String(d.domain || "").trim().toLowerCase();
        const cadence = String(d.cadence || "quarterly");
        if (!domain || !["off", "monthly", "quarterly"].includes(cadence)) return json({ error: "bad request" }, 400);
        // upsert: a digest-only hobby site may have no sites row yet
        await env.DB.prepare("INSERT INTO sites (email, domain, report_cadence) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET report_cadence = excluded.report_cadence").bind("", domain, cadence).run();
        return json({ ok: true, domain, cadence });
      }
      if (url.pathname === "/api/reports/periods-view" && req.method === "GET") {
        // client-facing: months available for the caller's sites (used by dashboard)
        const isAdmin = !!(await adminOk(req, env).catch(() => null));
        let email = null;
        if (!isAdmin && env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
          const sess = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
          if (sess && sess.user) email = String(sess.user.email || "").toLowerCase();
        }
        if (!isAdmin && !email) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const rows = isAdmin
          ? (await env.DB.prepare("SELECT m.domain, min(m.month) AS first, max(m.month) AS last, coalesce((SELECT report_cadence FROM sites s WHERE s.domain = m.domain), 'quarterly') AS cadence, coalesce((SELECT s2.email FROM sites s2 WHERE s2.domain = m.domain), '') AS email FROM report_months m GROUP BY m.domain ORDER BY m.domain").all()).results || []
          : (await env.DB.prepare("SELECT m.domain, min(m.month) AS first, max(m.month) AS last, coalesce((SELECT report_cadence FROM sites s WHERE s.domain = m.domain), 'quarterly') AS cadence, coalesce((SELECT s2.email FROM sites s2 WHERE s2.domain = m.domain), '') AS email FROM report_months m WHERE m.domain IN (SELECT domain FROM sites WHERE lower(email) = ?) GROUP BY m.domain ORDER BY m.domain").bind(email).all()).results || [];
        return json({ ok: true, periods: rows, admin: !!isAdmin });
      }
      if (url.pathname === "/api/reports/archive" && req.method === "POST") {
        const isAdmin = !!(await adminOk(req, env).catch(() => null));
        if (!isAdmin && !(await keyOk(req, env))) return json({ error: "unauthorized" }, 401);
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const domain = String(d.domain || "").trim().toLowerCase();
        const html = String(d.html || "");
        const periodStart = String(d.period_start || "");
        const periodEnd = String(d.period_end || "");
        if (!domain || !html || !periodStart || !periodEnd) return json({ error: "bad request" }, 400);
        const recipients = Array.isArray(d.recipients) ? d.recipients.map(String).filter(Boolean) : [];
        const subject = String(d.subject || ("Your quarterly site report — " + domain));
        const key = "reports/" + domain + "/" + periodEnd + ".html";
        if (env.FILES) await env.FILES.put(key, html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
        // one row per site-period: re-archiving the same period replaces it
        const existing = await env.DB.prepare("SELECT id, token FROM reports WHERE domain = ? AND period_end = ?")
          .bind(domain, periodEnd).first();
        let id, token;
        if (existing && existing.id) {
          id = existing.id;
          token = existing.token || crypto.randomUUID().replace(/-/g, "").slice(0, 16);
          await env.DB.prepare("UPDATE reports SET period_start = ?, recipients = ?, subject = ?, r2_key = ?, token = ?, sent_at = datetime('now') WHERE id = ?")
            .bind(periodStart, recipients.join(","), subject, key, token, id).run();
        } else {
          token = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
          const info = await env.DB.prepare("INSERT INTO reports (domain, period_start, period_end, recipients, subject, r2_key, token) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .bind(domain, periodStart, periodEnd, recipients.join(","), subject, key, token).run();
          id = (info && info.meta && Number(info.meta.last_row_id)) || null;
        }
        let emailed = false;
        if (d.send && recipients.length && env.RESEND_API_KEY) {
          const link = url.origin + "/reports/" + token;
          const wrap = '<div style="font-family:Helvetica,Arial,sans-serif">' + html + '</div>' +
            '<p style="font-family:Helvetica,Arial,sans-serif;font-size:12px;color:#666">Saved on your FGG dashboard: <a href="' + link + '">' + link + '</a></p>';
          try {
            const r2 = await fetch("https://api.resend.com/emails", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY }, body: JSON.stringify({
              from: "Frank Gao <frank@frankg.com.au>", to: recipients, subject,
              text: "Your site report for " + domain + " (" + periodStart + " to " + periodEnd + ") is ready. View it on your dashboard: " + link,
              html: wrap,
            }) });
            emailed = r2.ok;
          } catch {}
        }
        return json({ ok: true, id, emailed });
      }
      if (url.pathname === "/api/reports" && req.method === "GET") {
        await ensureDb(env);
        const who = await adminOk(req, env).catch(() => null);
        if (who) {
          const rows = await env.DB.prepare("SELECT id, token, domain, period_start, period_end, recipients, subject, sent_at FROM reports ORDER BY id DESC LIMIT 200").all();
          return json({ ok: true, reports: (rows && rows.results) || [] });
        }
        let email = null;
        if (env.BETTER_AUTH_SECRET && env.GOOGLE_CLIENT_ID) {
          const sess = await getAuth(env).api.getSession({ headers: req.headers }).catch(() => null);
          if (sess && sess.user) email = String(sess.user.email || "").toLowerCase();
        }
        if (!email) return json({ error: "unauthorized" }, 401);
        const rows = await env.DB.prepare("SELECT r.id, r.token, r.domain, r.period_start, r.period_end, r.recipients, r.subject, r.sent_at FROM reports r WHERE lower(r.recipients) LIKE '%' || ? || '%' OR r.domain IN (SELECT domain FROM sites WHERE lower(email) = ?) ORDER BY r.id DESC LIMIT 100").bind(email, email).all();
        return json({ ok: true, reports: (rows && rows.results) || [] });
      }
      if (url.pathname.startsWith("/reports/") && req.method === "GET") {
        if (!env.FILES) return json({ error: "storage not ready" }, 503);
        const keyParam = decodeURIComponent(url.pathname.slice("/reports/".length));
        if (!/^[a-z0-9-]{1,64}$/i.test(keyParam)) return json({ error: "not found" }, 404);
        if (keyParam === "demo" || /^demo-\d{4}-(\d{2}|Q[1-4])$/.test(keyParam)) {
          // public marketing demo: frankg's own report, no params (month links
          // inside rewrite to /reports/demo-<period> so they work publicly)
          const nowQ = new Date();
          const dp = keyParam === "demo"
            ? nowQ.getUTCFullYear() + "-Q" + (Math.floor(nowQ.getUTCMonth() / 3) + 1)
            : keyParam.slice(5);
          let demoHtml = await renderPeriodReport(env, "frankg.com.au", dp);
          if (!demoHtml && keyParam === "demo") demoHtml = await renderPeriodReport(env, "frankg.com.au", "current");
          if (!demoHtml) return json({ error: "no data yet for " + dp }, 404);
          demoHtml = demoHtml.split("/api/reports/view?domain=frankg.com.au&period=").join("/reports/demo-");
          return new Response(demoHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=3600" } });
        }
        await ensureDb(env);
        let row = await env.DB.prepare("SELECT id, domain, recipients, r2_key FROM reports WHERE token = ?").bind(keyParam).first();
        if (!row && /^\d+$/.test(keyParam)) {
          // numeric ids are enumerable — admin sessions only
          const who0 = await adminOk(req, env).catch(() => null);
          if (who0) row = await env.DB.prepare("SELECT id, domain, recipients, r2_key FROM reports WHERE id = ?").bind(Number(keyParam)).first();
        }
        if (!row) return json({ error: "not found" }, 404);
        // the unguessable token IS the credential (email links must open without
        // a session — same model as Stripe invoice links)
        const obj = await env.FILES.get(row.r2_key);
        if (!obj) return json({ error: "not found" }, 404);
        return new Response(obj.body, { headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, max-age=3600",
        } });
      }
      if (url.pathname.startsWith("/files/") && req.method === "GET") {
        if (!env.FILES) return json({ error: "storage not ready" }, 503);
        const key = decodeURIComponent(url.pathname.slice("/files/".length));
        if (!key.startsWith("intake/")) return json({ error: "not found" }, 404);
        const obj = await env.FILES.get(key);
        if (!obj) return json({ error: "not found" }, 404);
        return new Response(obj.body, { headers: {
          "content-type": (obj.httpMetadata && obj.httpMetadata.contentType) || "image/jpeg",
          "cache-control": "private, max-age=3600",
        } });
      }
      if (url.pathname === "/api/upload" && req.method === "POST") {
        if (!env.FILES) return json({ error: "storage not ready" }, 503);
        const d = await req.json().catch(() => ({}));
        const b64 = String(d.data || "");
        const rawExt = String(d.ext || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5);
        const ext = rawExt === "jpeg" ? "jpg" : rawExt;
        const TYPES = {
          jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
          pdf: "application/pdf", txt: "text/plain",
          docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        };
        if (!TYPES[ext]) return json({ error: "images or pdf/txt/docx/xlsx only" }, 415);
        const size = Math.floor(b64.length * 3 / 4);
        if (!size || size > 5 * 1024 * 1024) return json({ error: "max 5MB per image" }, 413);
        await ensureDb(env);
        const day = new Date().toISOString().slice(0, 10);
        const row = await env.DB.prepare("SELECT n FROM upload_counts WHERE day = ?").bind(day).first();
        if ((row && row.n ? row.n : 0) >= 100) return json({ error: "upload limit reached today" }, 429);
        await env.DB.prepare("INSERT INTO upload_counts (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1").bind(day).run();
        const key = "intake/" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8) + "." + ext;
        await env.FILES.put(key, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), { httpMetadata: { contentType: TYPES[ext] } });
        return json({ ok: true, key });
      }
      if (url.pathname === "/api/intake" && req.method === "POST") {
        await ensureDb(env);
        const d = await req.json().catch(() => ({}));
        const website = String(d.website || "");
        const elapsed = Number(d.elapsed) || 0;
        if (website || (elapsed && elapsed < 2500)) return json({ ok: true }); // honeypot + time trap
        const name = String(d.name || "").trim().slice(0, 120);
        const email = String(d.email || "").trim().slice(0, 200);
        const business = String(d.business || "").trim().slice(0, 200);
        if (!email) return json({ error: "email required" }, 400);
        const qa = Array.isArray(d.qa) ? d.qa : [];
        const files = Array.isArray(d.files) ? d.files.slice(0, 6).map((k) => String(k).slice(0, 120)) : [];
        const record = { qa, quote: String(d.quote || ""), files };
        const answers = JSON.stringify(record);
        await env.DB.prepare("INSERT INTO submissions (name, email, business, answers) VALUES (?, ?, ?, ?)")
          .bind(name, email, business, answers).run();
        const lines = qa
          .map((row) => Array.isArray(row) ? String(row[0] || "") + ": " + (row[1] ? String(row[1]) : '""') : "")
          .join("\n");
        let emailed = false, confirmed = false;
        if (env.RESEND_API_KEY) {
          try {
            const body = (name || "there") + " (" + email + ") \u2014 " + (business || "no business name") + "\n\n" + (lines || "(no answers)") + (files.length ? "\n\nFiles:\n" + files.map((k) => "https://frankg.com.au/files/" + k).join("\n") : "");
            const r = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY },
              body: JSON.stringify({
                from: "FGG Intake <intake@frankg.com.au>",
                to: ["frank@frankg.com.au"],
                reply_to: email,
                subject: "New intake \u2014 " + (business || email),
                text: body,
              }),
            });
            emailed = r.ok;
          } catch {}
          try {
            const r2 = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_API_KEY },
              body: JSON.stringify({
                from: "FGG Intake <intake@frankg.com.au>",
                to: [email],
                reply_to: "frank@frankg.com.au",
                subject: "Thank you for submitting \u2014 FGG",
                text: "Hi " + (name || "there") + ",\n\nThank you for submitting the form \u2014 I have your answers and I will read them properly.\n\nI will reply to " + email + " within a day.\n\nKnow someone who needs a website? Send them my way \u2014 $100 off your next care year for every referral.\n\n\u2014 Frank\nFGG \u00b7 frankg.com.au",
              }),
            });
            confirmed = r2.ok;
          } catch {}
        }
        return json({ ok: true, emailed, confirmed });
      }
      const resp = env.ASSETS ? await env.ASSETS.fetch(req) : new Response("Not found", { status: 404 });
      if ((resp.headers.get("content-type") || "").includes("text/html")) return noStore(resp);
      return resp;
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  },
};
