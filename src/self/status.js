// 自算采集「进度巡检」：只读本地文件，不发任何网络请求
//
// 用途：采集跑着的时候，每 20 分钟看一眼还顺不顺、还剩多久。
// 三个判断依据：
//   1) 断点 data-self/.run/{date}.partial.json —— 已完成种马数与逐马耗时（ms）
//   2) 请求流水 data-self/logs/{date}.jsonl —— 进程是否还活着、403 比例
//   3) 成绩缓存 data-self/cache/horses/*.json —— 实际落盘马匹数与近端速率
//
// 用法：node src/self/status.js [--window 20]
// 输出：一段可直接贴给人看的简报 + 一行 JSON（便于脚本/自动化取数）

import fs from "node:fs";
import path from "node:path";
import { PATHS } from "./config.js";
import { listSnapshotDates, readSnapshot } from "./lib/snapshot.js";

const argv = process.argv.slice(2);
const argOf = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? Number(argv[i + 1]) : d;
};
const windowMin = argOf("--window", 20);

const jst = () => {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const g = (t) => p.find((x) => x.type === t).value;
  return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}:${g("second")}` };
};
const { date: today, time: hhmmss } = jst();

const readJson = (f) => {
  try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; }
};
const pad = (s, n) => String(s).padStart(n);
const fmtDur = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
};

// ---------- 1) 断点：已完成种马 ----------
const partial = readJson(`${PATHS.run}/${today}.partial.json`);
const rows = partial?.rows || [];
const done = rows.filter((r) => r.self && !r.incomplete);
const exact = done.filter((r) => r.diff?.exact);
const off = done.filter((r) => !r.diff?.exact);
const incomplete = rows.filter((r) => r.incomplete);
const failed = rows.filter((r) => r.error);
const progressFile = readJson(`${PATHS.run}/progress.json`);

// 目标头数：种马榜条目数（2026 年度实测 245 頭；上线后由快照 totals.sires 校准）
// 目标头数优先取 progress.json（每次跑完由 collect.js 写入，含未完成头数在内），
// 没写过才退回最近一份快照的 sires —— 快照只含「已完成」，跑一半时用它会低估目标。
const EXPECTED_SIRES = (() => {
  if (Number.isFinite(progressFile?.expected) && progressFile.expected > 0) return progressFile.expected;
  try {
    const dir = path.join(PATHS.data, String(partial?.boardYear ?? new Date().getFullYear()));
    // 快照可能是 .json 或 .json.gz（入库只提交 gz），统一走 snapshot 读取
    for (const d of listSnapshotDates(dir).reverse()) {
      const s = readSnapshot(dir, d);
      if (s?.rows?.length) return s.totals?.sires || s.rows.length;
    }
  } catch { /* 无快照 */ }
  return 247;
})();

// 逐马耗时：取最近 15 匹的均值（缓存命中与否差异大，只用来给量级）
const recentMs = done.slice(-15).map((r) => r.ms).filter((x) => x > 0);
const avgMs = recentMs.length ? recentMs.reduce((a, b) => a + b, 0) / recentMs.length : 0;
const remainingSires = Math.max(0, EXPECTED_SIRES - done.length);

// ---------- 2) 日志：活性 + 403 ----------
const logFile = `${PATHS.logs}/${today}.jsonl`;
let lines = [];
try {
  const raw = fs.readFileSync(logFile, "utf8").trim().split("\n");
  lines = raw.slice(-6000).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
} catch { /* 没有日志 */ }
const nowMs = Date.now();
const last = lines[lines.length - 1];
const idleSec = last ? Math.round((nowMs - Date.parse(last.ts)) / 1000) : null;
const winLines = lines.filter((l) => nowMs - Date.parse(l.ts) <= windowMin * 60000);
const recLines = winLines.filter((l) => (l.purpose || "").startsWith("record:"));
const c403 = winLines.filter((l) => l.status === 403).length;
const c200 = winLines.filter((l) => l.status === 200).length;
// 按「马」去重：403 重试会产生多条同 purpose
const uniqHorses = new Set(recLines.map((l) => l.purpose)).size;

// ---------- 3) 缓存：落盘马匹 ----------
const cacheDir = PATHS.cache;
let cacheAll = 0, cacheToday = 0, cacheWin = 0;
try {
  const dayStart = new Date(`${today}T00:00:00+09:00`).getTime();
  for (const f of fs.readdirSync(cacheDir)) {
    if (!f.endsWith(".json")) continue;
    cacheAll++;
    const st = fs.statSync(path.join(cacheDir, f));
    const t = st.mtimeMs;
    if (t >= dayStart) cacheToday++;
    if (nowMs - t <= windowMin * 60000) cacheWin++;
  }
} catch { /* 无缓存 */ }

const speedPerMin = cacheWin / windowMin;
const speedPerHour = speedPerMin * 60;

// ---------- 简报 ----------
const alive = idleSec !== null && idleSec < 180;
const c403Rate = c200 + c403 ? (c403 / (c200 + c403) * 100).toFixed(0) : "0";
const etaSires = avgMs ? remainingSires * avgMs : 0;

const L = [];
L.push(`【自算采集巡检】${today} ${hhmmss} JST`);
L.push(
  alive
    ? `进程：运行中（最后请求 ${idleSec}s 前）`
    : idleSec === null
      ? "进程：未见日志（可能未启动）"
      : `进程：疑似停滞（最后请求 ${Math.round(idleSec / 60)} 分钟前）`
);
L.push(`种马：${done.length}/${EXPECTED_SIRES} 頭${incomplete.length ? `，待续跑 ${incomplete.length}` : ""}${failed.length ? `，失败 ${failed.length}` : ""}`);
if (done.length) L.push(`校验：逐匹完全一致 ${exact.length}/${done.length}${off.length ? `（有差 ${off.length}：${off.slice(0, 3).map((r) => r.sire.name).join("、")}）` : "，全部 0 误差"}`);
L.push(`缓存：今日 +${cacheToday} 匹（全库 ${cacheAll} 匹），近 ${windowMin} 分钟 +${cacheWin} 匹`);
L.push(`速率：${speedPerMin.toFixed(1)} 匹/分 ≈ ${Math.round(speedPerHour)} 匹/时；单种马均耗时 ${(avgMs / 1000).toFixed(0)}s（近 15 頭）`);
L.push(`请求：近 ${windowMin} 分钟 ${winLines.length} 次（200 ${c200} / 403 ${c403}，403 率 ${c403Rate}%），覆盖 ${uniqHorses} 匹`);
// 单种马待抓匹数 = 新抓 + 命中缓存（都是这一頭的工作量，与缓存冷热无关）
// 榜单靠前的种马产驹数远高于尾部，用均值会把总量夸大一倍以上，故取中位数
const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const workPerSire = median(
  done.slice(-15).map((r) => (r.coverage?.recordsFetched || 0) + (r.coverage?.recordsCached || 0)).filter((x) => x > 0)
);

// 进度只用「已完成种马 / 目标头数」——唯一精确、不随榜单段落漂移的口径。
// 马匹总量不做全榜外推：各頭产驹数从 163 匹一路衰减到 1 匹，任何平均值外推都是假精确。
// 剩余量只按「尾部同段位的单头产能」估，误差可接受。
const horsesLeft = Math.round(remainingSires * workPerSire);
const etaHorse = speedPerMin ? (horsesLeft / speedPerMin) * 60000 : 0; // 分钟 → 毫秒，与 etaSires 同单位
const pctSires = (done.length / EXPECTED_SIRES * 100).toFixed(1);

L.push(`进度：${pctSires}%（${done.length}/${EXPECTED_SIRES} 頭）`);
if (remainingSires) {
  const lo = Math.min(etaHorse || etaSires, etaSires);
  const hi = Math.max(etaHorse || etaSires, etaSires);
  L.push(`剩余：${remainingSires} 頭 / 约 ${horsesLeft} 匹，预计还需 ${fmtDur(lo)} ~ ${fmtDur(hi)}`);
} else {
  L.push("状态：**已跑完**，可以重建预览等确认");
}
console.log(L.join("\n"));

const brief = {
  date: today, time: hhmmss, alive, idleSec,
  siresDone: done.length, siresExpected: EXPECTED_SIRES, remainingSires,
  exact: exact.length, off: off.length, incomplete: incomplete.length, failed: failed.length,
  cacheAll, cacheToday, cacheWindow: cacheWin, windowMin,
  horsesPerMin: +speedPerMin.toFixed(2), avgSireSec: Math.round(avgMs / 1000),
  workPerSire, horsesLeft, pctSires: +pctSires,
  requests: winLines.length, ok200: c200, blocked403: c403,
  etaMin: Math.round(etaSires / 60000), etaMinHorse: Math.round(etaHorse / 60000),
};
console.log("\n" + JSON.stringify(brief));
