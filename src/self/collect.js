// 自算管道：中央 サラ系 2歳（独立于主采集，产物写 data-self/）
//
// 口径（为什么这样算）：
//   1. JBIS 的 2歳榜只给「中央」合计，没有芝/ダート、也没有牡/牝；
//   2. 产驹一覧的「総賞金」是生涯累计、且含地方/海外，不是单年、也不是中央限定；
//   3. 只有逐匹竞走成绩 CSV 能同时提供「開催（中央/地方）× 芝ダ × 着順 × 賞金」四个字段。
//
// 所以本管道 = 榜单取种马清单与官方值 → 产驹一覧取产驹（含性别、前走日期）→ 逐匹成绩 CSV
// → 只累加 JRA 10 个竞马场 → 再按 芝/ダ 与 牡/牝/セ 二次拆分。逐匹成绩与产驹页总赏金交叉校验。
//
// 用法：
//   node src/self/collect.js                 # 全量（有缓存，重复跑只补变动的马）
//   node src/self/collect.js --limit 5       # 冒烟
//   node src/self/collect.js --resume        # 断点续跑（当天 partial）
//   node src/self/collect.js --refresh       # 忽略缓存，全量重抓
//   node src/self/collect.js --year 2026     # 指定集計年度（出生年 = 年度 - 2）

import fs from "node:fs";
import path from "node:path";
import { SELF, PATHS, JRA_COURSES, SEX_KEYS, pathsFor } from "./config.js";
import { createFetcher } from "./lib/net.js";
import { parseRows, parseProgenyRows, progenyPageCount, parseRecordCsv } from "./lib/parse.js";

// ---------- 参数 ----------
const opt = { limit: Infinity, resume: false, refresh: false, year: null };
{
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--limit") opt.limit = parseInt(a[++i], 10);
    else if (a[i] === "--resume") opt.resume = true;
    else if (a[i] === "--refresh") opt.refresh = true;
    else if (a[i] === "--year") opt.year = parseInt(a[++i], 10);
  }
}

function jstNow() {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  const date = `${g("year")}-${g("month")}-${g("day")}`;
  return { date, capturedAt: `${date}T${g("hour")}:${g("minute")}:${g("second")}+09:00` };
}

const now = jstNow();
const boardYear = opt.year ?? parseInt(now.date.slice(0, 4), 10);
const birthYear = boardYear - 2; // 2歳 = 当年 - 2 出生
const P = pathsFor(now.date);

for (const d of [path.dirname(P.snapshot), PATHS.cache, PATHS.run, path.dirname(P.log)]) {
  fs.mkdirSync(d, { recursive: true });
}

const fetcher = createFetcher({
  logFile: P.log,
  intervalMs: SELF.intervalMs,
  maxConcurrent: SELF.maxConcurrent,
  retries: SELF.retries,
  timeoutMs: SELF.timeoutMs,
  banMs: SELF.banMs,
});

console.log(`[self] ${SELF.id} 集計年度=${boardYear} 出生年=${birthYear} 快照=${P.snapshot}`);

// ---------- 1) 官方榜单：种马清单 + 官方值（作为校验基准） ----------
async function fetchRanking() {
  const base = {
    kind: SELF.kind, racetype1: 1, racetype2: 1, condition: 1,
    sort: "ranking", order: "A", items: 100, ...SELF.ranking, y1: boardYear,
  };
  const url = (page) => "https://www.jbis.or.jp/ranking/result/?" + new URLSearchParams({ ...base, page }).toString();

  const first = parseRows(await fetcher.html(url(1), "ranking:p1"));
  let rows = first.rows;
  let page = 1;
  while (rows.length < first.total && page < 40) {
    page++;
    const part = parseRows(await fetcher.html(url(page), `ranking:p${page}`));
    if (!part.rows.length) break;
    rows = rows.concat(part.rows);
  }
  return { rows, total: first.total, pages: page };
}

// ---------- 2) 产驹一覧（生年过滤；belong=0 取全部所属，避免漏掉地方所属但赢过中央的马） ----------
// 当天缓存：产驹一覧只在有马出走后变化，续跑/重跑不必重抓（省 ~270 次请求）
const progenyCachePath = (sireId) => path.join(PATHS.cache, `progeny-${sireId}-${birthYear}.json`);

async function fetchProgeny(sire) {
  if (!opt.refresh) {
    try {
      const c = JSON.parse(fs.readFileSync(progenyCachePath(sire.id), "utf8"));
      if (c.date === now.date && Array.isArray(c.rows)) return { rows: c.rows, pages: c.pages, cached: true };
    } catch { /* 无缓存 */ }
  }
  const base =
    `https://www.jbis.or.jp/horse/${sire.id}/sire/progeny/` +
    `?year=${birthYear}&belong=0&sort=name&items=${SELF.items}`;
  const first = await fetcher.html(`${base}&page=1`, `progeny:${sire.name}:p1`);
  let rows = parseProgenyRows(first);
  let pages = Math.min(progenyPageCount(first), 25);
  // 首屏正好抓满一页但分页器没解析出第 2 页时，多探一页兜底
  if (rows.length >= SELF.items && pages === 1) pages = 2;
  for (let p = 2; p <= pages; p++) {
    const part = parseProgenyRows(await fetcher.html(`${base}&page=${p}`, `progeny:${sire.name}:p${p}`));
    if (!part.length) break;
    rows = rows.concat(part);
  }
  const seen = new Set();
  rows = rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
  fs.writeFileSync(progenyCachePath(sire.id), JSON.stringify({ date: now.date, pages, rows }));
  return { rows, pages, cached: false };
}

// ---------- 3) 逐匹成绩（缓存：前走日期未变则复用） ----------
const cachePath = (id) => path.join(PATHS.cache, `${id}.json`);

function loadCache(id) {
  try {
    return JSON.parse(fs.readFileSync(cachePath(id), "utf8"));
  } catch {
    return null;
  }
}

function cacheFresh(c, horse) {
  if (!c || !Array.isArray(c.races)) return false;
  if (c.listingLastRace !== horse.lastRace) return false;
  const ageDays = (Date.now() - Date.parse(c.fetchedAt)) / 86400000;
  return ageDays < SELF.refreshDays;
}

async function fetchRecord(horse) {
  const text = await fetcher.csv(`https://www.jbis.or.jp/horse/csv/${horse.id}/record/`, `record:${horse.name}`);
  return parseRecordCsv(text);
}

// ---------- 4) 聚合 ----------
function emptySexBucket() {
  return { prizeCentral: 0, prizeTurf: 0, prizeDirt: 0, earners: 0, runs: 0, wins: 0 };
}

function aggregate(horses) {
  const bySex = Object.fromEntries(SEX_KEYS.map((s) => [s, emptySexBucket()]));
  const t = {
    prizeCentral: 0, prizeTurf: 0, prizeDirt: 0, prizeAnyVenue: 0,
    runs: 0, wins: 0, gradedWins: 0, earners: 0,
  };
  const prizeMismatch = [];

  for (const h of horses) {
    const races = h.races || [];
    const sex = bySex[h.sex];
    let anyVenue = 0;
    let central = 0;

    for (const r of races) {
      anyVenue += r.prize;
      if (!JRA_COURSES.has(r.course)) continue; // 地方/海外不计入中央榜
      central += r.prize;
      t.runs++;
      if (sex) sex.runs++;
      if (r.surface === "芝") {
        t.prizeTurf += r.prize;
        if (sex) sex.prizeTurf += r.prize;
      } else if (r.surface === "ダ") {
        t.prizeDirt += r.prize;
        if (sex) sex.prizeDirt += r.prize;
      }
      if (r.rank === 1) {
        t.wins++;
        if (sex) sex.wins++;
        if (r.grade) t.gradedWins++;
      }
    }

    t.prizeCentral += central;
    if (sex) sex.prizeCentral += central;
    t.prizeAnyVenue += anyVenue;
    if (central > 0) {
      t.earners++;
      if (sex) sex.earners++;
    }
    // 逐匹交叉校验：成绩 CSV 合计应等于产驹页的生涯総賞金
    if (races.length && Math.abs(anyVenue - h.prize) > 0.05) {
      prizeMismatch.push({ name: h.name, listing: h.prize, records: +anyVenue.toFixed(1) });
    }
  }

  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? +v.toFixed(1) : v]));
  return {
    totals: round(t),
    bySex: Object.fromEntries(Object.entries(bySex).map(([k, v]) => [k, round(v)])),
    prizeMismatch,
  };
}

// ---------- 5) 主流程 ----------
// 榜单是后续一切的前提，单独硬重试：JBIS 会随机/短时封禁 /horse 与 /ranking，等它过去即可
async function fetchRankingWithWait() {
  for (let tries = 1; tries <= 25; tries++) {
    try {
      return await fetchRanking();
    } catch (e) {
      const wait = Math.min(60 * tries, 300) * 1000;
      console.log(`[self] 榜单拉取失败（${e.message}），${Math.round(wait / 1000)}s 后重试（${tries}/25）`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw new Error("榜单连续 25 次失败，放弃");
}
const ranking = await fetchRankingWithWait();
console.log(`[self] 官方榜单 ${ranking.total} 頭（${ranking.pages} 页）`);

const targets = ranking.rows.slice(0, Number.isFinite(opt.limit) ? opt.limit : undefined);
const partial = loadPartial();
// incomplete（成绩页抓取失败）的行不能进完成集，否则续跑会永远跳过它
const done = new Map((partial?.rows || []).filter((r) => r.self && !r.incomplete).map((r) => [r.sire.id, r]));
if (done.size) console.log(`[self] 断点续跑：已完成 ${done.size} 頭`);

const rows = [];
const startedAt = Date.now();
let i = 0;

for (const o of targets) {
  i++;
  if (done.has(o.sire.id)) {
    rows.push(done.get(o.sire.id));
    continue;
  }

  const t0 = Date.now();
  let progeny = { rows: [], pages: 0 };
  let recFetched = 0;
  const recFailed = [];
  try {
    progeny = await fetchProgeny(o.sire);

    // 只对有赏金的产驹取成绩（0 赏金马对赏金聚合无贡献，抓了也是空转）
    const earners = progeny.rows.filter((h) => h.prize > 0);
    await mapLimit(earners, SELF.maxConcurrent, async (h) => {
      const c = loadCache(h.id);
      if (!opt.refresh && cacheFresh(c, h)) {
        h.races = c.races;
        return;
      }
      try {
        h.races = await fetchRecord(h);
        recFetched++;
        fs.writeFileSync(cachePath(h.id), JSON.stringify({
          id: h.id, name: h.name, fetchedAt: new Date().toISOString(),
          listingLastRace: h.lastRace, listingPrize: h.prize, races: h.races,
        }));
      } catch (e) {
        // 失败的马不写缓存、不置 0，否则会被当成「零赏金」静默低估
        h.races = null;
        recFailed.push(h.name);
        console.log(`  ! ${h.name} 成绩抓取失败: ${e.message}`);
      }
    });

    // 有抓取失败 → 该种马标记 incomplete：不写进断点完成集，下次 --resume 重算
    if (recFailed.length) {
      rows.push({
        sire: { id: o.sire.id, name: o.sire.name },
        official: { rank: o.rank, prizeOverall: o.prizeOverall, starts: o.starts, runners: o.runners, wins: o.wins, winners: o.winners, aeiOverall: o.aeiOverall },
        self: null, diff: null, bySex: null,
        incomplete: { recordsFailed: recFailed.length, horses: recFailed.slice(0, 10) },
      });
      console.log(`[${i}/${targets.length}] ⚠ ${o.sire.name} 成绩失败 ${recFailed.length} 匹，留待续跑`);
      if (i % 5 === 0 || i === targets.length) savePartial({ date: now.date, boardYear, rows });
      continue;
    }

    const agg = aggregate(progeny.rows);
    const official = {
      rank: o.rank, prizeOverall: o.prizeOverall, starts: o.starts, runners: o.runners,
      wins: o.wins, winners: o.winners, aeiOverall: o.aeiOverall,
    };
    const diff = +(agg.totals.prizeCentral - (o.prizeOverall || 0)).toFixed(1);

    rows.push({
      sire: { id: o.sire.id, name: o.sire.name },
      official,
      self: agg.totals,
      diff: { prize: diff, exact: Math.abs(diff) < 1 },
      bySex: agg.bySex,
      progeny: {
        total: progeny.rows.length,
        earners: progeny.rows.filter((h) => h.prize > 0).length,
        bySexCount: Object.fromEntries(SEX_KEYS.map((s) => [s, progeny.rows.filter((h) => h.sex === s).length])),
      },
      coverage: { pages: progeny.pages, recordsFetched: recFetched, recordsCached: progeny.rows.filter((h) => h.prize > 0).length - recFetched },
      prizeMismatch: agg.prizeMismatch.slice(0, 5),
      ms: Date.now() - t0,
    });

    const mark = Math.abs(diff) < 1 ? "✓" : "✗";
    console.log(
      `[${String(i).padStart(3)}/${targets.length}] ${mark} ${o.sire.name.padEnd(20)} ` +
      `官方=${String(o.prizeOverall).padStart(8)} 自算=${agg.totals.prizeCentral.toFixed(1).padStart(9)} ` +
      `差=${String(diff).padStart(7)} 芝=${agg.totals.prizeTurf.toFixed(0).padStart(7)} ダ=${agg.totals.prizeDirt.toFixed(0).padStart(7)} ` +
      `产驹=${progeny.rows.length} 成绩页+${recFetched}`
    );
  } catch (e) {
    console.log(`[${i}/${targets.length}] ! ${o.sire.name} 失败: ${e.message}`);
    rows.push({
      sire: { id: o.sire.id, name: o.sire.name },
      official: { rank: o.rank, prizeOverall: o.prizeOverall, starts: o.starts, runners: o.runners, wins: o.wins, winners: o.winners, aeiOverall: o.aeiOverall },
      self: null, diff: null, bySex: null, error: String(e.message || e),
    });
  }

  if (i % 5 === 0 || i === targets.length) savePartial({ date: now.date, boardYear, rows });
}

// ---------- 6) 排序 / 汇总 / 落盘 ----------
const valid = rows.filter((r) => r.self);
const pending = rows.filter((r) => !r.self);
valid.sort((a, b) => b.self.prizeCentral - a.self.prizeCentral);
valid.forEach((r, k) => (r.selfRank = k + 1));

const sum = (arr, f) => +arr.reduce((a, x) => a + (f(x) || 0), 0).toFixed(1);
const officialPrize = sum(valid, (r) => r.official.prizeOverall);
const selfPrize = sum(valid, (r) => r.self.prizeCentral);

const sexTotals = Object.fromEntries(SEX_KEYS.map((s) => {
  const p = sum(valid, (r) => r.bySex[s].prizeCentral);
  return [s, {
    prizeCentral: p,
    prizeTurf: sum(valid, (r) => r.bySex[s].prizeTurf),
    prizeDirt: sum(valid, (r) => r.bySex[s].prizeDirt),
    earners: valid.reduce((a, r) => a + r.bySex[s].earners, 0),
    progenyCount: valid.reduce((a, r) => a + r.progeny.bySexCount[s], 0),
    share: +(p / (selfPrize || 1) * 100).toFixed(2),
  }];
}));

const snapshot = {
  schema: "jbis.sire.self/v1",
  id: SELF.id,
  name: SELF.name,
  date: now.date,
  capturedAt: now.capturedAt,
  boardYear,
  birthYear,
  method: "官方榜单取种马清单 → 产驹一覧(生年, belong=0) → 逐匹竞走成绩 CSV → 只累加 JRA 10 场 → 按 芝/ダ 与 牡/牝/セ 二次拆分",
  caveats: [
    "赏金口径 = 中央 10 竞马场；地方/海外赏金不计入（与 JBIS 中央榜一致）",
    "芝 + ダート 之和小于总合，差额为障害（跳栏）赛，非误差",
    "runs/wins 仅覆盖「有赏金产驹」（0 赏金马未抓成绩页），低于官方出走/胜利数属预期",
    "本榜为自算，非 JBIS 官方发布的维度；官方值仅作校验",
  ],
  source: {
    ranking: `https://www.jbis.or.jp/ranking/result/?ranking=2&division=2&y1=${boardYear}&kind=1&racetype1=1`,
    progeny: "https://www.jbis.or.jp/horse/{sireId}/sire/progeny/?year={birthYear}&belong=0",
    record: "https://www.jbis.or.jp/horse/csv/{horseId}/record/",
  },
  totals: {
    sires: valid.length,
    officialPrize,
    selfPrizeCentral: selfPrize,
    diff: +(selfPrize - officialPrize).toFixed(1),
    diffRate: +((selfPrize - officialPrize) / (officialPrize || 1) * 100).toFixed(3),
    exactSires: valid.filter((r) => r.diff.exact).length,
    progenyRows: valid.reduce((a, r) => a + r.progeny.total, 0),
    prizeMismatchHorses: valid.reduce((a, r) => a + r.prizeMismatch.length, 0),
  },
  bySex: sexTotals,
  status: pending.length ? "partial" : "complete",
  pending: pending.map((r) => ({ sire: r.sire, reason: r.incomplete ? `records failed: ${r.incomplete.recordsFailed}` : r.error })),
  rows: valid,
  requests: {
    total: fetcher.stats.total, ok: fetcher.stats.ok, err: fetcher.stats.err,
    blocked403: fetcher.stats.blocked,
    byPurpose: fetcher.stats.byPurpose, bytes: fetcher.stats.bytes,
    elapsedSec: Math.round((Date.now() - startedAt) / 1000),
  },
  log: P.log,
};

fs.writeFileSync(P.snapshot, JSON.stringify(snapshot));
fs.writeFileSync(P.progress, JSON.stringify({
  date: now.date, boardYear, finished: valid.length, expected: ranking.total,
  requests: fetcher.stats.total, elapsedSec: snapshot.requests.elapsedSec,
  updatedAt: new Date().toISOString(),
}, null, 2));
if (pending.length) {
  console.log(`\n[!] 未完成 ${pending.length} 頭（成绩页抓取失败），已保留断点，请用 --resume 续跑`);
} else if (fs.existsSync(P.partial)) {
  fs.rmSync(P.partial);
}

console.log("\n=== 汇总 ===");
console.log(`种马 ${valid.length} 頭（未完成 ${pending.length}）| 官方合计 ${officialPrize.toFixed(1)} 万 | 自算 ${selfPrize.toFixed(1)} 万 | 差 ${(selfPrize - officialPrize).toFixed(1)} 万 (${snapshot.totals.diffRate}%)`);
console.log(`逐匹完全一致 ${snapshot.totals.exactSires}/${valid.length}`);
console.log(`牡 ${sexTotals["牡"].share}% / 牝 ${sexTotals["牝"].share}% （セ ${sexTotals["セ"].prizeCentral} 万）`);
console.log(`请求 ${fetcher.stats.total} 次（ok ${fetcher.stats.ok} / err ${fetcher.stats.err} / 403 ${fetcher.stats.blocked}），耗时 ${snapshot.requests.elapsedSec}s`);
console.log(`快照 -> ${P.snapshot}`);

// ---------- 工具 ----------
// 限并发 map：让成绩页请求真正并行（全局间隔门在 net.js 里，这里只控制同时在飞数）
async function mapLimit(items, limit, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

function loadPartial() {
  if (!opt.resume) return null;
  try {
    const p = JSON.parse(fs.readFileSync(P.partial, "utf8"));
    return p.date === now.date && p.boardYear === boardYear ? p : null;
  } catch {
    return null;
  }
}

function savePartial(obj) {
  const tmp = P.partial + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, P.partial);
}
