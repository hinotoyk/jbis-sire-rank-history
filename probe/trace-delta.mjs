// 追溯：2歳榜「自己算」与官方榜单 0.44% 差异的逐条归因
// 思路：产驹页只有生涯总赏金，无法分场地；但每匹产驹的竞走成绩页有「每场比赛的開催場所 + 賞金」。
//       对 42 匹不一致种马的全部产驹，逐匹抓成绩页，按场所拆出中央 / 地方 / 海外赏金：
//         官方中央榜 ≈ Σ(全部产驹的中央赏金)
//         delta = 官方 - belong1累计 = Σ(地方所属马的中央赏金) - Σ(中央所属马的非中央赏金)
//
// 用法：
//   node probe/trace-delta.mjs --limit 2     # 冒烟
//   node probe/trace-delta.mjs               # 42 匹全量（约 550 次请求 / 约 25 分钟）
//
// 产出：probe/requests-trace.jsonl / probe/progress-trace.json / probe/report-trace.json

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(".");
const PROBE = path.join(ROOT, "probe");
const LOG = path.join(PROBE, "requests-trace.jsonl");
const PROGRESS = path.join(PROBE, "progress-trace.json");
const REPORT = path.join(PROBE, "report-trace.json");

const UA = "Mozilla/5.0 (compatible; JBIS-Sire-Rank-History/1.2; research use; trace)";
const DELAY_MS = 1200;

const argv = process.argv.slice(2);
const LI = argv.indexOf("--limit");
const LIMIT = LI >= 0 ? parseInt(argv[LI + 1], 10) : Infinity;

const CENTRAL = new Set(["札幌", "函館", "福島", "新潟", "東京", "中山", "中京", "京都", "阪神", "小倉"]);

let seq = 0;
const stats = { total: 0, ok: 0, err: 0, bytes: 0 };
function log(e) { fs.appendFileSync(LOG, JSON.stringify(e) + "\n"); }

async function get(url, purpose, timeoutMs = 100000, asBuffer = false) {
  const t0 = Date.now();
  const s = ++seq;
  stats.total++;
  try {
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*" }, signal: ctrl.signal });
    clearTimeout(tm);
    const text = asBuffer ? "" : await res.text();
    const buf = asBuffer ? Buffer.from(await res.arrayBuffer()) : null;
    const bytes = asBuffer ? buf.length : text.length;
    stats.bytes += bytes;
    if (!res.ok) throw new Error("HTTP " + res.status);
    stats.ok++;
    log({ seq: s, ts: new Date().toISOString(), purpose, url, status: res.status, bytes, ms: Date.now() - t0 });
    return asBuffer ? buf : text;
  } catch (e) {
    stats.err++;
    log({ seq: s, ts: new Date().toISOString(), purpose, url, status: "ERR", error: String(e.message || e), ms: Date.now() - t0 });
    throw e;
  }
}

// JBIS 大种马的产驹页 TTFB 可达 24 秒，且高峰期偶发 500，失败重试一次
async function getRetry(url, purpose, asBuffer = false) {
  try {
    return await get(url, purpose, 100000, asBuffer);
  } catch (e) {
    await sleep(3000);
    return await get(url, purpose + ":retry", 100000, asBuffer);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 产驹行（含引退马：细体名不带 <b>，故按「马名链接 + 生年 + 性别」定位）
function parseProgeny(html) {
  const re = /<a href="\/horse\/(\d{10})\/" class="txt-link"[^>]*>[\s\S]{0,160}?<\/a>\s*<\/div>\s*<div>(\d{4})<\/div>\s*<div>\s*<span class="txt-(male|female|gelding)"/g;
  const pos = [];
  let m;
  while ((m = re.exec(html))) pos.push({ i: m.index, id: m[1], sex: m[3] });
  const SEX = { male: "牡", female: "牝", gelding: "セ" };
  const out = [];
  for (let k = 0; k < pos.length; k++) {
    const s = pos[k].i, e = pos[k + 1] ? pos[k + 1].i : html.length;
    const blk = html.slice(s, e);
    const nm = blk.match(/<a href="\/horse\/\d{10}\/" class="txt-link"[^>]*>([\s\S]*?)<\/a>/);
    const name = nm ? nm[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() : "";
    const prize = blk.match(/<div class="jc-right">([\d,]+\.?\d*)万円<\/div>/);
    out.push({ id: pos[k].id, name, sex: SEX[pos[k].sex] || null, prize: prize ? parseFloat(prize[1].replace(/,/g, "")) : 0 });
  }
  return out;
}
function pageCount(h) { const p = [...h.matchAll(/page=(\d+)/g)].map((m) => +m[1]); return p.length ? Math.max(...p) : 1; }

async function fetchAllProgeny(id, belong, tag) {
  const base = `https://www.jbis.or.jp/horse/${id}/sire/progeny/?year=2024&belong=${belong}&sort=name&items=100`;
  const first = await getRetry(`${base}&page=1`, `progeny:${tag}:b${belong}:p1`);
  const pages = pageCount(first);
  let rows = parseProgeny(first);
  for (let p = 2; p <= pages && p <= 10; p++) {
    if (!rows.length) break;
    await sleep(DELAY_MS);
    rows = rows.concat(parseProgeny(await getRetry(`${base}&page=${p}`, `progeny:${tag}:b${belong}:p${p}`)));
  }
  return rows;
}

// 竞走成绩 CSV（比 HTML 轻 10 倍）：Shift_JIS，20 列，開催=index1，賞金=index17（万円）
const CENTRAL_R = new Set(["札幌", "函館", "福島", "新潟", "東京", "中山", "中京", "京都", "阪神", "小倉"]);

function splitCsv(line) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i++; }
      else q = !q;
    } else if (ch === "," && !q) { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}
function parseRecordCsv(buf) {
  const text = new TextDecoder("shift_jis").decode(buf);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().startsWith('"'));
  const races = [];
  for (let i = 1; i < lines.length; i++) {
    const c = splitCsv(lines[i]);
    if (c.length < 18) continue;
    const course = (c[1] || "").trim();
    const m = (c[17] || "").match(/([\d,]+\.?\d*)万円/);
    const prize = m ? parseFloat(m[1].replace(/,/g, "")) : 0;
    races.push({ date: c[0], course, prize });
  }
  return races;
}

function writeProgress(o) { fs.writeFileSync(PROGRESS, JSON.stringify(o, null, 2)); }

async function run() {
  const base = JSON.parse(fs.readFileSync(path.join(PROBE, "report-2yo.json"), "utf8"));
  const mm = base.sires.filter((s) => !s.match.prizeExact).slice(0, LIMIT);
  fs.writeFileSync(LOG, "");

  const t0 = Date.now();
  const out = [];
  const failed = [];
  let i = 0;

  for (const s of mm) {
    i++;
    // 1) 全部所属产驹（含地方）
    let prog = [];
    try {
      prog = await fetchAllProgeny(s.id, 0, s.name);
    } catch (e) {
      console.log(`✗ ${s.name} 产驹抓取失败 ${e.message}`);
      continue;
    }
    await sleep(DELAY_MS);
    // 1b) 标记地方所属产驹
    let localIds = new Set();
    try {
      const lp = await fetchAllProgeny(s.id, 2, s.name);
      localIds = new Set(lp.map((p) => p.id));
    } catch (e) {}
    await sleep(DELAY_MS);

    // 2) 有赏金的产驹逐匹抓成绩
    const earners = prog.filter((p) => (p.prize || 0) > 0);
    let cCentral = 0, cLocal = 0, cOversea = 0;
    let underCount = 0, overCount = 0; // 地方所属马的中央赏金 / 中央所属马的非中央赏金
    const detail = [];
    for (const h of earners) {
      let races = [];
      try {
        races = parseRecordCsv(await getRetry(`https://www.jbis.or.jp/horse/csv/${h.id}/record/`, `record:${h.name}`, true));
      } catch (e) {
        console.log(`  ! ${h.name} 成绩抓取失败`);
        failed.push(h.name);
      }
      let cen = 0, loc = 0, ovs = 0;
      for (const r of races) {
        if (CENTRAL_R.has(r.course)) cen += r.prize;
        else if (/[\u4e00-\u9fff]/.test(r.course)) loc += r.prize; // 地方場（佐賀/門別/川崎…）
        else ovs += r.prize;
      }
      cCentral += cen; cLocal += loc; cOversea += ovs;
      if (localIds.has(h.id)) underCount += cen;
      else overCount += loc + ovs;
      if (cen > 0 || loc > 0 || ovs > 0) detail.push({ name: h.name, sex: h.sex, localReg: localIds.has(h.id), total: h.prize, central: +cen.toFixed(1), local: +loc.toFixed(1), oversea: +ovs.toFixed(1), races: races.length });
      await sleep(DELAY_MS);
    }

    const official = s.official.prizeOverall || 0;
    const belong1 = s.computed.prizeSum || 0;
    const delta = +(official - belong1).toFixed(1);
    const centralSum = +cCentral.toFixed(1);
    const residual = +(official - centralSum).toFixed(1);

    out.push({
      name: s.name, id: s.id, rank: s.rank,
      official, belong1Self: belong1, delta,
      progenyAll: prog.length, earners: earners.length,
      centralSum, localSum: +cLocal.toFixed(1), overseaSum: +cOversea.toFixed(1),
      underCount: +underCount.toFixed(1), overCount: +overCount.toFixed(1),
      residual, residualRate: official ? +((residual / official) * 100).toFixed(2) : null,
      detail,
    });

    console.log(`${Math.abs(residual) < 1 ? "✓" : "△"} ${s.name}: 官方=${official} 逐匹中央=${centralSum} 残差=${residual} | 地方=${cLocal.toFixed(1)} 海外=${cOversea.toFixed(1)} (产驹${prog.length}/有赏金${earners.length})`);
    writeProgress({ phase: "running", done: i, total: mm.length, requests: stats.total, elapsedSec: Math.round((Date.now() - t0) / 1000) });
  }

  const summary = {
    sires: out.length,
    requests: stats.total, ok: stats.ok, err: stats.err,
    elapsedSec: Math.round((Date.now() - t0) / 1000),
    officialSum: +out.reduce((a, x) => a + x.official, 0).toFixed(1),
    centralSum: +out.reduce((a, x) => a + x.centralSum, 0).toFixed(1),
    belong1Sum: +out.reduce((a, x) => a + x.belong1Self, 0).toFixed(1),
    localSum: +out.reduce((a, x) => a + x.localSum, 0).toFixed(1),
    overseaSum: +out.reduce((a, x) => a + x.overseaSum, 0).toFixed(1),
    exactAfterTrace: out.filter((x) => Math.abs(x.residual) < 1).length,
    maxResidual: +Math.max(...out.map((x) => Math.abs(x.residual))).toFixed(1),
    failedRecords: failed.length,
    failedNames: failed.slice(0, 40),
  };
  fs.writeFileSync(REPORT, JSON.stringify({ generatedAt: new Date().toISOString(), summary, sires: out }, null, 2));
  writeProgress({ phase: "done", ...summary });

  console.log("\n===== 汇总 =====");
  console.log(`种马 ${summary.sires} 匹｜请求 ${summary.requests} 次｜耗时 ${(summary.elapsedSec / 60).toFixed(1)} 分钟`);
  console.log(`官方合计 ${summary.officialSum} 万｜逐匹抓中央合计 ${summary.centralSum} 万｜残差 ${(summary.centralSum - summary.officialSum).toFixed(1)} 万`);
  console.log(`逐匹追溯后完全对上：${summary.exactAfterTrace}/${summary.sires}，最大残差 ${summary.maxResidual} 万`);
  console.log(`其中 地方赏金 ${summary.localSum} 万｜海外赏金 ${summary.overseaSum} 万`);
}

run().catch((e) => { console.error("追溯失败:", e); writeProgress({ phase: "error", error: String(e.message || e) }); process.exit(1); });
