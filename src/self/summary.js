// 自算结果摘要：读当天快照，输出总量/精度/场地/性别四块，并落一份 markdown
// 用法：node src/self/summary.js [YYYY-MM-DD]
import fs from "node:fs";
import path from "node:path";
import { readSnapshotFile, snapshotPath } from "./lib/snapshot.js";

const date = process.argv[2] || new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const dir = path.resolve(`data-self/${date.slice(0, 4)}`);
const file = snapshotPath(dir, date); // .json 优先，其次 .json.gz
if (!file) {
  console.error("找不到快照:", `${dir}/${date}.json(.gz)`);
  process.exit(1);
}
const S = readSnapshotFile(file);
const n = (v, d = 1) => (v == null ? "—" : Number(v).toLocaleString("en-US", { maximumFractionDigits: d }));
const pct = (v) => (v == null ? "—" : (v * 100).toFixed(2) + "%");

const rows = S.rows;
const exact = rows.filter((r) => r.diff.exact).length;
const totSelf = rows.reduce((a, r) => a + r.self.prizeCentral, 0);
const totTurf = rows.reduce((a, r) => a + r.self.prizeTurf, 0);
const totDirt = rows.reduce((a, r) => a + r.self.prizeDirt, 0);
const totOff = rows.reduce((a, r) => a + (r.official.prizeOverall || 0), 0);

const L = [];
L.push(`# 自算快照 ${S.date}（${S.name}）`);
L.push("");
// 缺口要写在摘要第一行：缺行（pending）与沿用前日值（stale）是两种不同的问题，
// 旧摘要只报 pending，而 2026-12-11 的 9 头恰好是 pending —— 但只要有降级兜底，
// pending 会变成 0 而 stale 非 0，只报 pending 就又看不出来了。
const gaps = [];
if (S.pending?.length) gaps.push(`缺失 ${S.pending.length} 頭`);
if (S.stale?.length) gaps.push(`沿用前日値 ${S.stale.length} 頭`);
if (S.totals?.missingSires > 0) gaps.push(`入榜少 ${S.totals.missingSires} 頭`);
L.push(`- 状态：**${S.status}**${gaps.length ? `（${gaps.join("・")}）` : ""}`);
L.push(`- 集計年度 ${S.boardYear} / 出生年 ${S.birthYear} / 种马 ${rows.length} 頭 / 产驹 ${n(S.totals.progenyRows, 0)} 匹`);
L.push(`- 请求 ${S.requests.total} 次（403 命中 ${S.requests.blocked403} 次），耗时 ${(S.requests.elapsedSec / 60).toFixed(1)} 分钟`);
L.push("");
L.push("## 1. 精度（自算 vs 官方）");
L.push("");
L.push(`| 指标 | 值 |`);
L.push(`|---|---|`);
L.push(`| 官方赏金合计 | ${n(totOff)} 万 |`);
L.push(`| 自算赏金合计 | ${n(totSelf)} 万 |`);
L.push(`| 差 | ${n(totSelf - totOff)} 万（${((totSelf - totOff) / totOff * 100).toFixed(3)}%） |`);
L.push(`| 逐匹 0 误差 | **${exact}/${rows.length}**（${pct(exact / rows.length)}） |`);
L.push(`| 逐匹成绩合计≠生涯总额 的产驹 | ${S.totals.prizeMismatchHorses} |`);
L.push("");
L.push("## 2. 场地拆分");
L.push("");
L.push("| 场地 | 赏金（万） | 占比 |");
L.push("|---|---|---|");
L.push(`| 芝 | ${n(totTurf)} | ${pct(totTurf / totSelf)} |`);
L.push(`| ダート | ${n(totDirt)} | ${pct(totDirt / totSelf)} |`);
L.push(`| 障害（= 总合 − 芝 − ダ） | ${n(totSelf - totTurf - totDirt)} | ${pct((totSelf - totTurf - totDirt) / totSelf)} |`);
L.push("");
L.push("## 3. 性别拆分");
L.push("");
L.push("| 性别 | 中央赏金（万） | 占比 | 芝 | ダート | 有赏金头数 | 产驹头数 |");
L.push("|---|---|---|---|---|---|---|");
for (const k of ["牡", "牝", "セ"]) {
  const b = S.bySex[k];
  L.push(`| ${k} | ${n(b.prizeCentral)} | ${b.share}% | ${n(b.prizeTurf)} | ${n(b.prizeDirt)} | ${b.earners} | ${b.progenyCount} |`);
}
L.push("");
L.push("## 4. Top 10（按自算中央赏金）");
L.push("");
L.push("| 自算# | 官方# | 种马 | 合计 | 芝 | ダート | 牡 | 牝 |");
L.push("|---|---|---|---|---|---|---|---|");
for (const r of rows.slice(0, 10)) {
  L.push(`| ${r.selfRank} | ${r.official.rank} | ${r.sire.name} | ${n(r.self.prizeCentral)} | ${n(r.self.prizeTurf)} | ${n(r.self.prizeDirt)} | ${n(r.bySex["牡"].prizeCentral)} | ${n(r.bySex["牝"].prizeCentral)} |`);
}
L.push("");
L.push("## 5. 名次变动最大（|自算 − 官方| ≥ 5）");
L.push("");
const shifted = rows
  .map((r) => ({ ...r, shift: r.selfRank - r.official.rank }))
  .filter((r) => Math.abs(r.shift) >= 5)
  .sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift));
if (!shifted.length) L.push("无。");
else {
  L.push("| 种马 | 官方# | 自算# | 变动 | 官方 | 自算 | 差 |");
  L.push("|---|---|---|---|---|---|---|");
  for (const r of shifted.slice(0, 12)) {
    L.push(`| ${r.sire.name} | ${r.official.rank} | ${r.selfRank} | ${r.shift > 0 ? "+" : ""}${r.shift} | ${n(r.official.prizeOverall)} | ${n(r.self.prizeCentral)} | ${n(r.diff.prize)} |`);
  }
}

const md = L.join("\n");
fs.writeFileSync(path.resolve(`data-self/${S.date.slice(0, 4)}/${S.date}.summary.md`), md);
console.log(md);
