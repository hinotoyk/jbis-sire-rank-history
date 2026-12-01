// JBIS「自己算」可行性探针
// 目的：验证「从产驹一覧聚合」能否复现 JBIS 官方种马榜单数值，并记录每一次请求。
// 用法：
//   node probe/probe.mjs            # 跑 4 匹马的验证
//   node probe/probe.mjs --estimate # 仅估算请求量
//
// 产出：
//   probe/requests.jsonl  每次请求一行（ts/purpose/url/status/bytes/ms）
//   probe/report.json     结构化对比结果
//   stdout                可读摘要

import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(".");
const PROBE_DIR = path.join(ROOT, "probe");
const LOG = path.join(PROBE_DIR, "requests.jsonl");
const REPORT = path.join(PROBE_DIR, "report.json");

const UA = "Mozilla/5.0 (compatible; JBIS-Sire-Rank-History/1.2; research use; probe)";
const DELAY_MS = 1200; // 与主采集一致的礼貌间隔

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

// ---------- 解析：榜单页（复用主流程同款逻辑） ----------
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
      repProgeny: cells.length >= 12 ? horse(cells[11]) : null,
    });
  }
  return { rows, total };
}

// ---------- 解析：产驹一覧 ----------
// 行锚点：<a href="/horse/ID/" class="txt-link" ><b >马名</b></a>，块内取 生年/性别/总赏金
function parseProgeny(html) {
  const anchors = [...html.matchAll(/<a href="\/horse\/(\d{10})\/" class="txt-link"[^>]*>\s*<b\s*>([^<]+)<\/b>/g)];
  const rows = [];
  for (let k = 0; k < anchors.length; k++) {
    const s = anchors[k].index;
    const e = anchors[k + 1] ? anchors[k + 1].index : html.length;
    const blk = html.slice(s, e);
    const yob = blk.match(/<div>(\d{4})<\/div>/);
    const sex = blk.match(/<span class="txt-(male|female|gelding)"[^>]*>([^<]+)<\/span>/);
    const prize = blk.match(/<div class="jc-right">([\d,]+\.?\d*)万円<\/div>/);
    // 前走是否有记录（粗判：块内是否有 /race/result/ 链接）
    const ran = /\/race\/result\//.test(blk);
    rows.push({
      id: anchors[k][1],
      name: anchors[k][2].trim(),
      yob: yob ? +yob[1] : null,
      sex: sex ? sex[2] : null, // 牡 / 牝 / セ
      prize: prize ? parseFloat(prize[1].replace(/,/g, "")) : null, // 万円
      ran,
    });
  }
  return rows;
}

// 产驹页总页数（从分页链接粗取）
function progenyPageCount(html) {
  const pages = [...html.matchAll(/page=(\d+)/g)].map((m) => +m[1]);
  return pages.length ? Math.max(...pages) : 1;
}

// ---------- 抓取一个种马的全部产驹（自动翻页） ----------
async function fetchAllProgeny(id, { year = "0000", belong = 0, tag = "" } = {}) {
  const base = `https://www.jbis.or.jp/horse/${id}/sire/progeny/?year=${year}&belong=${belong}&sort=name&items=100`;
  const first = await get(`${base}&page=1`, `progeny:${tag}:p1`);
  const pages = progenyPageCount(first);
  let all = parseProgeny(first);
  for (let p = 2; p <= pages && p <= 60; p++) {
    await sleep(DELAY_MS);
    const html = await get(`${base}&page=${p}`, `progeny:${tag}:p${p}`);
    const rows = parseProgeny(html);
    if (!rows.length) break;
    all = all.concat(rows);
  }
  return { rows: all, pages };
}

// ---------- 目标：4 匹马 × 2 个榜单 ----------
// t1 = 2026 中央 サラ系 2歳（ranking=2, division=2）
//   → 产驹筛选 year=2024(2歳生年) belong=1(中央)
// t3 = 2026 総合 年度別サイアー サラ系（ranking=1, division=1）
//   → 产驹筛选 year=0000(全生涯) belong=0(総合)，注意：这是生涯累计，不是单年
const TARGETS = [
  {
    board: "t1-2yo-central",
    label: "2026 中央 サラ系 2歳",
    rankingQuery: { ranking: 2, division: 2, y1: 2026, kind: 1, racetype1: 1, racetype2: 1 },
    progenyFilter: { year: "2024", belong: 1 },
    sires: [
      { id: "0001237042", name: "コントレイル" },
      { id: "0001266977", name: "エフフォーリア" },
    ],
  },
  {
    board: "t3-annual-overall",
    label: "2026 総合 年度別サイアー サラ系",
    rankingQuery: { ranking: 1, division: 1, y1: 2026, kind: 1, racetype1: 1, racetype2: 1 },
    progenyFilter: { year: "0000", belong: 0 },
    sires: [
      { id: "0001120570", name: "キズナ" },
      { id: "0001155349", name: "キタサンブラック" },
    ],
  },
];

function buildRankingUrl(q, page = 1) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...q, sort: "ranking", order: "A", items: 100, page })) p.set(k, v);
  return "https://www.jbis.or.jp/ranking/result/?" + p.toString();
}

// ---------- 主流程 ----------
async function run() {
  fs.mkdirSync(PROBE_DIR, { recursive: true });
  fs.writeFileSync(LOG, ""); // 重置日志

  const report = { startedAt: new Date().toISOString(), boards: [], totals: null };

  for (const board of TARGETS) {
    console.log(`\n===== ${board.label} (${board.board}) =====`);
    // 1) 抓榜单页（ground truth）；连续翻页直到覆盖目标马或抓完
    const q = board.rankingQuery;
    let rankRows = [];
    let total = 0, page = 1, maxPage = 1;
    while (page <= maxPage && page <= 40) {
      const html = await get(buildRankingUrl(q, page), `ranking:${board.board}:p${page}`);
      const parsed = parseRanking(html);
      total = parsed.total;
      maxPage = Math.ceil(total / 100) || 1;
      rankRows = rankRows.concat(parsed.rows);
      const foundAll = board.sires.every((s) => rankRows.some((r) => r.sire && r.sire.id === s.id));
      if (foundAll) break;
      if (parsed.rows.length === 0) break;
      page++;
      await sleep(DELAY_MS);
    }
    console.log(`  榜单 total=${total}, 已抓 ${rankRows.length} 行 / ${page} 页`);

    const boardResult = { board: board.board, label: board.label, total, rankingPages: page, sires: [] };

    // 2) 逐匹抓产驹并聚合
    for (const s of board.sires) {
      const official = rankRows.find((r) => r.sire && r.sire.id === s.id) || null;
      const { rows: prog, pages: progPages } = await fetchAllProgeny(s.id, { ...board.progenyFilter, tag: s.name });
      await sleep(DELAY_MS);

      const prizeSum = prog.reduce((a, r) => a + (r.prize || 0), 0);
      const bySex = {};
      for (const r of prog) bySex[r.sex] = (bySex[r.sex] || 0) + (r.prize || 0);
      const ranCount = prog.filter((r) => r.ran).length;

      const cmp = {
        name: s.name,
        id: s.id,
        progenyPages: progPages,
        progenyRows: prog.length,
        computed: {
          prizeSum: +prizeSum.toFixed(1),
          runnersByRan: ranCount,
          bySexPrize: Object.fromEntries(Object.entries(bySex).map(([k, v]) => [k, +v.toFixed(1)])),
          // 产驹页无逐匹出走数/胜利数，以下字段无法从产驹一覧聚合：
          starts: null, wins: null, winners: null, aeiOverall: null,
        },
        official: official
          ? {
              rank: official.rank,
              starts: official.starts,
              runners: official.runners,
              wins: official.wins,
              winners: official.winners,
              prizeOverall: official.prizeOverall,
              aeiOverall: official.aeiOverall,
            }
          : null,
        match: official
          ? {
              prize: Math.abs((official.prizeOverall ?? 0) - prizeSum) < 1,
              prizeDelta: +((official.prizeOverall ?? 0) - prizeSum).toFixed(1),
              runners: official.runners === ranCount,
            }
          : null,
      };
      boardResult.sires.push(cmp);

      console.log(`  - ${s.name}: 官方赏金=${official?.prizeOverall}万 / 自己算=${prizeSum.toFixed(1)}万 (差=${cmp.match?.prizeDelta}万) ，产驹页=${progPages}页/${prog.length}行`);
      if (cmp.match && !cmp.match.prize) console.log(`    ⚠ 赏金不一致`);
    }
    report.boards.push(boardResult);
  }

  report.finishedAt = new Date().toISOString();
  report.totals = { requests: stats.total, ok: stats.ok, err: stats.err, bytes: stats.bytes };
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));

  console.log(`\n===== 汇总 =====`);
  console.log(`总请求 ${stats.total} 次（成功 ${stats.ok} / 失败 ${stats.err}），传输 ${(stats.bytes / 1024).toFixed(1)} KB`);
  console.log(`详见 ${REPORT}`);
  console.log(`请求流水 ${LOG}`);
}

run().catch((e) => { console.error("探针失败:", e); process.exit(1); });
