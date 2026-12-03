// 解析层：榜单行（复用主采集解析器）、产驹一覧行、竞走成绩 CSV
import { parseRows } from "../../lib/parse.js";

export { parseRows };

export const prose = (s) =>
  String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

// 产驹行锚点：马名链接 + 生年 + 性别。
// 关键坑：现役马名是粗体 <b>、引退马名是细体（无 <b>），早期版本按 <b> 抓会整行漏掉（曾造成 42 匹对不上）。
const PROGENY_ROW =
  /<a href="\/horse\/(\d{10})\/" class="txt-link"[^>]*>[\s\S]{0,220}?<\/a>\s*<\/div>\s*<div>(\d{4})<\/div>\s*<div>\s*<span class="txt-(male|female|gelding)"[^>]*>([^<]*)<\/span>/g;

const SEX_JP = { male: "牡", female: "牝", gelding: "セ" };

export function parseProgenyRows(html) {
  const starts = [...html.matchAll(PROGENY_ROW)];
  const rows = [];
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k].index;
    const e = starts[k + 1] ? starts[k + 1].index : html.length;
    const blk = html.slice(s, e);

    const nameM = blk.match(/<a href="\/horse\/\d{10}\/" class="txt-link"[^>]*>([\s\S]*?)<\/a>/);
    const prizeM = blk.match(/<div class="jc-right">([\d,]+\.?\d*)万円<\/div>/);
    const raceM = blk.match(/\/race\/result\/(\d{8})\//);
    const rankM = blk.match(/<span class="number-(\d+|null)"[^>]*>([^<]*)<\/span>/);

    rows.push({
      id: starts[k][1],
      name: prose(nameM ? nameM[1] : ""),
      born: parseInt(starts[k][2], 10),
      sex: SEX_JP[starts[k][3]] || null,
      prize: prizeM ? parseFloat(prizeM[1].replace(/,/g, "")) : 0, // 生涯総賞金（万円，含地方/海外）
      lastRace: raceM ? raceM[1] : null, // YYYYMMDD，用于增量脏检测
      lastRank: rankM ? rankM[2] || null : null,
    });
  }
  return rows;
}

// 产驹一覧分页：抓 page= 的最大值（无分页则为 1）。
// 坑：链接是 &amp;page=2 这种转义写法，不能写 [?&]page=，否则永远只算出 1 页。
export function progenyPageCount(html) {
  const ps = [...html.matchAll(/page=(\d+)/g)].map((m) => +m[1]);
  return ps.length ? Math.max(...ps) : 1;
}

// ---- 竞走成绩 CSV ----
// 表头（20 列）：日付,開催,レース名,グレード,着順,芝ダ,距離,馬場,頭数,馬番,人気,騎手,斤量,タイム,タイム差,レコード,馬体重,賞金,1着馬,馬体重差
// 賞金单位已是「万円」（如 "0.0万円" / "1,234.5万円"）
function splitCsvLine(line) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

export function parseRecordCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().startsWith('"'));
  const races = [];
  for (let i = 1; i < lines.length; i++) {
    const c = splitCsvLine(lines[i]);
    if (c.length < 19) continue;
    const pm = (c[17] || "").match(/([\d,]+\.?\d*)/);
    const rankRaw = (c[4] || "").trim();
    const rank = parseInt(rankRaw, 10);
    // 着顺为 "**" 的行：第 19 列（1着馬）会写「除外」「取消」「中止」。
    // 官方榜的出走回数统计中止、不统计除外/取消，所以要保留这个标记供聚合层区分。
    const mark = (c[18] || "").trim();
    const status = Number.isFinite(rank) ? null : ["除外", "取消", "中止"].find((s) => mark.includes(s)) || null;
    races.push({
      date: (c[0] || "").trim().replace(/\./g, "-"),
      course: (c[1] || "").trim(),
      race: (c[2] || "").trim(),
      grade: (c[3] || "").trim(),
      rank: Number.isFinite(rank) ? rank : null,
      status, // null = 正常完走或普通着顺
      surface: (c[5] || "").trim(), // 芝 / ダ / 障
      distance: (c[6] || "").trim(),
      prize: pm ? parseFloat(pm[1].replace(/,/g, "")) : 0,
    });
  }
  return races;
}
