// 聚合层（单一真相源）：产驹成绩 → 九宫格（場 × 性）
//
// 为什么要独立成模块：collect.js（每日采集）与 recalc.js（离线重算）必须共用同一套口径，
// 否则「口径修正后重算」与「日常采集」会产出不一致的格子。
//
// 两个维度正交：
//   場（overall / turf / dirt）—— 障害赛只落 overall，与官方中央榜同口径
//   性（overall / 牡 / 牝 / セ）—— 采集侧按三桶存，展示侧再把 牡+セ 合成「牡・セ」
//
// 时间窗口（win）：{from, to} 为 'YYYY-MM-DD' 闭区间，null 表示不限。
// 日/周/月/年四档榜全部由同一函数换窗口得出——不依赖历史快照序列，
// 因为成绩缓存里每场比赛都带日期，按日期筛就是精确区间值。
import { JRA_COURSES, SEX_KEYS } from "../config.js";

export const SURF_OF = { "芝": "turf", "ダ": "dirt" };
export const CELL_SURFS = ["overall", "turf", "dirt"];
export const CELL_SEXES = ["overall", ...SEX_KEYS];
export const cellKey = (s, x) => `${s}|${x}`;

export function emptySexBucket() {
  return { prizeCentral: 0, prizeTurf: 0, prizeDirt: 0, earners: 0, runs: 0, wins: 0 };
}

// 单元格与官方榜列一一对应：回数/頭数/重賞賞金/代表産駒 都要能独立给出，
// 这样前端切 場/性 时整张表仍复用官方榜的列与渲染（只有数据来自自算）
//
// v3 新增（自算榜专属列，官方榜没有）：
//   r2 / r3      —— 2着 / 3着 回数。1着 复用 wins，着外 = runs - wins - r2 - r3
//   winDistSum   —— 胜场距离累加（米），winDistCnt 为胜场数；平均勝距 = sum / cnt
export function emptyCells() {
  const c = {};
  for (const s of CELL_SURFS) {
    for (const x of CELL_SEXES) {
      c[cellKey(s, x)] = {
        prize: 0, prizeGraded: 0,
        runs: 0, wins: 0, gradedWins: 0,
        runners: 0, winners: 0, gradedWinners: 0, earners: 0,
        r2: 0, r3: 0,
        winDistSum: 0, winDistCnt: 0,
        top: null, // 代表産駒（该格赏金最高的一匹）
      };
    }
  }
  return c;
}

// 「重賞」的判定：JRA 只认 GⅠ〜GⅢ / JpnⅠ〜Ⅲ / J・GⅠ〜Ⅲ。
// L（リステッド）不是重賞，OP 也不是；地方重賞（CSV 记作「重」）在 aggregate 里已被
// JRA_COURSES 过滤掉，不会走到这里。用排除法而非白名单，避免 GⅠ/Jpn1 之类写法变体漏判。
const NON_GRADED_GRADES = new Set(["L", "OP", "リステッド", "Listed"]);
export const isGraded = (g) => !!g && !NON_GRADED_GRADES.has(g);

// 距离字段形如 "1500m" / "芝1800m" / "障2850m"：取第一段数字
const parseDist = (d) => {
  const m = String(d ?? "").match(/(\d{3,4})/);
  return m ? parseInt(m[1], 10) : 0;
};

const inWindow = (date, win) => {
  if (!win) return true;
  if (!date) return false;
  if (win.from && date < win.from) return false;
  if (win.to && date > win.to) return false;
  return true;
};

/**
 * @param {Array} horses 产驹数组，每项 { id, name, sex, prize, races }
 * @param {{from?:string|null, to?:string|null}} [win] 时间窗口（'YYYY-MM-DD'，闭区间）
 */
export function aggregate(horses, win) {
  const bySex = Object.fromEntries(SEX_KEYS.map((s) => [s, emptySexBucket()]));
  const cells = emptyCells();
  const t = {
    prizeCentral: 0, prizeTurf: 0, prizeDirt: 0, prizeAnyVenue: 0,
    runs: 0, wins: 0, gradedWins: 0, earners: 0,
  };
  const prizeMismatch = [];

  for (const h of horses) {
    const races = h.races || [];
    const sex = bySex[h.sex];
    const sexKeys = SEX_KEYS.includes(h.sex) ? ["overall", h.sex] : ["overall"];
    const horseCell = {}; // 本驹各单元格赏金，用于「有賞金頭数」判定
    let anyVenue = 0;
    let central = 0;

    for (const r of races) {
      if (!inWindow(r.date, win)) continue;
      anyVenue += r.prize;
      if (!JRA_COURSES.has(r.course)) continue; // 地方/海外不计入中央榜
      // 官方榜口径：出走回数统计「中止」，不统计「除外」「取消」（这两类是未实际出走）。
      // 与官方对齐后，本模块的 runs 即为可校验量，diff.starts 才不会被虚增行抵掉。
      if (r.status === "除外" || r.status === "取消") continue;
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
        if (isGraded(r.grade)) t.gradedWins++;
      }
      const dist = r.rank === 1 ? parseDist(r.distance) : 0;
      // 九宫格：总分 / 総合，障害只落 overall；每格同时记账本驹的 出走/勝利/重賞，
      // 用于頭数列；v3 再记 2着/3着 与胜场距离，供自算榜专属列使用
      const surf = SURF_OF[r.surface];
      const surfs = surf ? ["overall", surf] : ["overall"];
      for (const sk of surfs) {
        for (const xk of sexKeys) {
          const k = cellKey(sk, xk);
          const c = cells[k];
          c.prize += r.prize;
          c.runs += 1;
          if (isGraded(r.grade)) c.prizeGraded += r.prize;
          if (r.rank === 1) {
            c.wins += 1;
            if (isGraded(r.grade)) c.gradedWins += 1;
            if (dist > 0) {
              c.winDistSum += dist;
              c.winDistCnt += 1;
            }
          } else if (r.rank === 2) c.r2 += 1;
          else if (r.rank === 3) c.r3 += 1;
          // 着外（4着及以后 / 中止）：不单独存，前端用 runs 减出来。
          // 除外/取消 已在循环开头跳过，不进入任何计数（与官方榜回数口径一致）。

          const hc = (horseCell[k] ||= { prize: 0, runs: 0, wins: 0, gradedWins: 0 });
          hc.prize += r.prize;
          hc.runs += 1;
          if (r.rank === 1) {
            hc.wins += 1;
            if (isGraded(r.grade)) hc.gradedWins += 1;
          }
        }
      }
    }
    // 逐驹结算进格子：出走頭数 / 勝利頭数 / 重賞頭数 / 有賞金頭数 / 代表産駒
    for (const k in horseCell) {
      const hc = horseCell[k];
      const c = cells[k];
      if (hc.runs > 0) c.runners += 1;
      if (hc.wins > 0) c.winners += 1;
      if (hc.gradedWins > 0) c.gradedWinners += 1;
      if (hc.prize > 0) c.earners += 1;
      if (hc.prize > 0 && (!c.top || hc.prize > c.top.prize)) {
        c.top = { id: h.id || null, name: h.name, prize: +hc.prize.toFixed(1) };
      }
    }

    t.prizeCentral += central;
    if (sex) sex.prizeCentral += central;
    t.prizeAnyVenue += anyVenue;
    if (central > 0) {
      t.earners++;
      if (sex) sex.earners++;
    }
    // 逐匹交叉校验：成绩 CSV 合计应等于产驹页的生涯総賞金。
    // 只在「全年窗口」下成立（区间窗口只累加了部分场次，差额是正常的），由调用方传 skipCheck 关闭。
    if (!win && races.length && Math.abs(anyVenue - h.prize) > 0.05) {
      prizeMismatch.push({ name: h.name, listing: h.prize, records: +anyVenue.toFixed(1) });
    }
  }

  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? +v.toFixed(1) : v]));
  return {
    totals: round(t),
    bySex: Object.fromEntries(Object.entries(bySex).map(([k, v]) => [k, round(v)])),
    cells: Object.fromEntries(
      Object.entries(cells).map(([k, v]) => [
        k,
        {
          prize: +v.prize.toFixed(1), prizeGraded: +v.prizeGraded.toFixed(1),
          runs: v.runs, wins: v.wins, gradedWins: v.gradedWins,
          runners: v.runners, winners: v.winners, gradedWinners: v.gradedWinners,
          earners: v.earners, top: v.top,
          r2: v.r2, r3: v.r3,
          winDistSum: v.winDistSum, winDistCnt: v.winDistCnt,
        },
      ])
    ),
    prizeMismatch,
  };
}
