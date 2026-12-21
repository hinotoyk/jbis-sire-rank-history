// 离线重算：从本地缓存重建快照，不发任何网络请求
//
// 为什么需要它：口径变更（新增战绩列、胜场距离、期间 Δ）只影响「聚合」这一步，
// 成绩与产驹清单都已有缓存。重跑 collect.js 会重新抓约 300 次产驹页（约 36 分钟），
// 纯属浪费——这个脚本只读 data-self/cache/*.json，几秒出结果。
//
// 用法：
//   node src/self/recalc.js                  # 重算最新一份快照的日期
//   node src/self/recalc.js --date 2026-12-02
//
// 输出：
//   data-self/{year}/{date}.json        快照（v3：cells 含战绩/胜距，rows 含 periods）
//   data-self/{year}/{date}.races.json  逐场明细（期间弹层用，单独成文件避免主文件膨胀）
//
// 聚合与装配逻辑在 lib/{aggregate,rebuild}.js —— 与 collect.js 共用，保证两条路径口径不分叉。
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { PATHS } from "./config.js";
import { assemble, buildRaceDetails, PERIOD_KEYS } from "./lib/rebuild.js";
import { listSnapshotDates, writeSnapshot } from "./lib/snapshot.js";

const argv = process.argv.slice(2);
const argOf = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : null;
};

const readJson = (f) => {
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; }
};

// ---------- 定位要重算的快照 ----------
function latestSnapshot() {
  const root = PATHS.data;
  const years = fs.existsSync(root)
    ? fs.readdirSync(root).filter((n) => /^\d{4}$/.test(n)).sort()
    : [];
  for (const y of years.reverse()) {
    const dir = path.join(root, y);
    const dates = listSnapshotDates(dir);
    if (dates.length) return { year: y, date: dates[dates.length - 1] };
  }
  return null;
}

const picked = argOf("--date");
const target = picked ? { year: picked.slice(0, 4), date: picked } : latestSnapshot();
if (!target) {
  console.error("[recalc] 找不到任何快照，先跑一次 collect");
  process.exit(1);
}

const snapPath = path.join(PATHS.data, target.year, `${target.date}.json`);
const snap = readJson(snapPath);
if (!snap) {
  console.error(`[recalc] 快照不存在：${snapPath}`);
  process.exit(1);
}

const boardYear = snap.boardYear ?? parseInt(target.year, 10);
const birthYear = snap.birthYear ?? boardYear - 2;
const date = target.date;

// 快照被截断的护栏：collect.js --limit N 冒烟会用 N 行覆盖正式快照，
// 而重算又是「以快照行清单为准」——一旦截断，重算也回不来（只能重抓）。
// 这里直接拦住，避免拿 3 行的快照重算出看似正常的 3 行榜。
const expectSires = snap.rows?.length || 0;
const progFile = readJson(path.join(PATHS.run, "progress.json"));
if (progFile?.expected && expectSires < progFile.expected * 0.8) {
  console.error(
    `[recalc] 快照只有 ${expectSires} 頭，远少于应有 ${progFile.expected} 頭 —— ` +
    `多半是 --limit 冒烟留下的截断快照。\n` +
    `        请先 git checkout 该快照，或用完整快照恢复后再重算。`
  );
  process.exit(2);
}

// ---------- 从缓存装载产驹成绩 ----------
const cacheDir = PATHS.cache;
const progenyPath = (sireId) => path.join(cacheDir, `progeny-${sireId}-${birthYear}.json`);
const horsePath = (id) => path.join(cacheDir, `${id}.json`);

let readHorses = 0, missingProgeny = 0, missingCache = 0;
function loadProgeny(sireId) {
  const c = readJson(progenyPath(sireId));
  if (!c || !Array.isArray(c.rows)) { missingProgeny++; return []; }
  return c.rows.map((h) => {
    const hc = readJson(horsePath(h.id));
    if (!hc) { missingCache++; return { ...h, races: [] }; }
    readHorses++;
    return { ...h, races: hc.races || [] };
  });
}

const startedAt = Date.now();
const items = [];
for (const r of snap.rows || []) {
  if (!r.self) continue; // 上次未完成的种马跳过（重算不负责补抓）
  items.push({
    sire: r.sire,
    official: r.official,
    progeny: loadProgeny(r.sire.id),
    progenyMeta: r.progeny || null, // 产驹头数/性別构成：重算不重新统计，沿用快照原值
    coverage: r.coverage || null,
    ms: r.ms,
    fallback: r, // 无缓存时原样回填，避免把有数据的行抹掉
  });
}

// ---------- 装配（聚合 + 排名 + 期间 Δ） ----------
const { rows, windows } = assemble(items, { date, boardYear });

// ---------- 汇总（年档口径，与 v2 一致） ----------
const valid = rows.filter((r) => r.self);
valid.sort((a, b) => b.self.prizeCentral - a.self.prizeCentral);
valid.forEach((r, k) => (r.selfRank = k + 1));

const sum = (arr, f) => +arr.reduce((a, x) => a + (f(x) || 0), 0).toFixed(1);
const officialPrize = sum(valid, (r) => r.official?.prizeOverall || 0);
const selfPrize = sum(valid, (r) => r.self.prizeCentral);
const SEX_KEYS = ["牡", "牝", "セ"];

const sexTotals = Object.fromEntries(SEX_KEYS.map((s) => {
  const p = sum(valid, (r) => r.bySex[s].prizeCentral);
  return [s, {
    prizeCentral: p,
    prizeTurf: sum(valid, (r) => r.bySex[s].prizeTurf),
    prizeDirt: sum(valid, (r) => r.bySex[s].prizeDirt),
    earners: valid.reduce((a, r) => a + r.bySex[s].earners, 0),
    progenyCount: valid.reduce((a, r) => a + (r.progeny?.bySexCount?.[s] || 0), 0),
    share: +(p / (selfPrize || 1) * 100).toFixed(2),
  }];
}));

// 清掉 v3 试验期留下的旧字段（四套区间榜单的废弃设计）
const { cellsByPeriod: _drop, ...snapBase } = snap;

const out = {
  ...snapBase,
  schema: "jbis.sire.self/v3",
  date,
  recalculatedAt: new Date().toISOString(),
  periods: {
    keys: PERIOD_KEYS,
    windows: Object.fromEntries(PERIOD_KEYS.map((p) => [p, { ...windows[p] }])),
  },
  totals: {
    ...snapBase.totals,
    sires: valid.length,
    officialPrize,
    selfPrizeCentral: selfPrize,
    diff: +(selfPrize - officialPrize).toFixed(1),
    diffRate: +((selfPrize - officialPrize) / (officialPrize || 1) * 100).toFixed(3),
    exactSires: valid.filter((r) => r.diff.exact).length,
  },
  bySex: sexTotals,
  rows: valid,
};
writeSnapshot(snapPath, out); // 原始 JSON + .gz（入库只提交 gz）

// ---------- 逐场明细 ----------
const details = buildRaceDetails(items, date);
const racesPath = path.join(PATHS.data, target.year, `${date}.races.json`);
const racesText = JSON.stringify({
  schema: "jbis.sire.self.races/v1", date, periods: out.periods, rows: details,
});
fs.writeFileSync(racesPath, racesText);
fs.writeFileSync(`${racesPath}.gz`, zlib.gzipSync(Buffer.from(racesText, "utf8"), { level: 9 }));

const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`[recalc] ${date} 種牡馬 ${valid.length} 頭，耗时 ${secs}s（读成绩缓存 ${readHorses} 匹）`);
console.log(`[recalc] 官方 ${officialPrize.toFixed(1)} 万 | 自算 ${selfPrize.toFixed(1)} 万 | 差 ${out.totals.diff} 万 (${out.totals.diffRate}%)`);
console.log(`[recalc] 逐匹完全一致 ${out.totals.exactSires}/${valid.length}`);
console.log(`[recalc] 明细 ${details.length} 场 -> ${racesPath}`);
if (missingProgeny) console.log(`[recalc] 缺少产驹缓存 ${missingProgeny} 頭（原样保留）`);
if (missingCache) console.log(`[recalc] 缺少单马成绩缓存 ${missingCache} 匹（按无成绩处理）`);
console.log(`[recalc] 快照 -> ${snapPath}`);
