// 自算快照完整性自检（只读本地文件，不发网络请求）
//
// 为什么需要：2026-12-11 自算榜丢了 9 头种马（含官方第 1 位 エフフォーリア），
// 但快照 totals 的 officialPrize / selfPrize 只在「留下的 242 行」上求和，
// diff 依然是 0、exactSires 依然是 242/242，摘要与页面全看不出异常。
// 也就是说「逐匹 0 误差」这种自洽校验根本发现不了「整头缺席」——必须拿官方榜做集合比对。
//
// 用法：node src/self/verify.js [YYYY-MM-DD]
// 退出码：0 = 完整；1 = 缺行/口径异常（CI 用它决定是否补跑）
import fs from "node:fs";
import path from "node:path";
import { listSnapshotDates, readSnapshot } from "./lib/snapshot.js";

const Y = (d) => parseInt(d.slice(0, 4), 10);
const jstToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

const SELF_DIR = "data-self";
const OFFICIAL_DIR = path.join("data", "t1-2yo-central");

function latestSelfSnapshot() {
  const years = fs.existsSync(SELF_DIR)
    ? fs.readdirSync(SELF_DIR).filter((n) => /^\d{4}$/.test(n)).sort().reverse()
    : [];
  for (const y of years) {
    const dates = listSnapshotDates(path.join(SELF_DIR, y));
    if (dates.length) return { year: y, date: dates[dates.length - 1], snap: readSnapshot(path.join(SELF_DIR, y), dates[dates.length - 1]) };
  }
  return null;
}

const target = process.argv[2] || null;
let snap, date, year;
if (target) {
  year = String(Y(target));
  snap = readSnapshot(path.join(SELF_DIR, year), target);
  date = target;
} else {
  const l = latestSelfSnapshot();
  if (!l) {
    console.error("[verify] 找不到自算快照");
    process.exit(1);
  }
  ({ snap, date, year } = l);
}

// 官方同日榜：优先同日，其次该年最新的一份（用来判断「自算比官方落后/超前」）
const officialFile = (d) => {
  const f = path.join(OFFICIAL_DIR, year, `${d}.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
};
let official = officialFile(date);
if (!official) {
  const dates = fs.existsSync(path.join(OFFICIAL_DIR, year))
    ? fs.readdirSync(path.join(OFFICIAL_DIR, year)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
    : [];
  if (dates.length) official = officialFile(dates[dates.length - 1].slice(0, 10));
}

const problems = [];
const notes = [];

if (!official) {
  notes.push(`没有 ${date} 的官方榜快照，跳过集合比对（只做内部一致性检查）`);
} else {
  const offIds = new Map(official.rows.map((r) => [r.sire.id, r.sire.name]));
  const selfIds = new Map((snap.rows || []).map((r) => [r.sire.id, r.sire.name]));
  const missing = [...offIds].filter(([id]) => !selfIds.has(id));
  const extra = [...selfIds].filter(([id]) => !offIds.has(id));

  notes.push(`官方 ${official.total} 頭（${official.date}） / 自算 ${selfIds.size} 頭`);
  if (missing.length) {
    problems.push(`缺 ${missing.length} 頭：${missing.map(([id, n]) => `${n}(${id})`).slice(0, 20).join("、")}`);
    const loss = missing.reduce((a, [id]) => a + (official.rows.find((r) => r.sire.id === id)?.prizeOverall || 0), 0);
    problems.push(`缺失赏金合计 ${loss.toFixed(1)} 万（占官方 ${(loss / official.rows.reduce((a, r) => a + (r.prizeOverall || 0), 0) * 100).toFixed(2)}%）`);
  }
  if (extra.length) problems.push(`多出 ${extra.length} 頭（官方榜里没有）：${extra.map(([, n]) => n).slice(0, 10).join("、")}`);

  // 官方合计必须与「官方全榜」一致；只对入榜行求和是自洽式校验，缺行时恒等 → 查不出问题
  const offSum = +official.rows.reduce((a, r) => a + (r.prizeOverall || 0), 0).toFixed(1);
  if (Math.abs((snap.totals?.officialPrize || 0) - offSum) > 1) {
    problems.push(`快照 totals.officialPrize=${snap.totals?.officialPrize} 与官方全榜合计 ${offSum} 不一致（疑似只对入榜行求和）`);
  }
}

if (snap.status !== "complete") problems.push(`snapshot.status=${snap.status}`);
if (snap.pending?.length) problems.push(`pending ${snap.pending.length} 頭`);
if (snap.stale?.length) notes.push(`沿用前日值 ${snap.stale.length} 頭：${snap.stale.map((s) => s.sire.name).join("、")}`);
if (snap.date !== jstToday) notes.push(`最新自算快照是 ${snap.date}，不是今天 ${jstToday}（当天还没跑或已失败）`);

const tag = problems.length ? "⚠" : "✓";
console.log(`${tag} [verify] 自算 ${date}：${snap.rows?.length ?? 0}/${snap.totals?.expectedSires ?? "?"} 頭 | status=${snap.status}`);
for (const n of notes) console.log(`  · ${n}`);
for (const p of problems) console.log(`  ! ${p}`);
if (problems.length) {
  console.log(`::error::自算快照 ${date} 不完整：${problems[0]}`);
  process.exit(1);
}
