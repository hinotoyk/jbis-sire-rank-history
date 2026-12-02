// 快照装配层：把「逐种马聚合结果」组装成最终快照 rows（含期间 Δ 与逐场明细）
//
// 为什么单独一层：collect.js（每日采集）是流式抓取的，recalc.js（离线重算）是批量读缓存的，
// 两者拿到的原始材料一样（sire + official + 产驹成绩），但流程不同。
// 若各自实现一遍「聚合 → 排名 → 组装」，口径迟早会分叉。这里作为唯一出口。
import { aggregate, cellKey, CELL_SURFS, CELL_SEXES } from "./aggregate.js";

const pad = (n) => String(n).padStart(2, "0");
const toUTC = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};
const fromUTC = (t) => {
  const d = new Date(t);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};
export const shiftDay = (iso, n) => fromUTC(toUTC(iso) + n * 86400000);
// 周一：必须走纯 UTC 日期。写成 `${iso}T00:00:00+09:00` 会落到 UTC 前一天，
// getUTCDay() 整体前移一格，本周一会被算成上一周。
export const mondayOf = (iso) => {
  const t = toUTC(iso);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // 周一 = 0
  return fromUTC(t - dow * 86400000);
};

export const PERIOD_KEYS = ["day", "week", "month", "year"];

// 期间窗口：{from, to} 为「区间内新增」的闭区间；prevTo 为起点前一日，用于重放起点榜单。
// 语义与官方榜一致 —— 都是「相对上一同粒度周期的增量」，不是把榜单本身换成区间榜。
export function computeWindows(date, boardYear) {
  const W = {
    day: { from: date, to: date },
    week: { from: mondayOf(date), to: date },
    month: { from: `${date.slice(0, 7)}-01`, to: date },
    year: { from: `${boardYear}-01-01`, to: date },
  };
  for (const w of Object.values(W)) w.prevTo = shiftDay(w.from, -1);
  return W;
}

/**
 * @param {Array<{sire:object, official:object, progeny:Array, coverage?:object, ms?:number, extra?:object}>} items
 * @param {{date:string, boardYear:number}} meta
 */
export function assemble(items, { date, boardYear }) {
  const WINDOWS = computeWindows(date, boardYear);

  // ---- 第一遍：逐项聚合（年档 + 各期间区间 + 各期间起点累计） ----
  const stats = items.map((it) => {
    const progeny = it.progeny || [];
    if (!progeny.length) return { ...it, missing: true };
    const year = aggregate(progeny, null);
    const win = {}, prev = {};
    for (const p of PERIOD_KEYS) {
      win[p] = aggregate(progeny, { from: WINDOWS[p].from, to: WINDOWS[p].to }).cells;
      prev[p] = aggregate(progeny, { to: WINDOWS[p].prevTo }).cells;
    }
    return { ...it, year, win, prev };
  });

  // ---- 第二遍：按格排名（当前榜 + 各期间起点榜）----
  // 每格独立：赏金降序，0 赏金不上榜 —— 与官方榜「同列同义」，切维度即换一列名次
  const rankIn = (pick) => {
    const out = new Map();
    for (const s of stats) out.set(s.sire.id, {});
    for (const sf of CELL_SURFS) {
      for (const sx of CELL_SEXES) {
        const k = cellKey(sf, sx);
        stats
          .map((s) => ({ id: s.sire.id, p: pick(s, k) || 0 }))
          .filter((o) => o.p > 0)
          .sort((a, b) => b.p - a.p)
          .forEach((o, n) => (out.get(o.id)[k] = n + 1));
      }
    }
    return out;
  };
  const curRanks = rankIn((s, k) => s.year?.cells?.[k]?.prize);
  const prevRanks = Object.fromEntries(
    PERIOD_KEYS.map((p) => [p, rankIn((s, k) => s.prev?.[p]?.[k]?.prize)])
  );

  // ---- 第三遍：组装 ----
  const rows = stats.map((s) => {
    const { sire, official, year } = s;
    if (!year) {
      // 无产驹缓存：原样保留旧行（别把有数据的行抹成空）
      return s.fallback || { sire, official, self: null, diff: null };
    }
    const id = sire.id;
    const diff = +(year.totals.prizeCentral - (official?.prizeOverall || 0)).toFixed(1);

    // periods[期间][格] = {prize 区间新增, prevRank 起点名次, rank 当前名次, delta, prizeDelta}
    const periods = {};
    for (const p of PERIOD_KEYS) {
      const obj = {};
      for (const sf of CELL_SURFS) {
        for (const sx of CELL_SEXES) {
          const k = cellKey(sf, sx);
          const add = s.win[p]?.[k]?.prize || 0;
          const pr = prevRanks[p].get(id)?.[k] ?? null;
          const cr = curRanks.get(id)?.[k] ?? null;
          obj[k] = {
            prize: +add.toFixed(1),
            prevRank: pr,
            rank: cr,
            delta: pr != null && cr != null ? cr - pr : null,
            prizeDelta: +add.toFixed(1),
          };
        }
      }
      periods[p] = obj;
    }

    return {
      sire,
      official,
      self: year.totals,
      bySex: year.bySex,
      diff: { prize: diff, exact: Math.abs(diff) < 1 },
      cells: year.cells,
      periods,
      progeny: s.progenyMeta || null,
      coverage: s.coverage || null,
      prizeMismatch: year.prizeMismatch.slice(0, 5),
      ms: s.ms,
      ...(s.extra || {}),
    };
  });

  return { rows, windows: WINDOWS };
}

// 逐场明细（期间弹层数据源）：只收「中央 10 场 + 有赏金」的场次，
// 因为弹层要能加总回该期间的新增赏金 —— 地方/海外赏金不在中央榜口径内。
const JRA = new Set(["札幌", "函館", "福島", "新潟", "東京", "中山", "中京", "京都", "阪神", "小倉"]);
const SURF_CODE = { "芝": "t", "ダ": "d" };

export function buildRaceDetails(items, date) {
  const out = [];
  for (const it of items) {
    for (const h of it.progeny || []) {
      for (const rc of h.races || []) {
        if (!rc.date || rc.date > date) continue;
        if (!JRA.has(rc.course) || !(rc.prize > 0)) continue;
        out.push({
          s: it.sire.id, d: rc.date, c: rc.course, r: rc.race, g: rc.grade || "",
          h: h.name, i: h.id, x: h.sex,
          k: rc.rank,
          u: SURF_CODE[rc.surface] || "j",
          m: parseInt(String(rc.distance).match(/(\d{3,4})/)?.[1] || 0, 10),
          p: +rc.prize.toFixed(1),
        });
      }
    }
  }
  return out;
}
