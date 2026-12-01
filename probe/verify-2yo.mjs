// JBIS 2歳榜「自己算」全量验证
// 目标：把 t1（2026 中央 サラ系 2歳）榜上全部种马逐一抓产驹页，按赏金聚合，
//       与官方榜单值逐匹对比，得出「自己算」在 2 歳榜的复现率。
//
// 用法：
//   node probe/verify-2yo.mjs                 # 全量跑（约 370 次请求 / 约 10 分钟）
//   node probe/verify-2yo.mjs --limit 20      # 只跑前 20 匹（冒烟）
//   node probe/verify-2yo.mjs --resume        # 断点续跑（跳过已完成的种马）
//
// 产出：
//   probe/requests-2yo.jsonl   每次请求一行（seq/ts/purpose/url/status/bytes/ms）
//   probe/progress-2yo.json    实时进度（done/total/etas/errors），供外部读进度
//   probe/report-2yo.json      逐匹对比结果 + 汇总统计
//   stdout                     每匹一行 + 每 25 匹一行阶段小结

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(".");
const PROBE_DIR = path.join(ROOT, "probe");
const LOG = path.join(PROBE_DIR, "requests-2yo.jsonl");
const PROGRESS = path.join(PROBE_DIR, "progress-2yo.json");
const REPORT = path.join(PROBE_DIR, "report-2yo.json");

const UA = "Mozilla/5.0 (compatible; JBIS-Sire-Rank-History/1.2; research use; verify2yo)";
const DELAY_MS = 1200; // 与主采集一致的礼貌间隔

const argv = process.argv.slice(2);
const LIMIT = (() => {
  const i = argv.indexOf("--limit");
  return i >= 0 ? parseInt(argv[i + 1], 10) : Infinity;
})();
const RESUME = argv.includes("--resume");

// ---------- 请求层：每一次 fetch 都记账 ----------
let reqSeq = 0;
const stats = { total: 0, ok: 0, err: 0, bytes: 0 };

function logReq(entry) {
  fs.appendFileSync(LOG, JSON.stringify(entry) + "\n");
}

async function get(url, purpose) {
  const t0 = Date.now();
  const seq = ++reqSeq;
  stats.total++;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html" },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const text = await res.text();
    stats.bytes += text.length;
    if (!res.ok) throw new Error("HTTP " + res.status);
    stats.ok++;
    logReq({ seq, ts: new Date().toISOString(), purpose, url, status: res.status, bytes: text.length, ms: Date.now() - t0 });
    return text;
  } catch (e) {
    stats.err++;
    logReq({ seq, ts: new Date().toISOString(), purpose, url, status: "ERR", error: String(e.message || e), ms: Date.now() - t0 });
    throw e;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 解析：榜单页（与 probe.mjs 同款） ----------
function text(el) {
  return el.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
function num(v) {
  const s = String(v ?? "").trim();
  if (s === "" || s === "-") return null;
  const n = parseFloat(s.replace(/[,\s万円円]/g, ""));
  return Number.isFinite(n) ? n : null;
}
function horse(el) {
  if (!el) return null;
  const m = el.match(/<a[^>]*href="\/horse\/(\d{10})\/"[^>]*>([\s\S]*?)<\/a>/i);
  if (m) return { id: m[1], name: text(m[2]) };
  const t = text(el);
  return t ? { id: null, name: t } : null;
}
function topLevelDivs(html) {
  const out = [];
  let depth = 0, start = -1;
  const re = /<div\b|<\/div>/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[0] === "</div>") {
      depth--;
      if (depth === 0 && start >= 0) { out.push(html.slice(start, m.index + m[0].length)); start = -1; }
    } else {
      if (depth === 0) start = m.index;
      depth++;
    }
  }
  return out;
}
function parseRanking(html) {
  const hit = html.match(/data-hit__count[^>]*>([\s\S]*?)<\/div>/i);
  const total = parseInt((hit ? text(hit[1]) : "").replace(/[^0-9]/g, ""), 10) || 0;
  const ci = html.indexOf('class="data-7__inner');
  if (ci < 0) return { rows: [], total };
  const openEnd = html.indexOf(">", ci);
  const blocks = topLevelDivs(html.slice(openEnd + 1));
  const rows = [];
  for (const block of blocks.slice(1)) {
    const cells = [...block.matchAll(/<div class="jc-(?:left|right)"[^>]*>([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    const rankM = block.match(/^<div[^>]*>\s*<div>([^<]*)<\/div>/);
    if (!rankM || cells.length < 12) continue;
    const [starts, runners, wins, winners, gradedWins, gradedWinners, aeiOverall, aeiGraded, prizeOverall, prizeGraded] = cells.slice(1, 11);
    rows.push({
      rank: parseInt(rankM[1].trim(), 10) || 0,
      sire: horse(cells[0]),
      starts: num(starts), runners: num(runners), wins: num(wins), winners: num(winners),
      gradedWins: num(gradedWins), gradedWinners: num(gradedWinners),
      aeiOverall: num(aeiOverall), aeiGraded: num(aeiGraded),
      prizeOverall: num(prizeOverall), prizeGraded: num(prizeGraded),
    });
  }
  return { rows, total };
}

// ---------- 解析：产驹一覧 ----------
// 注意：引退马的马名是「细体」，不带 <b> 标签（页面注记：太字=現役、細字=引退）。
// 早先只认 <b> 的写法会漏掉全部引退马，这里改为按「马名链接 + 生年 + 性别」定位行。
function parseProgeny(html) {
  const re = /<a href="\/horse\/(\d{10})\/" class="txt-link"[^>]*>[\s\S]{0,160}?<\/a>\s*<\/div>\s*<div>(\d{4})<\/div>\s*<div>\s*<span class="txt-(male|female|gelding)"/g;
  const pos = [];
  let m;
  while ((m = re.exec(html))) pos.push({ i: m.index, id: m[1], yob: +m[2], sex: m[3] });
  const SEX = { male: "牡", female: "牝", gelding: "セ" };
  const out = [];
  for (let k = 0; k < pos.length; k++) {
    const s = pos[k].i, e = pos[k + 1] ? pos[k + 1].i : html.length;
    const blk = html.slice(s, e);
    const nm = blk.match(/<a href="\/horse\/\d{10}\/" class="txt-link"[^>]*>([\s\S]*?)<\/a>/);
    const name = nm ? nm[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() : "";
    const prize = blk.match(/<div class="jc-right">([\d,]+\.?\d*)万円<\/div>/);
    out.push({
      id: pos[k].id,
      name,
      yob: pos[k].yob,
      sex: SEX[pos[k].sex] || null,
      prize: prize ? parseFloat(prize[1].replace(/,/g, "")) : null,
      ran: /\/race\/result\//.test(blk),
    });
  }
  return out;
}
function progenyPageCount(html) {
  const pages = [...html.matchAll(/page=(\d+)/g)].map((m) => +m[1]);
  return pages.length ? Math.max(...pages) : 1;
}

// ---------- 抓取单个种马在「2歳世代（生年 2024）+ 中央」下的全部产驹 ----------
async function fetchProgeny2yo(id, tag) {
  const base = `https://www.jbis.or.jp/horse/${id}/sire/progeny/?year=2024&belong=1&sort=name&items=100`;
  const first = await get(`${base}&page=1`, `progeny:${tag}:p1`);
  const pages = progenyPageCount(first);
  let rows = parseProgeny(first);
  for (let p = 2; p <= pages && p <= 20; p++) {
    if (!rows.length) break; // 首页就空 → 无产驹，不再翻页
    await sleep(DELAY_MS);
    const html = await get(`${base}&page=${p}`, `progeny:${tag}:p${p}`);
    const r = parseProgeny(html);
    if (!r.length) break;
    rows = rows.concat(r);
  }
  return { rows, pages };
}

// ---------- 榜单 ground truth ----------
const QUERY = { ranking: 2, division: 2, y1: 2026, kind: 1, racetype1: 1, racetype2: 1 };
function rankingUrl(page) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...QUERY, sort: "ranking", order: "A", items: 100, page })) p.set(k, v);
  return "https://www.jbis.or.jp/ranking/result/?" + p.toString();
}

async function fetchBoard() {
  let rows = [], total = 0, page = 1, maxPage = 1;
  while (page <= maxPage && page <= 40) {
    const html = await get(rankingUrl(page), `ranking:t1:p${page}`);
    const parsed = parseRanking(html);
    total = parsed.total || total;
    maxPage = Math.ceil(total / 100) || 1;
    rows = rows.concat(parsed.rows);
    if (parsed.rows.length === 0) break;
    page++;
    if (page <= maxPage) await sleep(DELAY_MS);
  }
  return { rows, total, pages: page - 1 };
}

function writeProgress(obj) {
  fs.writeFileSync(PROGRESS, JSON.stringify(obj, null, 2));
}

async function run() {
  fs.mkdirSync(PROBE_DIR, { recursive: true });
  if (!RESUME) fs.writeFileSync(LOG, "");

  const t0 = Date.now();
  console.log("=== 1) 抓取 t1 榜单（2026 中央 サラ系 2歳）===");
  const board = await fetchBoard();
  console.log(`  榜单 total=${board.total}，抓得 ${board.rows.length} 行 / ${board.pages} 页`);

  const sires = board.rows.filter((r) => r.sire && r.sire.id).map((r) => ({
    rank: r.rank, id: r.sire.id, name: r.sire.name,
    offPrize: r.prizeOverall, offRunners: r.runners, offStarts: r.starts, offWins: r.wins, offAei: r.aeiOverall,
  }));
  const targets = sires.slice(0, LIMIT);
  console.log(`  待验证种马 ${targets.length} 匹`);

  // 断点续跑：读已有结果
  let done = [];
  if (RESUME && fs.existsSync(REPORT)) {
    try {
      const prev = JSON.parse(fs.readFileSync(REPORT, "utf8"));
      done = prev.sires || [];
    } catch {}
  }
  const doneIds = new Set(done.map((d) => d.id));

  const results = [...done];
  const errors = [];
  let i = 0;

  writeProgress({ phase: "running", startedAt: new Date(t0).toISOString(), total: targets.length, done: results.length, requests: stats.total, errors: 0 });

  console.log("\n=== 2) 逐匹聚合产驹赏金 ===");
  for (const s of targets) {
    i++;
    if (doneIds.has(s.id)) continue;
    const tag = s.name;
    let prog = { rows: [], pages: 0 };
    try {
      prog = await fetchProgeny2yo(s.id, tag);
    } catch (e) {
      errors.push({ id: s.id, name: s.name, error: String(e.message || e) });
      console.log(`  ✗ ${s.rank}. ${s.name} 抓取失败: ${e.message || e}`);
      await sleep(DELAY_MS);
      continue;
    }
    const prizeSum = +prog.rows.reduce((a, r) => a + (r.prize || 0), 0).toFixed(1);
    const prizePositive = prog.rows.filter((r) => (r.prize || 0) > 0).length;
    const ranCount = prog.rows.filter((r) => r.ran).length;
    const bySex = {};
    for (const r of prog.rows) bySex[r.sex || "?"] = +((bySex[r.sex || "?"] || 0) + (r.prize || 0)).toFixed(1);

    const delta = +(((s.offPrize ?? 0) - prizeSum)).toFixed(1);
    const exact = Math.abs(delta) < 1;

    results.push({
      rank: s.rank, id: s.id, name: s.name,
      offspringRows: prog.rows.length, progenyPages: prog.pages,
      computed: { prizeSum, prizePositive, ranCount, bySexPrize: bySex },
      official: { prizeOverall: s.offPrize, runners: s.offRunners, starts: s.offStarts, wins: s.offWins, aei: s.offAei },
      match: { prizeExact: exact, prizeDelta: delta },
    });

    console.log(`  ${exact ? "✓" : "✗"} ${String(s.rank).padStart(3)} ${s.name}  官方=${s.offPrize}万  自己算=${prizeSum}万  差=${delta}万  (${prog.pages}页/${prog.rows.length}行, 出走≥1=${ranCount}, 赏金>0=${prizePositive}, 官方出走=${s.offRunners})`);

    if (i % 25 === 0 || i === targets.length) {
      const el = (Date.now() - t0) / 1000;
      const okN = results.filter((r) => r.match.prizeExact).length;
      const eta = (el / Math.max(i, 1)) * (targets.length - i);
      console.log(`  ── 进度 ${i}/${targets.length} | 请求 ${stats.total} | 命中 ${okN}/${results.length} | 已用 ${(el / 60).toFixed(1)}分 | 预计剩余 ${(eta / 60).toFixed(1)}分`);
      writeProgress({ phase: "running", startedAt: new Date(t0).toISOString(), total: targets.length, done: i, requests: stats.total, errors: errors.length, exact: okN, elapsedSec: Math.round(el), etaSec: Math.round(eta) });
    }
    await sleep(DELAY_MS);
  }

  // 汇总
  const exactN = results.filter((r) => r.match.prizeExact).length;
  const mismatch = results.filter((r) => !r.match.prizeExact)
    .sort((a, b) => Math.abs(b.match.prizeDelta) - Math.abs(a.match.prizeDelta));
  const elapsed = (Date.now() - t0) / 1000;

  const summary = {
    board: "t1-2yo-central 2026 中央 サラ系 2歳",
    boardTotal: board.total,
    verified: results.length,
    exactCount: exactN,
    exactRate: results.length ? +(exactN / results.length * 100).toFixed(2) : null,
    mismatchCount: mismatch.length,
    progenyPagesAvg: +(results.reduce((a, r) => a + r.progenyPages, 0) / Math.max(results.length, 1)).toFixed(2),
    requests: stats.total, ok: stats.ok, err: stats.err,
    bytes: stats.bytes, elapsedSec: Math.round(elapsed),
    errors,
  };

  fs.writeFileSync(REPORT, JSON.stringify({ generatedAt: new Date().toISOString(), summary, sires: results, topMismatch: mismatch.slice(0, 20) }, null, 2));
  writeProgress({ phase: "done", ...summary });

  console.log(`\n===== 汇总 =====`);
  console.log(`验证 ${results.length} 匹，赏金完全一致 ${exactN} 匹（${summary.exactRate}%），不一致 ${mismatch.length} 匹`);
  console.log(`请求 ${stats.total} 次（成功 ${stats.ok} / 失败 ${stats.err}），耗时 ${(elapsed / 60).toFixed(1)} 分，传输 ${(stats.bytes / 1024).toFixed(1)} KB`);
  if (mismatch.length) {
    console.log(`\n不一致 TOP5：`);
    for (const m of mismatch.slice(0, 5)) console.log(`  ${m.rank}. ${m.name} 官方=${m.official.prizeOverall} 自己算=${m.computed.prizeSum} 差=${m.match.prizeDelta}`);
  }
  console.log(`\n详见 ${REPORT}`);
}

run().catch((e) => { console.error("验证失败:", e); writeProgress({ phase: "error", error: String(e.message || e) }); process.exit(1); });
