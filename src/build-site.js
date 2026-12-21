// 站点构建：复制 site/ 与 data/ 到 _site/，按"板（board）"生成派生数据
// 板 = 类型 × 集計年度（board:"yearly"，如 t2-annual-central@2026）或 世代连续板（board:"cohort"，如 t4-gen-central-2023）
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execSync } from "node:child_process";
import { TYPES, PERIODS } from "./config.js";

const DATA_DIR = path.resolve("data");
const SITE_DIR = path.resolve("site");
// 输出目录可用 OUT_DIR 覆盖（默认 _site）：便于在不清理正式产物的情况下另建一份预览
const OUT_DIR = path.resolve(process.env.OUT_DIR || "_site");

// 快照文件可能是 .json 或 .json.gz：官方 data/ 提交原始 JSON，
// 自算 data-self/ 入库只提交 gz（1.7MB/天 → 86KB/天，见 src/self/lib/snapshot.js）
function listDates(dir) {
  if (!fs.existsSync(dir)) return [];
  const set = new Set();
  for (const f of fs.readdirSync(dir)) {
    const m = /^(\d{4}-\d{2}-\d{2})\.json(\.gz)?$/.exec(f);
    if (m) set.add(m[1]);
  }
  return [...set].sort();
}

// 优先原始 JSON，其次 gz；都没有返回 null
function snapshotFile(dir, date) {
  const raw = path.join(dir, `${date}.json`);
  if (fs.existsSync(raw)) return raw;
  const gz = `${raw}.gz`;
  return fs.existsSync(gz) ? gz : null;
}

function loadSnapshot(file) {
  if (!file) return null;
  const buf = fs.readFileSync(file);
  const text = file.endsWith(".gz") ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return JSON.parse(text);
}

// 从若干"日期文件直存"目录加载快照（yearly 板 = 单个 y1 目录；cohort 板 = 跨年多目录合并）
function loadSnapshotsFrom(dirs) {
  const snaps = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const d of listDates(dir)) {
      const f = snapshotFile(dir, d);
      if (f) snaps.push(loadSnapshot(f));
    }
  }
  return snaps.sort((a, b) => a.date.localeCompare(b.date));
}

// 期间分桶键（docs/DESIGN.md §7.1）：周=ISO 周（键取该周周四所在年份+周号），月=YYYY-MM，年=YYYY
function bucketKey(dateStr, period) {
  if (period === "daily") return dateStr;
  if (period === "weekly") {
    const dt = new Date(dateStr + "T00:00:00Z");
    const day = (dt.getUTCDay() + 6) % 7; // 周一=0
    const thu = new Date(dt);
    thu.setUTCDate(dt.getUTCDate() - day + 3);
    const week =
      1 + Math.round((thu - new Date(Date.UTC(thu.getUTCFullYear(), 0, 1))) / 604800000);
    return `${thu.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
  }
  if (period === "monthly") return dateStr.slice(0, 7);
  return dateStr.slice(0, 4);
}

// 期间基准：上一桶内最新的快照（周对周、月对月、年末对年末；上一桶无快照则无对比）
function refDateOf(allDates, period, curDate) {
  const keys = [...new Set(allDates.map((d) => bucketKey(d, period)))].sort();
  const idx = keys.indexOf(bucketKey(curDate, period));
  if (idx <= 0) return null;
  const prevKey = keys[idx - 1];
  for (let i = allDates.length - 1; i >= 0; i--) {
    if (bucketKey(allDates[i], period) === prevKey) return allDates[i];
  }
  return null;
}

// ---- 复制静态资源 ----
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.cpSync(SITE_DIR, OUT_DIR, { recursive: true });
fs.cpSync(DATA_DIR, path.join(OUT_DIR, "data"), { recursive: true });

// 部署版本指纹（2026-11-23 定稿，配 site/yj-version.js 探测模块）：任何更新都走 push main →
// 部署，v 必变；浏览器侧比对 version.json 感知新版 → 清缓存 + 刷新。git 不可用 → 时间戳兜底。
fs.writeFileSync(path.join(OUT_DIR, "version.json"), JSON.stringify({
  v: (() => {
    try { return execSync("git rev-parse --short HEAD").toString().trim(); }
    catch { return "dev-" + Date.now(); }
  })(),
  ts: Date.now(),
}));

const derivedRoot = path.join(OUT_DIR, "derived");
fs.mkdirSync(path.join(derivedRoot, "sire-history"), { recursive: true });

// ---- 枚举板：所有类型统一按"类型 × 集計年度"分板（快照目录即年度） ----
const boards = [];
for (const t of TYPES) {
  const typeDir = path.join(DATA_DIR, t.id);
  if (!fs.existsSync(typeDir)) continue;
  const years = fs.readdirSync(typeDir).filter((n) => /^\d{4}$/.test(n)).sort();
  for (const y of years) boards.push({ t, y1: y, boardId: `${t.id}@${y}`, dirs: [path.join(typeDir, y)] });
}

for (const b of boards) {
  const snapshots = loadSnapshotsFrom(b.dirs);
  if (!snapshots.length) continue;

  const latest = snapshots[snapshots.length - 1];
  const allDates = snapshots.map((s) => s.date);

  // 各期间 delta（§7.1）：基准 = 上一同粒度周期桶内最新快照（板内对比，跨年不连接）
  const change = {};
  for (const pname of Object.keys(PERIODS)) {
    const ref = refDateOf(allDates, pname, latest.date);
    const prev = ref ? snapshots.find((s) => s.date === ref) : null;
    const prevRank = new Map((prev?.rows || []).map((r) => [r.sire.id, r.rank]));
    const prevRow = new Map((prev?.rows || []).map((r) => [r.sire.id, r]));
    change[pname] = {
      refDate: ref,
      bySire: Object.fromEntries(
        latest.rows.map((r) => {
          const pr = prevRank.get(r.sire.id);
          const prw = prevRow.get(r.sire.id);
          return [
            r.sire.id,
            {
              prevRank: pr ?? null,
              rank: r.rank,
              delta: pr == null ? null : r.rank - pr,
              prevPrize: prw?.prizeOverall ?? null,
              prizeDelta: prw == null ? null : r.prizeOverall - prw.prizeOverall,
            },
          ];
        })
      ),
    };
  }

  // latest.json
  const latestOut = {
    schema: "jbis.sire.rank.latest/v1",
    type: b.t.id,
    base: b.t.base, // 榜单族 id（场地筛选按此聚合）
    surface: b.t.surface, // overall | turf | dirt
    surfaceLabel: b.t.surfaceLabel,
    board: b.boardId,
    boardMode: b.t.board,
    year: b.y1 ? parseInt(b.y1, 10) : null,
    name: b.t.name,
    jp: b.t.jp,
    date: latest.date,
    total: latest.total,
    dates: allDates, // 全部快照日期（曲线 x 轴分桶用）
    generatedAt: new Date().toISOString(),
    rows: latest.rows.map((r) => ({
      rank: r.rank,
      sire: r.sire,
      starts: r.starts, runners: r.runners,
      wins: r.wins, winners: r.winners,
      gradedWins: r.gradedWins, gradedWinners: r.gradedWinners,
      aeiOverall: r.aeiOverall, aeiGraded: r.aeiGraded,
      prizeOverall: r.prizeOverall, prizeGraded: r.prizeGraded,
      repProgeny: r.repProgeny,
      change: Object.fromEntries(
        Object.entries(change).map(([p, c]) => [p, c.bySire[r.sire.id]])
      ),
    })),
  };
  const tdir = path.join(derivedRoot, b.boardId);
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, "latest.json"), JSON.stringify(latestOut));

  // sire-history（全量种马：曲线支持点击任意行加入）
  const hdir = path.join(derivedRoot, "sire-history", b.boardId);
  fs.mkdirSync(hdir, { recursive: true });
  for (const r of latest.rows) {
    const history = snapshots.map((s) => {
      const row = s.rows.find((x) => x.sire.id === r.sire.id);
      return {
        date: s.date,
        rank: row ? row.rank : null,
        prizeOverall: row ? row.prizeOverall : null,
      };
    });
    fs.writeFileSync(
      path.join(hdir, `${r.sire.id}.json`),
      JSON.stringify({ sire: r.sire, history })
    );
  }
  console.log(`[build] ${b.boardId}: date=${latest.date} rows=${latest.rows.length}`);
}

// ---- 自算板（data-self/）：中央 2歳 的 場 × 性 拆分 ----
// JBIS 2歳榜不提供 場/性 两个维度，全部由产驹级成绩聚合（docs/DESIGN.md §14）。
// 产出与官方板「同构」：每一格都自带 賞金/回数/頭数/重賞/代表産駒，
// 前端切 場/性 只是换一列数据，表格列与样式 100% 复用官方榜（不另做布局）。
// 自算目录可用 SELF_DIR 覆盖（默认 data-self），便于用离线重算的样例快照做预览。
const SELF_DIR = path.resolve(process.env.SELF_DIR || "data-self");
const SELF_SURFS = ["overall", "turf", "dirt"];
const SELF_SEXES = ["overall", "colt", "filly"];
const selfKey = (s, x) => `${s}|${x}`;

function zeroCell() {
  return {
    prize: 0, prizeGraded: 0,
    runs: 0, wins: 0, gradedWins: 0,
    runners: 0, winners: 0, gradedWinners: 0, earners: 0,
    // 自算榜专属：战绩 2着/3着 与胜场距离（1着 复用 wins，着外 = runs - wins - r2 - r3）
    r2: 0, r3: 0, winDistSum: 0, winDistCnt: 0,
    top: null,
  };
}

// 采集侧按「場|性」分牡/牝/セ 三桶存，展示口径把 牡 + セ 合并为 colt
function mergeCells(list) {
  const o = zeroCell();
  for (const c of list) {
    if (!c) continue;
    for (const k of [
      "prize", "prizeGraded", "runs", "wins", "gradedWins",
      "runners", "winners", "gradedWinners", "earners",
      "r2", "r3", "winDistSum", "winDistCnt",
    ]) {
      o[k] += c[k] || 0;
    }
    if (c.top && (!o.top || c.top.prize > o.top.prize)) o.top = c.top;
  }
  // 三桶相加会带浮点尾巴（如 30194.399999999998），统一收敛到 1 位小数
  for (const k in o) {
    if (typeof o[k] === "number") o[k] = +o[k].toFixed(1);
  }
  return o;
}

function displayCells(cells) {
  const g = (s, sex) => cells?.[`${s}|${sex}`] || null;
  const out = {};
  for (const s of SELF_SURFS) {
    out[selfKey(s, "overall")] = mergeCells([g(s, "牡"), g(s, "牝"), g(s, "セ")]);
    out[selfKey(s, "colt")] = mergeCells([g(s, "牡"), g(s, "セ")]);
    out[selfKey(s, "filly")] = mergeCells([g(s, "牝")]);
  }
  return out;
}

// 每格独立排名（赏金降序，0 赏金不上榜）—— 与官方榜「同列同义」，切维度即换一列名次
function rankCells(rows) {
  const out = rows.map(() => ({}));
  for (const s of SELF_SURFS) {
    for (const x of SELF_SEXES) {
      const k = selfKey(s, x);
      rows
        .map((r, i) => ({ i, p: r.cells[k]?.prize || 0 }))
        .filter((o) => o.p > 0)
        .sort((a, b) => b.p - a.p)
        .forEach((o, n) => (out[o.i][k] = n + 1));
    }
  }
  return out;
}

// 期间名映射：快照里用 day/week/month/year，前端沿用官方榜的 daily/weekly/monthly/yearly
const SELF_PERIODS = { day: "daily", week: "weekly", month: "monthly", year: "yearly" };

function shapeSnapshot(snap) {
  return (snap.rows || [])
    .filter((r) => r.self && r.cells)
    .map((r) => ({
      sire: r.sire,
      cells: displayCells(r.cells),
      rawCells: r.cells, // 原始三桶（牡/牝/セ）：算合并列的期间 Δ 用，写盘前会删掉
      periods: r.periods || null, // 期间 Δ：每格 × 四档
      official: r.official || {},
      progeny: r.progeny,
      diff: r.diff,
    }));
}

// 快照里的 cell key 恒为「場|牡」「場|牝」「場|セ」（12 格）；展示层的「牡・セ」是合并视图。
// 合并规则在这一个地方定义：合計 = 牡+牝+セ，牡・セ = 牡+セ，牝 = 牝。
const SEX_MERGE = { overall: ["牡", "牝", "セ"], colt: ["牡", "セ"], filly: ["牝"] };

// 自算四档基准日（快照 12:30 JST 抓取，已含前一日赛果）：
//   日=昨日快照、周=上周一快照、月=上月1日快照；
//   年=年度累计（本賞金按年重置，起点固定为 0，无基准快照）
// 例（2026-12-21）：日=12-20、周=12-14、月=11-01
function selfAnchorDate(dateStr, src) {
  const [yy, mm, dd] = dateStr.split("-").map(Number);
  if (src === "day") {
    return new Date(Date.UTC(yy, mm - 1, dd - 1)).toISOString().slice(0, 10);
  }
  if (src === "week") {
    // ISO 周（周一起）：上周一 = 本周一 − 7 天
    const dt = new Date(Date.UTC(yy, mm - 1, dd));
    const monOffset = (dt.getUTCDay() + 6) % 7;
    dt.setUTCDate(dt.getUTCDate() - monOffset - 7);
    return dt.toISOString().slice(0, 10);
  }
  if (src === "month") {
    // 上月 1 日（JS 月份可为负，跨年安全）
    return new Date(Date.UTC(yy, mm - 2, 1)).toISOString().slice(0, 10);
  }
  return null;
}

// 基准快照缺失时（如 2026-12 自算快照始于 12-01、没有 11-01），
// 用逐场明细汇总锚点日（含）之后的赏金增量，反推锚点累计赏金并重排起点名次。
function racesBasisOf(rows, racesObj, anchorDate) {
  if (!racesObj || !Array.isArray(racesObj.rows) || !anchorDate) return null;
  const add = new Map();
  for (const x of racesObj.rows) {
    if (!(x && x.s && x.d && x.d >= anchorDate)) continue;
    const surfs = x.u === "t" ? ["overall", "turf"] : x.u === "d" ? ["overall", "dirt"] : ["overall"];
    const sexes =
      x.x === "牝" ? ["overall", "filly"] : x.x === "牡" || x.x === "セ" ? ["overall", "colt"] : ["overall"];
    for (const s of surfs) {
      for (const q of sexes) {
        const key = `${x.s}|${s}|${q}`;
        add.set(key, (add.get(key) || 0) + (x.p || 0));
      }
    }
  }
  const prizeMap = new Map();
  const basisRows = rows.map((r) => {
    const cells = {};
    for (const s of SELF_SURFS) {
      for (const x of SELF_SEXES) {
        const k = selfKey(s, x);
        const cur = r.cells[k]?.prize || 0;
        const delta = add.get(`${r.sire.id}|${k}`) || 0;
        cells[k] = { prize: +Math.max(0, cur - delta).toFixed(1) };
      }
    }
    prizeMap.set(r.sire.id, cells);
    return { sire: r.sire, cells };
  });
  const bRanks = rankCells(basisRows);
  return {
    ref: anchorDate,
    source: "races",
    prize: prizeMap,
    rank: new Map(basisRows.map((r, i) => [r.sire.id, bRanks[i]])),
  };
}

// 官方 2歳榜同日快照：只为给自算表补「AEI」与官方 Δ（AEI 是整榜指数，无法按場/性再拆）
function officialBoardOf(year) {
  const f = path.join(derivedRoot, `t1-2yo-central@${year}`, "latest.json");
  if (!fs.existsSync(f)) return new Map();
  const b = JSON.parse(fs.readFileSync(f, "utf8"));
  return new Map((b.rows || []).map((r) => [r.sire.id, r]));
}

const selfYears = [];
if (fs.existsSync(SELF_DIR)) {
  for (const y of fs.readdirSync(SELF_DIR).filter((n) => /^\d{4}$/.test(n)).sort()) {
    const dates = listDates(path.join(SELF_DIR, y));
    if (dates.length) selfYears.push({ year: parseInt(y, 10), dates, latest: dates[dates.length - 1] });
  }
}

let selfMeta = { available: false };
if (selfYears.length) {
  const selfOutDir = path.join(derivedRoot, "self");
  fs.mkdirSync(selfOutDir, { recursive: true });

  for (const y of selfYears) {
    const selfYearDir = path.join(SELF_DIR, String(y.year));
    const load = (d) => loadSnapshot(snapshotFile(selfYearDir, d));
    const snap = load(y.latest);
    const rows = shapeSnapshot(snap);
    const ranks = rankCells(rows);

    // 逐场明细：锚点快照缺失时的兜底 + 页面弹窗区间，提前加载
    const racesSrc = path.join(SELF_DIR, String(y.year), `${y.latest}.races.json`);
    const racesDest = path.join(selfOutDir, `${y.year}.races.json`);
    let racesObj = null;
    if (fs.existsSync(racesSrc)) {
      racesObj = JSON.parse(fs.readFileSync(racesSrc, "utf8"));
    } else if (fs.existsSync(`${racesSrc}.gz`)) {
      // CI（push 触发的构建）工作区只有入库文件：.races.json 被 .gitignore 排除，只提交了 .gz
      racesObj = JSON.parse(zlib.gunzipSync(fs.readFileSync(`${racesSrc}.gz`)).toString("utf8"));
    }

    // 自算四档 Δ 基准（与官方榜不同，2026-12-21 定稿）：
    //   日=昨日快照；周=上周一快照（含上一整周）；月=上月1日快照（含上一整月）；年=年度累计（起点 0）
    // 锚点快照缺失（自算历史自 2026-12-01 起，2026-12 没有 11-01 快照）→ 用逐场明细反推基准。
    const basisFromSnapshot = (ref) => {
      const bRows = shapeSnapshot(load(ref));
      const bRanks = rankCells(bRows);
      return {
        ref,
        source: "snapshot",
        prize: new Map(bRows.map((r) => [r.sire.id, r.cells])),
        rank: new Map(bRows.map((r, i) => [r.sire.id, bRanks[i]])),
      };
    };
    const zeroCells = {};
    for (const s of SELF_SURFS) {
      for (const x of SELF_SEXES) zeroCells[selfKey(s, x)] = { prize: 0 };
    }
    const selfBase = {};
    for (const src of Object.keys(SELF_PERIODS)) {
      if (src === "year") {
        // 本賞金年度重置：基准恒为 0（prevPrize=0，无起点名次，Δ順位为 —）
        selfBase[src] = {
          ref: null,
          source: "baseline",
          prize: new Map(rows.map((r) => [r.sire.id, zeroCells])),
          rank: new Map(),
        };
        continue;
      }
      const anchor = selfAnchorDate(y.latest, src);
      if (anchor && y.dates.includes(anchor)) {
        selfBase[src] = basisFromSnapshot(anchor);
      } else {
        selfBase[src] = racesBasisOf(rows, racesObj, anchor);
      }
    }
    const ob = officialBoardOf(y.year);

    const sumBy = (f) => +rows.reduce((a, r) => a + (f(r) || 0), 0).toFixed(1);
    const selfTotal = sumBy((r) => r.cells[selfKey("overall", "overall")].prize);
    const turf = sumBy((r) => r.cells[selfKey("turf", "overall")].prize);
    const dirt = sumBy((r) => r.cells[selfKey("dirt", "overall")].prize);

    const outRows = rows
      .map((r, i) => {
        const o = ob.get(r.sire.id);
        const changes = {};
        for (const s of SELF_SURFS) {
          for (const x of SELF_SEXES) {
            const k = selfKey(s, x);
            const rank = ranks[i][k] ?? null;
            // 全表统一用自算四档 Δ（含「合計・合計」）；基准见 selfBase（日/周/月按上述锚点，年=年初 0）
            const pack = {};
            let any = false;
            const curPrize = r.cells[k]?.prize ?? 0;
            for (const [src, name] of Object.entries(SELF_PERIODS)) {
              const base = selfBase[src];
              let prevRank = null, prevPrize = null, prizeDelta = null;
              if (base) {
                const bp = base.prize.get(r.sire.id)?.[k]?.prize;
                if (bp != null) {
                  prevPrize = +bp.toFixed(1);
                  prizeDelta = +(curPrize - bp).toFixed(1);
                  prevRank = base.rank.get(r.sire.id)?.[k] ?? null;
                }
              }
              if (rank == null && prevRank == null) { pack[name] = null; continue; }
              any = true;
              pack[name] = {
                prevRank,
                rank,
                // 与快照约定一致：delta = 现在名次 − 起点名次（负数 = 名次前进）
                delta: prevRank == null || rank == null ? null : rank - prevRank,
                prevPrize,
                prizeDelta,
              };
            }
            changes[k] = any ? pack : null;
          }
        }
        return {
          sire: r.sire,
          cells: r.cells,
          ranks: ranks[i],
          changes,
          // 官方整榜口径（不随 場/性 变化）：「合計・合計」格直接用这套值，
          // 使默认视图与官方榜逐列完全一致；AEI 也只能是整榜值（JBIS 不按場/性拆）
          official: {
            rank: o?.rank ?? r.official.rank ?? null,
            starts: o?.starts ?? r.official.starts ?? null,
            runners: o?.runners ?? r.official.runners ?? null,
            wins: o?.wins ?? r.official.wins ?? null,
            winners: o?.winners ?? r.official.winners ?? null,
            prizeOverall: o?.prizeOverall ?? r.official.prizeOverall ?? null,
            prizeGraded: o?.prizeGraded ?? r.official.prizeGraded ?? null,
            aeiOverall: o?.aeiOverall ?? r.official.aeiOverall ?? null,
            aeiGraded: o?.aeiGraded ?? r.official.aeiGraded ?? null,
            gradedWins: o?.gradedWins ?? r.official.gradedWins ?? null,
            gradedWinners: o?.gradedWinners ?? r.official.gradedWinners ?? null,
            repProgeny: o?.repProgeny ?? r.official.repProgeny ?? null,
          },
          progeny: r.progeny,
          diff: r.diff,
        };
      })
      .sort((a, b) => b.cells[selfKey("overall", "overall")].prize - a.cells[selfKey("overall", "overall")].prize);

    const out = {
      schema: "jbis.sire.self.board/v3",
      id: snap.id || "self-2yo-central",
      name: snap.name || "中央 サラ系 2歳（自算）",
      year: snap.boardYear || y.year,
      birthYear: snap.birthYear,
      date: snap.date,
      status: snap.status,
      // 缺失可视：前端靠这三项显示「本期欠 N 頭」横幅（2026-12-11 事故：9 头种马被静默丢弃，
      // 页面却显示得一切正常，所以缺失必须进产物、并由前端渲染）。
      //   expected  官方榜条目数（快照 totals.expectedSires，旧快照可能没有 → 退回 rows 长度）
      //   sires     完全缺失、连行都没有的种马（快照 pending）
      //   stale     抓取失败但沿用前日完整值的种马（快照 rows[].stale）
      missing: {
        expected: snap.totals?.expectedSires ?? outRows.length,
        actual: outRows.length,
        sires: (snap.pending || []).map((p) => ({ id: p.sire.id, name: p.sire.name, reason: p.reason })),
        stale: (snap.rows || []).filter((r) => r.stale).map((r) => ({ id: r.sire.id, name: r.sire.name, from: r.stale.from })),
      },
      method: snap.method,
      caveats: snap.caveats,
      source: snap.source,
      surfaces: SELF_SURFS,
      sexes: SELF_SEXES,
      // 期间定义：前端「期間」行按此渲染，Δ 列取 change[period]
      periods: snap.periods || null,
      races: `${y.year}.races.json`, // 逐场明细（懒加载，仅点开赏金单元格时取）
      totals: {
        sires: outRows.length,
        official: sumBy((r) => r.official.prizeOverall),
        self: selfTotal,
        turf,
        dirt,
        jump: +(selfTotal - turf - dirt).toFixed(1), // 障害（跳栏）：既非芝也非ダ，非误差
        exactSires: rows.filter((r) => r.diff?.exact).length,
        dates: y.dates,
      },
      rows: outRows,
    };
    fs.writeFileSync(path.join(selfOutDir, `${y.year}.json`), JSON.stringify(out));

    // 曲线：逐日名次序列。官方榜的 series 来自官方每日快照，自算榜同理取自 data-self 的每日快照，
    // 所以只有 2 天也能出线，随快照积累自然变长（不需要额外抓取）。
    // 名次是「每格独立」的：同一頭种马在 芝|牡 与 ダ|牝 的名次不同，故每天存满 9 个格，
    // 前端按当前 場/性 取对应格。
    const histDir = path.join(derivedRoot, "self-history", String(y.year));
    fs.mkdirSync(histDir, { recursive: true });
    const perDate = y.dates.map((d) => {
      const sr = shapeSnapshot(load(d));
      return { date: d, rows: sr, ranks: rankCells(sr) };
    });
    for (const r of rows) {
      const history = perDate.map((p) => {
        const i = p.rows.findIndex((x) => x.sire.id === r.sire.id);
        return { date: p.date, ranks: i < 0 ? null : p.ranks[i] };
      });
      fs.writeFileSync(
        path.join(histDir, `${r.sire.id}.json`),
        JSON.stringify({ sire: r.sire, history })
      );
    }
    console.log(`[build] self-history ${y.year}: ${rows.length} 頭 × ${perDate.length} 日`);

    // 逐场明细：与榜单分开，避免主文件翻倍（约 2500 场 ≈ 300KB）
    if (racesObj) {
      // 弹窗「区间」与 Δ 同基准：日=昨日、周=上周一、月=上月1日（快照缺失时已按赛日明细反推）
      // 年保持年初~最新（年度累计）
      const wins = racesObj.periods?.windows;
      if (wins) {
        for (const src of Object.keys(SELF_PERIODS)) {
          const b = selfBase[src];
          if (b && b.ref && wins[src]) {
            wins[src].from = b.ref;
            wins[src].to = y.latest;
          }
        }
      }
      fs.writeFileSync(racesDest, JSON.stringify(racesObj));
    } else {
      console.log(`[build] self ${y.year}: 缺明细文件（${path.basename(racesSrc)}[.gz]），期间弹层将不可用`);
    }
    console.log(`[build] self ${y.year}: date=${out.date} sire=${out.rows.length} status=${out.status}`);
  }

  // 年度索引（前端 L3 年度行的数据源）
  const yearsDesc = selfYears.map((y) => y.year).sort((a, b) => b - a);
  const newestYear = selfYears.find((y) => y.year === yearsDesc[0]);
  const newest = loadSnapshot(snapshotFile(path.join(SELF_DIR, String(yearsDesc[0])), newestYear.latest));
  selfMeta = {
    available: true,
    id: newest.id || "self-2yo-central",
    name: newest.name || "中央 サラ系 2歳（自算）",
    date: newest.date || newestYear.latest,
    status: newest.status,
    sires: (newest.rows || []).filter((r) => r.self && r.cells).length,
    years: yearsDesc,
  };
  fs.writeFileSync(path.join(derivedRoot, "self", "index.json"), JSON.stringify({
    schema: "jbis.sire.self.index/v1",
    generatedAt: new Date().toISOString(),
    ...selfMeta,
    dates: Object.fromEntries(selfYears.map((y) => [y.year, y.dates])),
  }));
}

// ---- 板索引（UI 的 tabs / 场地 / 年份切换依据） ----
const index = {
  schema: "jbis.sire.rank.index/v1",
  generatedAt: new Date().toISOString(),
  self: selfMeta, // 自算入口：available=false 时前端不显示该 tab
  types: TYPES.map((t) => {
    const ys = boards
      .filter((b) => b.t.id === t.id && b.y1)
      .map((b) => parseInt(b.y1, 10))
      .sort((a, b2) => b2 - a);
    return {
      id: t.id,
      base: t.base,           // 榜单族（前端 L2/L4 分组用）
      surface: t.surface,     // overall | turf | dirt
      surfaceLabel: t.surfaceLabel,
      name: t.name,
      jp: t.jp,
      board: t.board,
      years: ys,
    };
  }),
};
fs.writeFileSync(path.join(derivedRoot, "index.json"), JSON.stringify(index));

console.log("site built ->", OUT_DIR);
