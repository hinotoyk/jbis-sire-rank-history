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
import zlib from "node:zlib";
import { SELF, PATHS, JRA_COURSES, SEX_KEYS, pathsFor } from "./config.js";
import { createFetcher } from "./lib/net.js";
import { parseRows, parseProgenyRows, progenyPageCount, parseRecordCsv } from "./lib/parse.js";
// 聚合/装配走共享模块：与 recalc.js 同一个出口，避免「日常采集」与「离线重算」口径分叉
import { aggregate } from "./lib/aggregate.js";
import { assemble, buildRaceDetails } from "./lib/rebuild.js";
import { writeSnapshot, readSnapshot, listSnapshotDates } from "./lib/snapshot.js";

// ---------- 参数 ----------
const opt = { limit: Infinity, resume: false, refresh: false, recalc: false, year: null };
{
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--limit") opt.limit = parseInt(a[++i], 10);
    else if (a[i] === "--resume") opt.resume = true;
    else if (a[i] === "--refresh") opt.refresh = true;
    else if (a[i] === "--recalc") opt.recalc = true;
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

// 产驹缓存只读入口：复用判定与增量抓取都靠它，避免每处各写一遍 JSON.parse
function readProgenyCache(sireId) {
  try {
    const c = JSON.parse(fs.readFileSync(progenyCachePath(sireId), "utf8"));
    return Array.isArray(c.rows) ? c : null;
  } catch {
    return null;
  }
}

async function fetchProgeny(sire, reuseCache = false) {
  if (!opt.refresh) {
    const c = readProgenyCache(sire.id);
    // reuseCache：官方值未变 → 产驹清单一字未动，跨日也照用（增量模式的核心）
    if (c && (reuseCache || c.date === now.date))
      return { rows: c.rows, pages: c.pages, cached: true };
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

// 缓存结构升级：v3 起 races 需要 status（区分 中止 / 除外 / 取消）。
// 老缓存里这些行只有 rank=null，没有 status，会被当成普通着外计入回数——
// 与官方榜口径不符，且无法在本地判定，所以只能重抓（全榜仅 20 余匹，成本可忽略）。
// 只看中央赛事：地方/海外的 null 行不参与中央榜，不值得为它们重抓。
const needsStatusBackfill = (races) =>
  (races || []).some((r) => r.rank === null && r.status === undefined && JRA_COURSES.has(r.course));

function cacheFresh(c, horse, trust = false) {
  if (!c || !Array.isArray(c.races)) return false;
  if (needsStatusBackfill(c.races)) return false;
  // trust：官方值未变，说明该种马没有新出走，缓存就是最新——不再看前走日期与保鲜期。
  // 前走日期本身不可靠（会滞后或恒空），正常情况下只能当「有变化」的提示，不能当唯一依据。
  if (trust) return true;
  if (c.listingLastRace !== horse.lastRace) return false;
  const ageDays = (Date.now() - Date.parse(c.fetchedAt)) / 86400000;
  return ageDays < SELF.refreshDays;
}

async function fetchRecord(horse) {
  const text = await fetcher.csv(`https://www.jbis.or.jp/horse/csv/${horse.id}/record/`, `record:${horse.name}`);
  return parseRecordCsv(text);
}

// ---------- 4) 聚合 ----------
// 聚合实现已抽到 lib/aggregate.js（九宫格 + 战绩四段 + 胜场距离 + 时间窗口），
// 聚合后的「排名 / 期间 Δ / 逐场明细」装配在 lib/rebuild.js。
// 这里只保留采集流程本身的逻辑，避免同一口径出现两份实现。

// 官方榜单行 → 快照里的 official 字段。
// 必须带全 12 列对应的值：前端「合計・合計」直接用这里（自算在这一格本就应逐匹等于官方），
// 少了字段就会让合計格的 AEI 重/賞金重賞/代表産駒 退回自算值或空白。
const officialOf = (o) => ({
  rank: o.rank,
  starts: o.starts, runners: o.runners, wins: o.wins, winners: o.winners,
  gradedWins: o.gradedWins, gradedWinners: o.gradedWinners,
  aeiOverall: o.aeiOverall, aeiGraded: o.aeiGraded,
  prizeOverall: o.prizeOverall, prizeGraded: o.prizeGraded,
  repProgeny: o.repProgeny || null,
});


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

// ---------- 增量判定：官方值一日未变，该种马就一次请求都不发 ----------
// 依据：产驹一覧只在「该种马有新马出走」时变化，而新出走必然改动官方榜的
// 出走回数/頭数/勝利/賞金。所以官方这几个值同日相同 ⇒ 产驹清单与成绩都无需重抓。
// 效果：无赛日 = 0 次请求（只剩榜单本身 3 页）；赛日只处理真正变化的种马。
const SIG_FIELDS = [
  "starts", "runners", "wins", "winners",
  "gradedWins", "gradedWinners", "prizeOverall", "prizeGraded",
];
const officialSig = (o) => SIG_FIELDS.map((k) => o?.[k] ?? "").join("|");

function loadPrevSnapshot(dir, beforeDate) {
  if (!fs.existsSync(dir)) return null;
  const years = fs.readdirSync(dir).filter((n) => /^\d{4}$/.test(n)).sort().reverse();
  for (const y of years) {
    const dates = listSnapshotDates(path.join(dir, y)).filter((d) => d < beforeDate);
    if (!dates.length) continue;
    const d = dates[dates.length - 1];
    const snap = readSnapshot(path.join(dir, y), d);
    if (snap?.rows) return { date: d, snap };
  }
  return null;
}

const prev = opt.recalc ? null : loadPrevSnapshot(PATHS.data, now.date);
const prevRows = new Map((prev?.snap?.rows || []).map((r) => [r.sire.id, r]));
if (prev) console.log(`[self] 增量基准 ${prev.date}：${prevRows.size} 頭`);
else console.log("[self] 无上份快照可比，本轮按全量处理");

// 可复用条件（2026-12-11 事故后重写）
//
// 官方那 8 项数值一字未变 ⇒ 该种马没有新马出走 ⇒ 产驹清单一字未动 ⇒ 已有的成绩缓存就是最新结果。
// 旧实现在此之上又要求「自算回数/头数与官方逐项相等」，但自算口径本就更窄
// （官方含地方/海外出走与障害，见 caveats），永远不可能相等 —— 实测 12-10 有 37 头因此
// 被判不可复用，每天都要重抓产驹一覧。2026-12-11 的网络抖动恰好砸在这约 40 次请求上，
// 排名最前的 9 头（含官方 #1 エフフォーリア）全部 60s 超时 → 整头被丢弃。
//
// 现在只保留「真的不能复用」的三类判据：缓存缺失、产驹清单比上份快照缩水（上次就漏抓，
// 即 v1 缓存少 55 匹那类）、自算值反超官方（聚合口径炸了，例如同一场重复计）。
// 「自算 < 官方」是口径差，不是异常，不再阻断复用。
function reusableOffline(o) {
  if (opt.refresh || !prev) return false;
  const p = prevRows.get(o.sire.id);
  if (!p) return false;
  if (officialSig(p.official) !== officialSig(officialOf(o))) return false;
  const c = p.cells?.["overall|overall"];
  if (!c) return false;
  // 缓存本身必须还在：否则「复用」会读成空成绩，把整头种马算成 0 却仍标记为一致。
  // 缓存目录整体丢失时这一条会把所有种马都退回正常抓取。
  const cached = readProgenyCache(o.sire.id);
  if (!cached) return false;
  // 产驹清单不得比上份快照缩水（官方值未变时正常应完全相等）
  if (cached.rows.length < (p.progeny?.total ?? 0)) return false;
  // 自算值只能「小于等于官方」；反超即口径异常，退回重抓
  if ((c.runs || 0) > (o.starts || 0) || (c.runners || 0) > (o.runners || 0)) return false;
  if ((c.prizeCentral || 0) > (o.prizeOverall || 0) + 0.5) return false;
  return true;
}

// 抓取失败时的降级：有上一份快照的完整行就原样沿用，没有才记为 pending。
// 2026-12-11 教训：整头丢弃会让榜少行、所有顺位前移（官方 #1 都消失），
// 而 totals 只对留下的行求和 → diff 仍是 0，谁也发现不了。留行 + 标记远比缺行安全。
function carryPrev(o, reason) {
  const p = prevRows.get(o.sire.id);
  if (!p || !p.self || !p.cells) return null;
  const row = JSON.parse(JSON.stringify(p));
  // 官方列换成当日值：沿用的是「自算」，官方那一列没有理由跟着变旧。
  // diff 也按当日官方重算 —— 否则哪天官方值变了、这一头又恰好抓失败，
  // exactSires 会拿昨天的 diff 说「0 误差」，又把问题藏起来。
  row.official = officialOf(o);
  const diff = +(row.self.prizeCentral - (o.prizeOverall || 0)).toFixed(1);
  row.diff = { prize: diff, exact: Math.abs(diff) < 1, stale: true };
  row.stale = { from: prev.date, reason, at: now.capturedAt };
  return row;
}
const partial = loadPartial();
// incomplete（成绩页抓取失败）的行不能进完成集，否则续跑会永远跳过它
// --recalc：忽略完成集，全量按当前口径重放。成绩页/产驹页都走缓存，正常不产生网络请求，
// 用于「聚合口径修正后不需要重抓」的场景（例如重賞判定、场地归类改了）。
const done = new Map(
  (opt.recalc ? [] : partial?.rows || []).filter((r) => r.self && !r.incomplete).map((r) => [r.sire.id, r])
);
if (opt.recalc) console.log("[self] --recalc：忽略断点完成集，按缓存全量重算");
else if (done.size) console.log(`[self] 断点续跑：已完成 ${done.size} 頭`);

const rows = [];      // 断点用（含未完成行），每 5 頭落盘
const items = [];     // 参与装配的種馬（有产驹成绩，最终 cells/periods 由 assemble 产出）
const carried = [];   // 无法重算的行：断点续跑跳过的、抓取失败/incomplete 的，原样保留
const startedAt = Date.now();
let i = 0;
let reusedSires = 0;  // 官方值未变、整头跳过网络请求的种马数

for (const o of targets) {
  i++;
  if (done.has(o.sire.id)) {
    const d = done.get(o.sire.id);
    rows.push(d);
    // 断点已完成的头不重抓，但要用本地缓存重建进 items 参与装配：
    // 若原样塞进 carried，assemble 只会给本次重算的少数头算 periods，其余行的 periods 会缺失
    //（2026-12-21 实测：224/257 行无 periods → 前端日/周/月 Δ 全显示 0）
    const cachedProgeny = (() => {
      const c = readProgenyCache(o.sire.id);
      if (!c || !Array.isArray(c.rows)) return null;
      return c.rows.map((h) => {
        const hc = loadCache(h.id);
        return { ...h, races: hc && Array.isArray(hc.races) ? hc.races : [] };
      });
    })();
    if (cachedProgeny) {
      items.push({
        sire: d.sire, official: d.official || officialOf(o), progeny: cachedProgeny,
        progenyMeta: d.progeny || null, coverage: d.coverage || null, ms: d.ms || 0, fallback: d,
      });
    } else {
      carried.push(d);
    }
    continue;
  }

  const t0 = Date.now();
  let reuse = reusableOffline(o);
  let progeny = { rows: [], pages: 0 };
  let recFetched = 0;
  const recFailed = [];
  try {
    progeny = await fetchProgeny(o.sire, reuse);

    // 复用路径把「官方值未变 + 无成绩缓存」当成没出走（races=[]）。缓存被裁掉/丢失时
    // 这会把整头种马静默算小，所以复用前先验证：凡有赏金或有前走日期的产驹都必须有缓存，
    // 缺一个就退回常规抓取（官方值没变，重抓的也只是这一头，成本可控）。
    if (reuse) {
      const lacking = progeny.rows.filter((h) => (h.prize > 0 || h.lastRace) && !fs.existsSync(cachePath(h.id)));
      if (lacking.length) {
        console.log(`  ~ ${o.sire.name} 复用前提不成立（${lacking.length} 匹缺成绩缓存），改走常规抓取`);
        reuse = false;
      } else {
        reusedSires++;
      }
    }

    // 出走过的产驹都要取成绩：0 赏金马不影响赏金聚合，但直接决定「出走 回/頭」两列，
    // 只抓有赏金的会把这列系统性低估（实测漏掉约 18% 的产驹、少算约 1/4 的出走回数）。
    // 完全没出走的（lastRace 为空）不必抓——2 歳赛季还没出场，成绩页必然空。
    //
    // reuse（官方值未变）时不能再用这个条件筛：补抓回来的马恰好都是
    // 「0 赏金 + 前走为空」，一筛就被排除，缓存里的成绩永远进不了榜单。
    // 此时改为遍历全部产驹——有缓存就用，没缓存说明确实没跑，按空成绩处理。
    const toFetch = reuse
      ? progeny.rows
      : progeny.rows.filter((h) => h.prize > 0 || h.lastRace);
    await mapLimit(toFetch, SELF.maxConcurrent, async (h) => {
      const c = loadCache(h.id);
      if (!opt.refresh && cacheFresh(c, h, reuse)) {
        h.races = c.races;
        return;
      }
      if (reuse) { h.races = []; return; } // 官方值未变 + 无缓存 ⇒ 这匹马确实没出走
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

    // 有抓取失败 → 优先沿用上份快照的完整行（值是真值，只是日期旧，标 stale）；
    // 上份也没有才标记 incomplete：不写进断点完成集，下次 --resume 重算
    if (recFailed.length) {
      const carry = carryPrev(o, `成绩抓取失败 ${recFailed.length} 匹：${recFailed.slice(0, 5).join("、")}`);
      if (carry) {
        rows.push(carry);
        carried.push(carry);
        console.log(`[${i}/${targets.length}] ↺ ${o.sire.name} 成绩失败 ${recFailed.length} 匹 → 沿用 ${prev.date} 完整值（不丢行）`);
      } else {
        const inc = {
          sire: { id: o.sire.id, name: o.sire.name },
          official: officialOf(o),
          self: null, diff: null, bySex: null,
          incomplete: { recordsFailed: recFailed.length, horses: recFailed.slice(0, 10) },
        };
        rows.push(inc);
        carried.push(inc); // 成绩不全，不进装配（否则会被当成完整数据算进榜）
        console.log(`[${i}/${targets.length}] ⚠ ${o.sire.name} 成绩失败 ${recFailed.length} 匹，留待续跑`);
      }
      if (i % 5 === 0 || i === targets.length) savePartial({ date: now.date, boardYear, rows });
      continue;
    }

    const agg = aggregate(progeny.rows);
    const official = officialOf(o);
    const diff = +(agg.totals.prizeCentral - (o.prizeOverall || 0)).toFixed(1);

    const progenyMeta = {
      total: progeny.rows.length,
      earners: progeny.rows.filter((h) => h.prize > 0).length,
      bySexCount: Object.fromEntries(SEX_KEYS.map((s) => [s, progeny.rows.filter((h) => h.sex === s).length])),
    };
    const coverage = { pages: progeny.pages, recordsFetched: recFetched, recordsCached: toFetch.length - recFetched };
    const ms = Date.now() - t0;

    // 断点行：只留判断「已完成」所需的最小信息 + cells，最终产物在循环后用 assemble 重出
    const row = {
      sire: { id: o.sire.id, name: o.sire.name },
      official,
      self: agg.totals,
      diff: { prize: diff, exact: Math.abs(diff) < 1 },
      bySex: agg.bySex,
      cells: agg.cells, // 場|性 九宫格（前端导航按此切换，rank 在 build 侧计算）
      progeny: progenyMeta,
      coverage,
      prizeMismatch: agg.prizeMismatch.slice(0, 5),
      ms,
    };
    rows.push(row);
    items.push({
      sire: row.sire, official, progeny: progeny.rows,
      progenyMeta, coverage, ms, fallback: row,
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
    const carry = carryPrev(o, `产驹页抓取失败：${String(e.message || e)}`);
    if (carry) {
      rows.push(carry);
      carried.push(carry);
      console.log(`[${i}/${targets.length}] ↺ ${o.sire.name} 沿用 ${prev.date} 完整值（不丢行）`);
    } else {
      const err = {
        sire: { id: o.sire.id, name: o.sire.name },
        official: officialOf(o),
        self: null, diff: null, bySex: null, error: String(e.message || e),
      };
      rows.push(err);
      carried.push(err);
    }
  }

  if (i % 5 === 0 || i === targets.length) savePartial({ date: now.date, boardYear, rows });
}

// ---------- 6) 装配 / 排序 / 汇总 / 落盘 ----------
// 采集阶段只负责把「产驹 + 成绩」取齐；排名、期间 Δ、逐场明细统一由 assemble 产出，
// 与 recalc.js 走同一条路径（口径不分叉）。
const built = items.length ? assemble(items, { date: now.date, boardYear }) : { rows: [], windows: null };
const assembled = built.rows;
const allRows = [...assembled, ...carried];
const valid = allRows.filter((r) => r.self);
const pending = allRows.filter((r) => !r.self);
valid.sort((a, b) => b.self.prizeCentral - a.self.prizeCentral);
valid.forEach((r, k) => (r.selfRank = k + 1));

const sum = (arr, f) => +arr.reduce((a, x) => a + (f(x) || 0), 0).toFixed(1);
// 官方合计必须按「官方全榜」求和，不能只对入榜行求和：
// 只对入榜行求和时，缺一头就等于官方值也缺一块 → diff 恒为 0、「逐匹 0 误差」自我印证，
// 缺失永远查不出来。2026-12-11 就是这样丢了 9 头、166,420 万，而 diff 仍然是 0。
const officialPrize = +ranking.rows.reduce((a, o) => a + (o.prizeOverall || 0), 0).toFixed(1);
const selfPrize = sum(valid, (r) => r.self.prizeCentral);
const staleRows = valid.filter((r) => r.stale);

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
  schema: "jbis.sire.self/v3",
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
    "runs/wins 覆盖全部出走过（或有赏金）的产驹；两者都不满足的当歳未出走马不计，故低于官方出走数属预期（差额来自未出走马与地方/海外赛事）",
    "本榜为自算，非 JBIS 官方发布的维度；官方值仅作校验",
  ],
  source: {
    ranking: `https://www.jbis.or.jp/ranking/result/?ranking=2&division=2&y1=${boardYear}&kind=1&racetype1=1`,
    progeny: "https://www.jbis.or.jp/horse/{sireId}/sire/progeny/?year={birthYear}&belong=0",
    record: "https://www.jbis.or.jp/horse/csv/{horseId}/record/",
  },
  totals: {
    sires: valid.length,
    // 官方榜条目数 vs 实际入榜数：不等就是「缺行」，必须能一眼看出来（旧版只看 pending，
    // 而 pending 只会因为「连上份快照都没有」才产生，正常日子里它永远是 0）
    expectedSires: ranking.total,
    missingSires: ranking.total - valid.length,
    staleSires: staleRows.length,
    officialPrize,
    selfPrizeCentral: selfPrize,
    diff: +(selfPrize - officialPrize).toFixed(1),
    diffRate: +((selfPrize - officialPrize) / (officialPrize || 1) * 100).toFixed(3),
    exactSires: valid.filter((r) => r.diff.exact).length,
    progenyRows: valid.reduce((a, r) => a + r.progeny.total, 0),
    prizeMismatchHorses: valid.reduce((a, r) => a + r.prizeMismatch.length, 0),
  },
  bySex: sexTotals,
  // 期间定义（日/周/月/年）：语义与官方榜一致 —— 都是「相对上一同粒度周期的增量」，
  // 不改变榜单本身的排序与赏金，只驱动 Δ順位 / Δ賞金 两列（前端「期間」行）。
  periods: {
    keys: ["day", "week", "month", "year"],
    windows: built.windows
      ? Object.fromEntries(Object.entries(built.windows).map(([k, w]) => [k, { ...w }]))
      : {},
  },
  // partial 的判据不再只看 pending，而是「入榜行数是否等于官方榜条目数」：
  // 缺行是必须能被下游（前端 / CI 校验 / 人眼）发现的事实。
  status: pending.length || valid.length !== ranking.total ? "partial" : "complete",
  pending: pending.map((r) => ({ sire: r.sire, reason: r.incomplete ? `records failed: ${r.incomplete.recordsFailed}` : r.error })),
  // 沿用前日值的种马（抓取失败但保留了行）：值是真值、日期旧，前端与巡检都要能报出来
  stale: staleRows.map((r) => ({ sire: r.sire, from: r.stale.from, reason: r.stale.reason })),
  rows: valid,
  requests: {
    total: fetcher.stats.total, ok: fetcher.stats.ok, err: fetcher.stats.err,
    blocked403: fetcher.stats.blocked,
    byPurpose: fetcher.stats.byPurpose, bytes: fetcher.stats.bytes,
    elapsedSec: Math.round((Date.now() - startedAt) / 1000),
  },
  log: P.log,
};

writeSnapshot(P.snapshot, snapshot); // 原始 JSON + .gz 同时落盘（入库只提交 gz）

// 逐场明细（期间弹层数据源）：与快照分开存，主文件不至于膨胀一倍。
// 只收「中央 10 场 + 有赏金」的场次，弹层加总才能对上该期间的新增赏金。
const raceDetails = buildRaceDetails(items, now.date);
const racesPath = P.snapshot.replace(/\.json$/, ".races.json");
// merge：--resume 时 items 只含本次重算的少数头，直接重写会把其余种马的明细清空（2026-12-21 实测）；
// 同日已有明细里「本次没重算的種马」行原样保留，再与本次产出拼接。
let prevRaceRows = [];
try {
  const prevRaces = JSON.parse(fs.readFileSync(racesPath, "utf8"));
  if (prevRaces.date === now.date && Array.isArray(prevRaces.rows)) prevRaceRows = prevRaces.rows;
} catch {}
const rebuiltIds = new Set(items.map((it) => it.sire.id));
const mergedRaceDetails = [...prevRaceRows.filter((r) => !rebuiltIds.has(r.s)), ...raceDetails];
const racesText = JSON.stringify({
  schema: "jbis.sire.self.races/v1", date: now.date, periods: snapshot.periods, rows: mergedRaceDetails,
});
fs.writeFileSync(racesPath, racesText);
// 入库只提交 gz（.races.json 被 .gitignore 排除）；build-site 在 CI 里从 .gz 还原
fs.writeFileSync(`${racesPath}.gz`, zlib.gzipSync(Buffer.from(racesText, "utf8"), { level: 9 }));

fs.writeFileSync(P.progress, JSON.stringify({
  date: now.date, boardYear, finished: valid.length, expected: ranking.total,
  requests: fetcher.stats.total, elapsedSec: snapshot.requests.elapsedSec,
  updatedAt: new Date().toISOString(),
}, null, 2));
// 只要没凑满官方条目数就保留断点（旧版只看 pending，而有了「沿用前日值」的降级后
// pending 可能为 0 却仍然缺行 —— 那就成了既没补齐、又把断点删了）
if (snapshot.status === "partial") {
  console.log(`\n[!] status=partial：入榜 ${valid.length}/${ranking.total} 頭，已保留断点，请用 --resume 续跑`);
} else if (fs.existsSync(P.partial)) {
  fs.rmSync(P.partial);
}

console.log("\n=== 汇总 ===");
console.log(`种马 ${valid.length}/${ranking.total} 頭（缺 ${ranking.total - valid.length} / 沿用前日 ${staleRows.length}）| 官方合计 ${officialPrize.toFixed(1)} 万 | 自算 ${selfPrize.toFixed(1)} 万 | 差 ${(selfPrize - officialPrize).toFixed(1)} 万 (${snapshot.totals.diffRate}%)`);
if (valid.length !== ranking.total) {
  console.log(`[!] 入榜 ${valid.length} 頭少于官方 ${ranking.total} 頭 —— 快照已标记 status=partial，前端会显示缺失提示`);
  for (const r of pending) console.log(`    缺：${r.sire.name}`);
}
if (staleRows.length) {
  console.log(`[!] ${staleRows.length} 頭沿用前日完整值（抓取失败已降级，不丢行）：${staleRows.map((r) => r.sire.name).join("、")}`);
}

console.log(`逐匹完全一致 ${snapshot.totals.exactSires}/${valid.length}`);
console.log(`牡 ${sexTotals["牡"].share}% / 牝 ${sexTotals["牝"].share}% （セ ${sexTotals["セ"].prizeCentral} 万）`);
console.log(`请求 ${fetcher.stats.total} 次（ok ${fetcher.stats.ok} / err ${fetcher.stats.err} / 403 ${fetcher.stats.blocked}），耗时 ${snapshot.requests.elapsedSec}s`);
console.log(`增量跳过 ${reusedSires}/${targets.length} 頭（官方值未变化，直接复用缓存）`);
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
