// 自算管道配置：中央 サラ系 2歳（JBIS 榜单未提供的「芝/ダート × 牡/牝」维度，靠自己聚合产驹成绩得出）
// 与主采集（src/collect.js）完全独立：不读写 data/，产物落在 data-self/。

// JRA 10 个竞马场（中央）。成绩 CSV 的「開催」列用日文汉字，其余场地一律视为非中央（地方/海外）。
export const JRA_COURSES = new Set([
  "札幌", "函館", "福島", "新潟", "東京", "中山", "中京", "京都", "阪神", "小倉",
]);

// 性别归一：CSV/一覧用 牡 / 牝 / セ（英文页为 Colt・Horse / Filly・Mare / Gelding）
export const SEX_KEYS = ["牡", "牝", "セ"];

export const SELF = {
  id: "self-2yo-central",
  name: "中央 サラ系 2歳（自算）",
  ranking: { ranking: 2, division: 2 }, // 与 t1-2yo-central 同口径
  kind: 1,
  intervalMs: 1500, // 基础间隔；net.js 会按 403 比例自适应放大（上限 8s）
  maxConcurrent: 1, // 实测并发会显著抬高 403 率，保持单流
  retries: 6,
  banMs: 180000, // 连续 10 次 403 才判定真限速，触发全局冷却（期间所有请求排队）
  timeoutMs: 60000,
  items: 100, // 产驹一覧每页条数
  refreshDays: 3, // 缓存兜底：超过 N 天未刷新则强制重抓（即使前走日期没变）
};

export const PATHS = {
  data: "data-self",
  run: "data-self/.run",
  cache: "data-self/cache/horses",
  logs: "data-self/logs",
};

export function pathsFor(date) {
  return {
    snapshot: `data-self/${date.slice(0, 4)}/${date}.json`,
    partial: `data-self/.run/${date}.partial.json`,
    progress: "data-self/.run/progress.json",
    log: `data-self/logs/${date}.jsonl`,
  };
}
