// 種牡馬ランキング 展示（Apache ECharts 本地自托管）
// 简约清爽版：4 套低彩主题（?theme=mint|mist|ink|sand），默认 mint 薄荷
const $ = (s) => document.querySelector(s);
const MB_PAGE = 30; // MB 端明细分页：默认 30 条，「查看更多」每次增量 +30 追加（PC 保持「展开全部」现状）
const state = { view: "rank", type: null, year: null, surface: "overall", sex: "overall", selfYear: null, selfCache: {}, index: null, latest: null, period: "daily", expanded: false, limit: 50, mbShown: MB_PAGE, mbPrev: 0, chartTab: "bar" };
const TYPE_ORDER = ["t1-2yo-central", "t2-annual-central", "t3-annual-overall", "t4-gen-central", "t5-gen-overall"];
// 馬場维度（L4）：仅「年度別サイアー」有——JBIS 的 2歳榜/世代別榜带 racetype1=芝/ダート 会返回空
const SURFACE_ORDER = ["overall", "turf", "dirt"];
// 一级导航分组（仅 MB 启用三层导航）：L1 类别 → L2 区分（中央/総合）→ L3 年度；
// PC 恢复平铺 5 板完整名 tab（无 L2）。2歳 只有中央，无 L2
const GROUPS = [
  { id: "2yo", labelMb: "中央 サラ系 2歳", boards: ["t1-2yo-central"] },
  { id: "annual", labelMb: "年度別サイアー サラ系", boards: ["t2-annual-central", "t3-annual-overall"] },
  { id: "generation", labelMb: "世代別サイアー サラ系", boards: ["t4-gen-central", "t5-gen-overall"] },
];
// 采集单元 = 榜单族 × 場（id 形如 t2-annual-central / t2-annual-central-turf / ...-dirt）。
// 导航切换按「族」走，场地与年度作为同层筛选维度叠加。
const typeOf = (id) => state.index?.types.find((x) => x.id === id) || null;
const baseIdOf = (id) => typeOf(id)?.base || id;
const groupOf = (id) => GROUPS.find((g) => g.boards.includes(baseIdOf(id)));
const charts = {};
const REDUCE_MOTION = matchMedia("(prefers-reduced-motion: reduce)").matches;
const FONT_BODY = '"Segoe UI", "Microsoft YaHei", "Hiragino Kaku Gothic ProN", system-ui, sans-serif';

// 每主题的图表用色（强调色 + 灰阶）；排名曲线用统一多色板 CURVE_PALETTE 保证区分度
const THEMES = {
  mist: {
    accent: "#4a7dbd", bar: "#cdd8e4", bar2: "#a9bccf",
    ink: "#1f2937", muted: "#8b95a3", split: "#eef2f7", axis: "#dfe6ee",
    tipBg: "#ffffff", tipLine: "#dfe6ee",
  },
  mint: {
    accent: "#2f9e93", bar: "#cde4e0", bar2: "#9fccc5",
    ink: "#1e2a28", muted: "#8aa09b", split: "#eef6f4", axis: "#dcebe8",
    tipBg: "#ffffff", tipLine: "#dcebe8",
  },
  ink: {
    accent: "#141414", bar: "#d6d6d6", bar2: "#a8a8a8",
    ink: "#141414", muted: "#9a9a9a", split: "#f0f0f0", axis: "#e3e3e3",
    tipBg: "#ffffff", tipLine: "#e3e3e3",
  },
  sand: {
    accent: "#a9834f", bar: "#e0d6c4", bar2: "#c9b694",
    ink: "#2b2620", muted: "#a09585", split: "#f5f0e7", axis: "#ece5d8",
    tipBg: "#ffffff", tipLine: "#ece5d8",
  },
};
const themeKey = (() => {
  const t = new URLSearchParams(location.search).get("theme");
  return THEMES[t] ? t : "mint";
})();
document.documentElement.dataset.theme = themeKey;
const T = THEMES[themeKey];

// 排名曲线：固定展示コントレイル + 当前 Top-3，点击明细行增减
const FIXED_SIRE = { id: "0001237042", name: "コントレイル" };
const CURVE_MAX = 12;
const jbisUrl = (id) => `https://www.jbis.or.jp/horse/${id}/`;

// ============================================================
// 跨站马名港译（ruby 注音式，2026-12-25 移植自 yunji-web/kzn-web）：
// horse-names.js 命中 maming-tongyi 马名字典 → 译名为主名、原名小字注上方；
// 未命中 / 字典未就绪 / 同名消歧失败 → 原文（fail-closed），数据原值一律不动。
// 本站 sire/repProgeny 自带 JBIS 马匹 id → 模块内优先按 id 精确命中。
// ============================================================
const hnHit = (o) => (window.JB && JB.horseNames ? JB.horseNames.hit(o) : null);
// DOM 文本用：两层式（.hn）—— 主行 = 译名（命中）或原文；副行 = 原名（小字弱化）。
// 未命中也输出空副行占位 → 表格每行等高，配合 td vertical-align:top 让順位等
// 单行列与主行文字对齐（ruby 注音式的行内基线错位已弃用，2026-12-25 用户反馈）。
// 调用方负责外层超链/容器。
const nameRuby = (o) => {
  const raw = esc(o?.name);
  const h = hnHit(o);
  return `<span class="hn"><span class="hn-main">${h ? esc(h.sc) : raw}</span><span class="hn-sub">${h ? raw : ""}</span></span>`;
};
// 图表轴/图例用纯文本：命中 → 译名；未命中 → 原文
const nameCn = (o) => {
  const h = hnHit(o);
  return h ? h.sc : String(o?.name ?? "");
};
// 字典就绪后重刷当前视图：首屏不等字典（慢速网络下先出原文数据），
// 就绪后原地换译名；两次渲染都不带动效，避免二次 stagger
let hnReady = false;
JB.horseNames.ready().then(() => {
  if (hnReady) return; // 字典加载失败的二次 resolve 不重刷
  hnReady = true;
  if (!state.latest) return; // 首屏渲染还没跑 → 首次渲染自然用上译名
  renderHero();
  renderBar();
  renderTable();
  renderLine();
});

// 深链：?type=...&year=...（theme 见上）
const qsType = new URLSearchParams(location.search).get("type");
const qsYear = (() => { const y = new URLSearchParams(location.search).get("year"); return y ? parseInt(y, 10) : null; })();
// 自算视图的两个筛选维度（官方榜走 board 变体 id，自算榜走参数，因为 9 格不拆成 9 个板）
const qsSurface = new URLSearchParams(location.search).get("surface");
const qsSex = new URLSearchParams(location.search).get("sex");

async function json(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + " -> " + r.status);
  return r.json();
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmt(v, d = 0) {
  if (v == null || Number.isNaN(v)) return "—";
  return Number(v).toLocaleString("en-US", { maximumFractionDigits: d });
}
// 大额万円 → 万/亿 复合单位（1亿 = 10,000万円）：45,425.2万 → 4.54亿；8,066万 → 8,066万；806.6万 → 806.6万
function fmtManOku(v) {
  if (v == null || Number.isNaN(v)) return "—";
  if (Math.abs(v) >= 10000) return parseFloat((v / 10000).toFixed(2)) + "亿";
  return fmt(v, Math.abs(v) >= 100 ? 0 : 1) + "万";
}
function chart(id) {
  if (!charts[id]) charts[id] = echarts.init($("#" + id));
  return charts[id];
}
// 窄屏（<720px）：柱图收窄名头与右留白，多留画布给柱子 —— 设备判定唯一来源 = device.js（与 CSS 同源）
const isNarrow = () => JB.device.isMb();
function resizeAll() {
  for (const k in charts) charts[k].resize();
}
// 跨断点翻转：用已缓存数据重渲染，覆盖「桌面宽度先渲染出 PC 表格，再切到手机」的场景；
// 曲线不重建（x 轴/数据与设备无关，尺寸由 resize 兜底），resize 事件只负责 ECharts 尺寸
JB.device.onChange(() => {
  if (!state.latest) return;
  if (state.view === "self") {
    // 自算 tab 与官方榜共用同一套表格/卡片，只需重建导航形态与明细
    renderTabs();
    renderSelfNav();
    state.expanded = false;
    state.mbShown = MB_PAGE;
    state.mbPrev = 0;
    renderTable();
    renderBar();
    applyChartTab();
    return;
  }
  state.expanded = false;
  state.mbShown = MB_PAGE;
  state.mbPrev = 0;
  renderTabs(); // 导航形态随设备重建（PC 平铺 / MB 三层）
  renderDivSwitch(groupOf(state.type));
  renderSurfaceSwitch(typeOf(state.type));
  renderHint();
  renderBar(); // 跨断点重设柱图 grid
  renderTable();
  applyChartTab(); // PC 双图并排 / MB 单面板 tab
});
window.addEventListener("resize", resizeAll);

// MB 双图 tab：PC 端 tabs 隐藏、双面板并排；MB 端单面板显示，靠 tab 切换
function applyChartTab() {
  const mb = JB.device.isMb();
  $("#chart-tabs").hidden = !mb;
  $("#panel-bar").hidden = mb && state.chartTab !== "bar";
  $("#panel-line").hidden = mb && state.chartTab !== "line";
  document.querySelectorAll("#chart-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.c === state.chartTab));
  // 被切换出来的面板从 0 尺寸恢复，下一帧补一次 resize
  requestAnimationFrame(() => {
    const id = state.chartTab === "bar" ? "chart-bar" : "chart-line";
    if (charts[id]) charts[id].resize();
  });
}

async function main() {
  const index = await json("derived/index.json");
  state.index = index;
  // 深链 type 可以是场地变体（如 t2-annual-central-dirt），所以按全部 id 校验
  const ids = index.types.filter((t) => TYPE_ORDER.includes(t.base)).map((t) => t.id);
  renderTabs();
  // 深链直达自算视图：?type=self-2yo-central 或旧的 ?type=t1-2yo-central
  // （官方 2歳榜仍在采集，但不再单独展示，这一格由自算接管）
  if (index.self?.available && (qsType === index.self.id || qsType === "t1-2yo-central")) {
    renderHint();
    return selectSelf({ year: qsYear, surface: qsSurface, sex: qsSex });
  }
  const defType = ids.includes(qsType)
    ? qsType
    : ids.includes("t2-annual-central")
      ? "t2-annual-central"
      : ids[0];
  renderHint();
  applyChartTab();
  await selectType(defType, qsYear);
}

// L1 导航按设备分治：PC = 平铺 5 板完整名（原样）；MB = 3 组短名 tab
function renderTabs() {
  const tabs = $("#type-tabs");
  tabs.innerHTML = "";
  // 按「族」筛选（base），场地变体不进 L1
  const types = state.index.types.filter((t) => TYPE_ORDER.includes(t.base));
  if (JB.device.isMb()) {
    const avail = new Set(types.map((t) => t.base));
    for (const g of GROUPS.filter((g) => g.boards.some((b) => avail.has(b)))) {
      const b = document.createElement("button");
      b.textContent = g.labelMb;
      b.dataset.group = g.id;
      b.onclick = () => selectGroup(g.id);
      tabs.appendChild(b);
    }
  } else {
    // PC：每族一个 tab（场地由下方「場」行切换）
    for (const t of types.filter((x) => x.surface === "overall")) {
      const b = document.createElement("button");
      b.textContent = t.name;
      b.dataset.id = t.base;
      b.onclick = () => {
        // 2歳 这一格的官方数据仍在采集（自算管道以它为种子），但页面由自算接管；
        // 已在自算视图时保留当前的 年度/場/性 选择，避免点一下回到默认
        if (t.base === "t1-2yo-central" && state.index.self?.available) {
          return state.view === "self"
            ? selectSelf({ year: state.selfYear, surface: state.surface, sex: state.sex })
            : selectSelf();
        }
        // 切族时尽量保留当前场地（目标族有该变体才用，否则回落総合）
        const variant = state.surface === "overall" ? null : typeOf(`${t.base}-${state.surface}`);
        selectType(variant ? variant.id : t.id, state.year);
      };
      tabs.appendChild(b);
    }
  }
  syncTabsOn();
}

function syncTabsOn() {
  const mb = JB.device.isMb();
  const g = groupOf(state.type);
  const base = baseIdOf(state.type);
  document.querySelectorAll("#type-tabs button").forEach((b) =>
    b.classList.toggle("on", mb ? b.dataset.group === g?.id : b.dataset.id === base)
  );
}

// L1（仅 MB 三层导航生效）：切换类别——保持区内当前选择、并尽量保留当前场地
function selectGroup(gid) {
  // 2歳 组由自算视图接管（官方数据仍在采集但不展示）
  if (gid === "2yo" && state.index?.self?.available) {
    if (state.view !== "self") selectSelf();
    return;
  }
  if (groupOf(state.type)?.id === gid) return;
  const g = GROUPS.find((x) => x.id === gid);
  const avail = g.boards.filter((b) => state.index.types.some((t) => t.id === b));
  const curBase = baseIdOf(state.type);
  const nextBase = avail.includes(curBase)
    ? curBase
    : avail.find((b) => b.includes("central")) || avail[0];
  const surf = typeOf(state.type)?.surface || "overall";
  const variant = surf === "overall" ? null : typeOf(`${nextBase}-${surf}`);
  selectType(variant ? variant.id : nextBase, state.year);
}

async function selectType(id, year, surface) {
  const t = typeOf(id) || state.index.types.find((x) => TYPE_ORDER.includes(x.base));
  id = t.id;
  state.view = "rank";
  document.body.dataset.view = "rank";
  document.body.classList.remove("self-view"); // 官方榜不显示自算专属列
  setHeadMode("official"); // 自算榜的两行分组表头换回官方单行表头
  state.type = id;
  state.surface = t.surface || "overall";
  syncTabsOn();
  renderDivSwitch(groupOf(id));
  renderSurfaceSwitch(t);
  renderSexSwitch(null); // 性维度仅自算榜有
  // 统一"板 = 类型 × 年度"：默认展示最新年份；cohort（世代別）仅影响能否回采历史年度
  state.year = t.years.length ? (t.years.includes(year) ? year : t.years[0]) : null;
  // 深链双向同步：切换榜单/年度即回写 URL（replaceState 不留历史），刷新/分享保持当前视图；theme 参数原样保留
  const usp = new URLSearchParams(location.search);
  usp.set("type", id);
  state.year ? usp.set("year", state.year) : usp.delete("year");
  const qs = usp.toString();
  history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
  renderYearSwitch(t);
  const boardId = state.year ? `${id}@${state.year}` : id;
  state.latest = await json(`derived/${boardId}/latest.json`);
  // 曲线默认系列：当前 Top-3 + 固定種牡馬（コントレイル，如在本榜中）
  const def = state.latest.rows.slice(0, 3).map((r) => r.sire.id);
  if (state.latest.rows.some((r) => r.sire.id === FIXED_SIRE.id)) def.push(FIXED_SIRE.id);
  state.curve = new Set(def);
  state.expanded = false; // 切换榜单后明细回到设备默认条数
  state.mbShown = MB_PAGE;
  state.mbPrev = 0;
  renderMeta();
  renderHint(); // 副题随榜单变化（固定种牡马是否收录）
  renderHero();
  renderBar();
  renderTable();
  animateDetailSwap(); // 榜单/年度切换时明细同样给过渡
  await renderLine();
}

function renderMeta() {
  const L = state.latest;
  $("#meta").textContent = `${L.year ? L.year + " 年 · " : ""}${L.date} 更新 ｜ 全 ${L.total} 頭`;
  $("#detail-range").textContent = `全 ${L.rows.length} 頭`;
  const aeiTh = $("#th-aei");
  aeiTh.textContent = hasAeiGraded(L) ? "AEI 全/重" : "AEI";
  aeiTh.title = hasAeiGraded(L)
    ? "AEI（アーニングインデックス）：産駒の獲得収入指数，全般 / 重賞"
    : "AEI（アーニングインデックス）：産駒の獲得収入指数（世代別榜 JBIS 不提供重賞 AEI）";
}

// 曲线操作提示：一行讲清核心交互（MB「卡片」/ PC「行」），细节靠界面自解释
function renderHint() {
  $("#curve-hint").textContent = JB.device.isMb()
    ? "点击下方明细卡片，可把该种牡马加入/移出曲线（上限 12）。"
    : "点击明细行可加入/移出曲线（上限 12）；y 轴随已选名次自动缩放。";
}

// 本榜是否提供 AEI・重賞：世代別板 JBIS 官方即无此列（aeiGraded 恒 null，见 docs/DESIGN.md），
// 此时 AEI 只显示全般一个值，表头与 hero 标签同步去掉「全般/重」字样
const hasAeiGraded = (L) => L.rows.some((r) => r.aeiGraded != null);

// L2：区分切换器（中央/総合）——仅 MB 三层导航显示；PC 平铺导航下隐藏，组内仅 1 个可用板时也隐藏（2歳）
function renderDivSwitch(g) {
  const nav = $("#div-switch");
  const avail = g ? g.boards.filter((b) => state.index.types.some((t) => t.id === b)) : [];
  if (!JB.device.isMb() || avail.length < 2) {
    nav.classList.remove("show");
    nav.innerHTML = "";
    return;
  }
  nav.classList.add("show");
  const base = baseIdOf(state.type);
  nav.innerHTML = avail
    .map((b) => `<button data-b="${b}" class="${b === base ? "on" : ""}">${b.includes("overall") ? "総合" : "中央"}</button>`)
    .join("");
  nav.querySelectorAll("button").forEach((btn) => {
    // 切区分时保留当前场地（该族有对应变体就用，否则回落総合）
    const surf = state.surface;
    const variant = surf === "overall" ? null : typeOf(`${btn.dataset.b}-${surf}`);
    btn.onclick = () => selectType(variant ? variant.id : btn.dataset.b, state.year);
  });
}

// L3：年度切换器（所有类型统一显示，默认最新年份）
function renderYearSwitch(t) {
  const nav = $("#year-switch");
  if (!t.years.length) {
    nav.classList.remove("show");
    nav.innerHTML = "";
    return;
  }
  nav.classList.add("show");
  const label = t.board === "generation" ? "出生年" : "年度";
  nav.innerHTML =
    `<span class="ys-label">${label}</span>` +
    t.years.map((y) => `<button data-y="${y}" class="${y === state.year ? "on" : ""}">${y}</button>`).join("");
  nav.querySelectorAll("button").forEach((b) => {
    b.onclick = () => selectType(t.id, parseInt(b.dataset.y, 10));
  });
}

// L4：馬場切换器（総合/芝/ダート）——放在年度行下方；仅「年度別サイアー」有此维度
// （2歳榜 / 世代別榜 JBIS 无场地细分，此时整行隐藏，不显示禁用态）
function renderSurfaceSwitch(t) {
  const nav = $("#surface-switch");
  if (!t) {
    nav.classList.remove("show");
    nav.innerHTML = "";
    return;
  }
  const variants = SURFACE_ORDER
    .map((s) => state.index.types.find((x) => x.base === t.base && x.surface === s && x.years.length))
    .filter(Boolean);
  if (variants.length < 2) {
    nav.classList.remove("show");
    nav.innerHTML = "";
    return;
  }
  nav.classList.add("show");
  nav.innerHTML =
    `<span class="ys-label">場</span>` +
    variants
      .map((v) => `<button data-b="${v.id}" class="${v.id === state.type ? "on" : ""}">${esc(v.surfaceLabel)}</button>`)
      .join("");
  nav.querySelectorAll("button").forEach((b) => {
    b.onclick = () => selectType(b.dataset.b, state.year);
  });
}

// ============================================================
// 2歳 自算：官方 2歳榜不提供 場（芝/ダート）与 性（牡・セ/牝），这两个维度由产驹级成绩聚合
// （口径见 docs/DESIGN.md §14）。版式不另做一套：把自算数据整理成「官方板」的形状
// （字段同名同义），直接交给 renderHero / renderBar / renderTable / renderLine，
// 切 場/性 就是换一份 rows —— 表格列、卡片、图表、分页全部与官方榜同一套。
// ============================================================

const SELF_SURFS = [
  { key: "overall", label: "合計" },
  { key: "turf", label: "芝" },
  { key: "dirt", label: "ダート" },
];
const SELF_SEXES = [
  { key: "overall", label: "合計" },
  { key: "colt", label: "牡・セ" },
  { key: "filly", label: "牝" },
];
const selfCellKey = (s, x) => `${s}|${x}`;

async function selectSelf({ year, surface, sex } = {}) {
  const meta = state.index.self;
  const years = meta?.years || [];
  state.view = "self";
  state.selfYear = years.includes(Number(year)) ? Number(year) : years[0];
  state.surface = SELF_SURFS.some((x) => x.key === surface) ? surface : "overall";
  state.sex = SELF_SEXES.some((x) => x.key === sex) ? sex : "overall";
  // L1 仍是「中央 サラ系 2歳」这一格：自算接管的就是它，高亮沿用官方榜那套
  state.type = "t1-2yo-central";
  syncTabsOn();
  renderSelfNav();
  syncSelfUrl();
  let data;
  try {
    data = state.selfCache[state.selfYear] ||
      (state.selfCache[state.selfYear] = await json(`derived/self/${state.selfYear}.json`));
  } catch (e) {
    $("#meta").textContent = "自算数据未生成：" + e.message;
    return;
  }
  applySelfBoard(selfBoard(data));
}

// 自算快照 → 官方板形状：列的含义与官方完全对应（回/頭、重賞、賞金、代表産駒、Δ）
function selfBoard(d) {
  const k = selfCellKey(state.surface, state.sex);
  // 合計・合計 = 官方整榜那 12 列，直接采用官方同日值：自算在这一格本就应与官方逐匹一致
  // （口径校验在管道里做，0 误差），用官方值可保证「默认打开就与官方榜完全一样」。
  // 其余格没有官方值可用，只能来自自算聚合。
  const isTotal = state.surface === "overall" && state.sex === "overall";
  // 平均勝距按「芝 / ダート」并排展示，与「場」维度无关（截图那种两列布局），只跟随性别维度
  const turfCellOf = (r) => r.cells?.[selfCellKey("turf", state.sex)] || {};
  const dirtCellOf = (r) => r.cells?.[selfCellKey("dirt", state.sex)] || {};
  const avgDist = (c) => (c.winDistCnt ? Math.round(c.winDistSum / c.winDistCnt) : null);
  const rows = d.rows
    .map((r) => ({ r, cell: r.cells?.[k] || {}, rank: r.ranks?.[k] ?? null }))
    .filter((o) => o.rank != null && (o.cell.prize || 0) > 0)
    .sort((a, b) => a.rank - b.rank)
    .map(({ r, cell, rank }) => {
      const flat = r.changes?.[k]; // 自算四档 Δ；旧格式（单档扁平）前端包一层兼容
      const change = flat ? (flat.daily ? flat : { daily: flat, weekly: flat, monthly: flat, yearly: flat }) : null;
      const o = r.official || {};
      const pick = (officialVal, selfVal) => (isTotal && officialVal != null ? officialVal : selfVal);
      // 戦績四段：1着 用 wins，着外 = 出走 − 1着 − 2着 − 3着（含 4着及以后、中止）。
      // 除外/取消 属于未实际出走，官方榜亦不计，故已在聚合层剔除，不进入任何一段。
      const r1 = cell.wins || 0, r2 = cell.r2 || 0, r3 = cell.r3 || 0;
      const runs = cell.runs || 0;
      const out = Math.max(0, runs - r1 - r2 - r3);
      const runners = cell.runners || 0, winners = cell.winners || 0;
      return {
        rank,
        sire: r.sire,
        starts: pick(o.starts, cell.runs || 0),
        runners: pick(o.runners, cell.runners || 0),
        wins: pick(o.wins, cell.wins || 0),
        winners: pick(o.winners, cell.winners || 0),
        gradedWins: pick(o.gradedWins, cell.gradedWins || 0),
        gradedWinners: pick(o.gradedWinners, cell.gradedWinners || 0),
        // 自算专属列（官方榜不渲染）
        isSelf: true,
        record: { r1, r2, r3, out, runs },
        winRate: runners > 0 ? (winners / runners) * 100 : null,
        winDistTurf: avgDist(turfCellOf(r)),
        winDistDirt: avgDist(dirtCellOf(r)),
        // AEI 是整榜指数，JBIS 不提供按 場/性 拆分：填官方同日值（列头会注明口径）
        aeiOverall: o.aeiOverall ?? null,
        aeiGraded: o.aeiGraded ?? null,
        prizeOverall: pick(o.prizeOverall, cell.prize || 0),
        prizeGraded: pick(o.prizeGraded, cell.prizeGraded || 0),
        repProgeny: cell.top || o.repProgeny || null,
        change,
      };
    });
  const surfLabel = SELF_SURFS.find((x) => x.key === state.surface).label;
  const sexLabel = SELF_SEXES.find((x) => x.key === state.sex).label;
  return {
    id: d.id, board: d.id,
    name: d.name,
    jp: `${surfLabel}・${sexLabel}`,
    date: d.date,
    year: d.year,
    total: rows.length,
    dates: d.totals?.dates || [d.date],
    self: d,
    rows,
  };
}

// 表头两套：官方榜沿用 index.html 里的单行 12 列；自算榜 16 列，且「平均勝距離」要横跨
// 芝 / ダート 做分组表头（与 JBIS 官方表一致）。两行表头无法用 CSS 从单行变出来，故按需替换。
const HEAD_EL = () => document.querySelector("#rank-table thead");
const ORIG_HEAD = HEAD_EL().innerHTML;
const SELF_HEAD = `
  <tr>
    <th class="c-rank" rowspan="2">順位</th>
    <th class="c-name" rowspan="2">種牡馬名</th>
    <th class="c-rankdelta" rowspan="2" title="与上一快照的名次变化">Δ順位</th>
    <th id="th-starts" rowspan="2">出走 回/頭</th>
    <th id="th-wins" rowspan="2">勝利 回/頭</th>
    <th id="th-record" class="col-self" rowspan="2" title="戦績：1着-2着-3着-着外（着外含4着及以后、中止；除外・取消为未出走，不计入，与官方榜口径一致）">戦績 1-2-3-外</th>
    <th id="th-winrate" class="col-self" rowspan="2" title="勝馬率 = 勝利頭数 ÷ 出走頭数">勝馬率</th>
    <th class="col-self grp" colspan="2" title="勝ちレースの平均距離（1着のみ・当該場×性の範囲）">平均勝距離</th>
    <th id="th-graded" rowspan="2">重賞 回/頭</th>
    <th id="th-aei" rowspan="2" title="AEI（アーニングインデックス）：産駒の獲得収入指数">AEI 全/重</th>
    <th rowspan="2">賞金全般 万円</th>
    <th class="c-gap" rowspan="2" title="距上一名的賞金全般差额">差</th>
    <th rowspan="2">賞金重賞 万円</th>
    <th class="c-prizedelta" id="th-prizedelta" rowspan="2" title="与上一快照的賞金变化（万円）">Δ賞金</th>
    <th class="c-name" rowspan="2">代表産駒</th>
  </tr>
  <tr>
    <th id="th-windist-t" class="col-self" title="芝の勝ちレースの平均距離（1着のみ）">芝</th>
    <th id="th-windist-d" class="col-self" title="ダートの勝ちレースの平均距離（1着のみ）">ダート</th>
  </tr>`;

function setHeadMode(mode) {
  const el = HEAD_EL();
  if (el.dataset.mode === mode) return;
  el.innerHTML = mode === "self" ? SELF_HEAD : ORIG_HEAD;
  el.dataset.mode = mode;
}

function applySelfBoard(board) {
  // 切「場/性」只是换一个格，同一头种马的名次序列仍在，保留用户的曲线选择；
  // 只有首次进入或换了年度才重置成当前格 Top-3。
  const keepCurve = !!state.latest?.self && state.latest.year === board.year && state.curve?.size > 0;
  state.latest = board;
  state.expanded = false;
  state.mbShown = MB_PAGE;
  state.mbPrev = 0;
  if (!keepCurve) state.curve = new Set(board.rows.slice(0, 3).map((r) => r.sire.id).filter(Boolean));
  setHeadMode("self"); // 必须先换表头：下面的 title 赋值依赖新表头里的 id
  document.body.classList.add("self-view"); // 打开自算专属列（戦績/勝馬率/平均勝距）
  renderMeta();
  // 只在这一行加「自算」前缀：版式与官方榜一致，但要能看出数据来源不同
  const metaEl = $("#meta");
  metaEl.textContent = `自算 · ${board.year} 年 · ${board.date} 更新 ｜ 全 ${board.total} 頭`;
  metaEl.title = "";
  // 数据完整性告警：缺行/沿用前日值必须在页面上直说。
  // 2026-12-11 事故复盘：9 头种马（含官方第 1 位的 エフフォーリア）因产驹页超时被整头丢弃，
  // 快照 totals 只在这 242 行上求和 → diff 仍是 0、exact 242/242，页面看不出任何异常，
  // 用户只能靠自己发现排名变了。所以缺失信息随产物下发，这里渲染成告警。
  const miss = board.self?.missing;
  const gaps = [];
  if (miss?.expected && miss.actual < miss.expected) gaps.push(`欠 ${miss.expected - miss.actual} 頭`);
  if (miss?.stale?.length) gaps.push(`沿用前日値 ${miss.stale.length} 頭`);
  if (!gaps.length && board.self?.status && board.self.status !== "complete") gaps.push(board.self.status);
  if (gaps.length) {
    const sp = document.createElement("span");
    sp.className = "warn";
    sp.textContent = ` ｜ ⚠ ${gaps.join("・")}`;
    metaEl.appendChild(sp);
    const names = [...(miss?.sires || []), ...(miss?.stale || [])].map((s) => s.name);
    metaEl.title = names.length ? `本期数据不完整：${names.join("、")}` : "本期数据不完整";
  }
  $("#th-aei").title = "AEI（産駒の獲得収入指数）：整榜口径，JBIS 不提供按 場/性 拆分";
  // 「出走」列在按格视图下偏窄：自算只抓了有赏金的产驹成绩（0 赏金马对赏金无贡献，抓了是空转），
  // 所以这些马的出走没被计入。合計・合計 用官方值不受影响。勝利/重賞 不受影响（赢了必有赏金）。
  const isTotal = state.surface === "overall" && state.sex === "overall";
  const startsTip = isTotal
    ? "出走 回/頭：回数／頭数（官方同日值）"
    : "回数／頭数（自算）。仅计有赏金的产驹，未获赏金产驹的出走未计入，故低于官方整榜口径";
  $("#th-starts").title = startsTip;
  $("#th-wins").title = isTotal ? "勝利 回/頭（官方同日值）" : "勝利 回/頭（自算）。赢了必有赏金，故与官方口径等效";
  $("#th-graded").title = isTotal
    ? "重賞 回/頭（官方同日值）"
    : "重賞 回/頭（自算）。只认 GⅠ〜GⅢ / JpnⅠ〜Ⅲ / J・G，L（リステッド）与 OP 不计";
  // 曲线提示：沿用通用文案（不再解释快照天数/维度，避免文案过长）
  renderHint();
  renderHero();
  renderBar();
  renderTable();
  animateDetailSwap();
  renderLine();
}

function syncSelfUrl() {
  const usp = new URLSearchParams(location.search);
  usp.set("type", state.index.self.id);
  usp.set("year", state.selfYear);
  state.surface !== "overall" ? usp.set("surface", state.surface) : usp.delete("surface");
  state.sex !== "overall" ? usp.set("sex", state.sex) : usp.delete("sex");
  history.replaceState(null, "", `?${usp.toString()}`);
}

// 三行导航：年度 / 場 / 性，样式与交互跟官方榜的「年度」行完全一致（区分行隐藏——自算只有中央一个口径）
function renderSelfNav() {
  renderDivSwitch(null);

  const yNav = $("#year-switch");
  yNav.classList.add("show");
  yNav.innerHTML =
    `<span class="ys-label">年度</span>` +
    (state.index.self.years || [])
      .map((y) => `<button data-y="${y}" class="${y === state.selfYear ? "on" : ""}">${y}</button>`)
      .join("");
  yNav.querySelectorAll("button").forEach((b) => {
    b.onclick = () => selectSelf({ year: +b.dataset.y, surface: state.surface, sex: state.sex });
  });

  const sNav = $("#surface-switch");
  sNav.classList.add("show");
  sNav.innerHTML =
    `<span class="ys-label">場</span>` +
    SELF_SURFS.map((x) => `<button data-s="${x.key}" class="${x.key === state.surface ? "on" : ""}">${x.label}</button>`).join("");
  sNav.querySelectorAll("button").forEach((b) => {
    b.onclick = () => selectSelf({ year: state.selfYear, surface: b.dataset.s, sex: state.sex });
  });

  renderSexSwitch(SELF_SEXES);
}

// 性维度（合計 / 牡・セ / 牝）——仅自算榜有，官方榜恒隐藏（selectType 传 null）
function renderSexSwitch(sexes) {
  const nav = $("#sex-switch");
  if (!nav) return;
  if (!sexes) {
    nav.classList.remove("show");
    nav.innerHTML = "";
    return;
  }
  nav.classList.add("show");
  nav.innerHTML =
    `<span class="ys-label">性</span>` +
    sexes.map((x) => `<button data-x="${x.key}" class="${x.key === state.sex ? "on" : ""}">${x.label}</button>`).join("");
  nav.querySelectorAll("button").forEach((b) => {
    b.onclick = () => selectSelf({ year: state.selfYear, surface: state.surface, sex: b.dataset.x });
  });
}

// 轻量 No.1 条
function renderHero() {
  const L = state.latest;
  const r = L.rows[0];
  if (!r) {
    $("#hero-no").textContent = "—";
    $("#hero-name").textContent = "本榜暂无数据";
    $("#hero-sub").textContent = `${L.jp}${L.year ? `（${L.year}）` : ""}`;
    $("#hero-stats").innerHTML = "";
    return;
  }
  $("#hero-no").textContent = r.rank;
  $("#hero-name").innerHTML = `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener" title="${esc(r.sire.name)}">${nameRuby(r.sire)}</a>`;
  $("#hero-sub").textContent = `${L.jp}${L.year ? `（${L.year}）` : ""} · ${L.date}`;
  const stats = [
    { label: "賞金全般", value: fmt(r.prizeOverall, 1), unit: "万円" },
    { label: "賞金重賞", value: fmt(r.prizeGraded, 1), unit: "万円" },
    { label: "出走 回/頭", value: `${fmt(r.starts)} / ${fmt(r.runners)}`, unit: "" },
    { label: "勝利 回/頭", value: `${fmt(r.wins)} / ${fmt(r.winners)}`, unit: "" },
    { label: "重賞 回/頭", value: `${fmt(r.gradedWins)} / ${fmt(r.gradedWinners)}`, unit: "" },
    { label: hasAeiGraded(L) ? "AEI 全般" : "AEI", value: fmt(r.aeiOverall, 2), unit: "" },
  ];
  $("#hero-stats").innerHTML = stats
    .map((s) => `<div><dt>${esc(s.label)}</dt><dd>${esc(s.value)}${s.unit ? `<small>${esc(s.unit)}</small>` : ""}</dd></div>`)
    .join("");
}

function renderBar() {
  const L = state.latest;
  const top = L.rows.slice(0, isNarrow() ? 10 : 20); // MB 只展示 Top-10：柱数减半，名头与画布更从容
  $("#bar-sub").textContent = `Top-${top.length} · 万円 · 突出色＝重賞`;
  const narrow = isNarrow();
  chart("chart-bar").setOption({
    animation: !REDUCE_MOTION,
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "shadow" },
      backgroundColor: T.tipBg,
      borderColor: T.tipLine,
      textStyle: { color: T.ink, fontSize: 12 },
      formatter: (ps) => {
        const r = top[ps[0].dataIndex];
        const gap = gapToPrev(L, r);
        // 命中字典 → 第一行译名 + #名次、第二行弱化原名；未命中 → 原文单行
        const h = hnHit(r.sire);
        const head = h
          ? `${esc(h.sc)}（#${r.rank}）<br/><span style="opacity:.62">${esc(r.sire.name)}</span>`
          : `${esc(r.sire.name)}（#${r.rank}）`;
        return `${head}<br/>賞金全般：${fmt(r.prizeOverall, 1)} 万円<br/>賞金重賞：${fmt(r.prizeGraded, 1)} 万円<br/>${gap != null ? `距上一名：${fmtManOku(gap)}円<br/>` : ""}勝利：${fmt(r.wins)} / ${fmt(r.winners)} 頭<br/>重賞：${fmt(r.gradedWins)} / ${fmt(r.gradedWinners)} 頭`;
      },
    },
    grid: { left: narrow ? 112 : 156, right: narrow ? 52 : 56, top: 10, bottom: 30 },
    xAxis: {
      type: "value",
      name: "万円",
      splitNumber: narrow ? 4 : 5, // 窄屏少画几档刻度，避免挤成一团
      nameTextStyle: { color: T.muted, fontSize: 10 },
      axisLabel: { color: T.muted, fontSize: narrow ? 9 : 10 },
      axisLine: { show: false },
      splitLine: { lineStyle: { color: T.split } },
    },
    yAxis: {
      type: "category",
      data: top.map((r) => nameCn(r.sire)), // 类目轴用译名（命中才换，未命中原文）
      inverse: true,
      axisLabel: { fontSize: 11.5, color: T.ink, fontFamily: FONT_BODY, width: narrow ? 100 : 148, overflow: "truncate" },
      axisLine: { lineStyle: { color: T.axis } },
      axisTick: { show: false },
    },
    series: [
      {
        name: "賞金重賞",
        type: "bar",
        stack: "prize",
        data: top.map((r) => r.prizeGraded ?? 0),
        barMaxWidth: 15,
        itemStyle: { color: T.accent },
      },
      {
        name: "重賞以外",
        type: "bar",
        stack: "prize",
        data: top.map((r) => Math.max(0, (r.prizeOverall ?? 0) - (r.prizeGraded ?? 0))),
        barMaxWidth: 15,
        itemStyle: { borderRadius: [0, 2, 2, 0], color: T.bar },
        label: {
          show: true,
          position: "right",
          fontSize: 10,
          color: T.muted,
          formatter: (p) => fmt(top[p.dataIndex].prizeOverall, narrow ? 0 : 1), // 柱端标注 = 賞金全般总额（窄屏省略小数）
        },
      },
    ],
  }, true);
}

// ---- 排名曲线：x 轴随 期间 粒度分桶，y 轴按可见名次动态缩放，多色板 + 异形标记区分 ----
const CURVE_PALETTE = ["#2f9e93", "#5b7fc4", "#c98a4a", "#9a6fb8", "#c96a7e", "#6fa054", "#b8544f", "#5a9bb0", "#a08050", "#7e7ec4", "#c4b04a", "#4aa5a0"];
const CURVE_SYMBOLS = ["circle", "rect", "triangle", "diamond", "roundRect", "pin"];
const Y_CANDIDATES = [10, 20, 30, 40, 50, 100, 150, 200, 300, 500, 1000];

function yAxisFor(maxRank) {
  const yMax = Y_CANDIDATES.find((c) => c >= maxRank) || Math.ceil((maxRank * 1.2) / 100) * 100;
  return { max: yMax, interval: yMax / 10 };
}

// 快照日期按 期间 粒度分桶（升序遍历，每桶保留最晚一个快照）
function bucketDates(dates, period) {
  if (period === "daily") return dates.map((d) => ({ key: d, label: d, date: d }));
  const map = new Map();
  for (const d of dates) {
    const dt = new Date(d + "T00:00:00Z");
    let key, label;
    if (period === "weekly") {
      const day = (dt.getUTCDay() + 6) % 7; // 周一=0
      const thu = new Date(dt);
      thu.setUTCDate(dt.getUTCDate() - day + 3);
      const yStart = new Date(Date.UTC(thu.getUTCFullYear(), 0, 1));
      const week = 1 + Math.round((thu - yStart) / 604800000);
      key = `${thu.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
      label = `${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
    } else if (period === "monthly") {
      key = d.slice(0, 7);
      label = d.slice(0, 7);
    } else {
      key = d.slice(0, 4);
      label = d.slice(0, 4);
    }
    map.set(key, { key, label, date: d });
  }
  return [...map.values()];
}

function maxRankOf(meta, sel) {
  let m = 0;
  for (const name in meta) {
    if (sel && sel[name] === false) continue;
    for (const v of meta[name]) if (v != null && v > m) m = v;
  }
  return m;
}

async function renderLine() {
  const L = state.latest;
  const isSelf = !!L.self;
  const allDates = L.dates?.length ? L.dates : [L.date];
  const buckets = bucketDates(allDates, state.period);
  // 自算榜的名次按「場|性」九宫格各算一套：曲线要跟随当前选中的格，
  // 否则切到 ダート|牝 时曲线仍是合计名次，与表格对不上。
  const k = isSelf ? selfCellKey(state.surface, state.sex) : null;
  const histBase = isSelf ? `derived/self-history/${L.year}` : `derived/sire-history/${L.board}`;
  const selected = [...state.curve];
  const histories = [];
  for (const id of selected) {
    try { histories.push(await json(`${histBase}/${id}.json`)); }
    catch { /* 无历史则跳过 */ }
  }
  const series = histories.map((h, i) => {
    const vals = buckets.map((b) => {
      const p = h.history.find((x) => x.date === b.date);
      if (!p) return null;
      if (!isSelf) return p.rank;
      return p.ranks ? p.ranks[k] ?? null : null;
    });
    return { name: nameCn(h.sire), orig: h.sire.name, vals, symbol: CURVE_SYMBOLS[i % CURVE_SYMBOLS.length] }; // 图例/系列名用译名（命中才换）
  });
  state.lineMeta = Object.fromEntries(series.map((s) => [s.name, s.vals]));
  state.lineOrig = series.map((s) => s.orig); // tooltip 里与译名并展的原名（按 seriesIndex 对齐）

  const c = chart("chart-line");
  c.off("legendselectchanged");
  c.on("legendselectchanged", () => {
    const sel = c.getOption()?.legend?.[0]?.selected || {};
    c.setOption({ yAxis: yAxisFor(maxRankOf(state.lineMeta || {}, sel)) });
  });
  c.setOption({
    animation: !REDUCE_MOTION,
    color: CURVE_PALETTE,
    tooltip: {
      trigger: "axis",
      backgroundColor: T.tipBg,
      borderColor: T.tipLine,
      textStyle: { color: T.ink, fontSize: 12 },
      formatter: (ps) => {
        // 系列名已是译名（命中时）：原名不同则括注展示（译名（原名）），未命中保持原文
        const rows = ps
          .map((p) => {
            const orig = (state.lineOrig || [])[p.seriesIndex];
            const nm = orig && orig !== p.seriesName ? `${esc(p.seriesName)}（${esc(orig)}）` : esc(p.seriesName);
            return `${p.marker}${nm}：${p.value == null ? "—" : "第 " + p.value + " 名"}`;
          })
          .join("<br/>");
        return `${ps[0]?.axisValue || ""}<br/>${rows}`;
      },
    },
    legend: { type: "scroll", top: 0, textStyle: { fontSize: 11, color: T.ink }, pageIconColor: T.accent, pageTextStyle: { color: T.muted } },
    grid: { left: 44, right: 24, top: 34, bottom: 36 },
    xAxis: {
      type: "category",
      data: buckets.map((b) => b.label),
      boundaryGap: false,
      axisLabel: { color: T.muted, fontSize: 10 },
      axisLine: { lineStyle: { color: T.axis } },
    },
    yAxis: {
      type: "value",
      inverse: true,
      min: 1,
      // 不设轴名：inverse 轴的 name 会沉到底部与 x 轴首标签重叠；「順位」含义由面板标题与 tooltip 自明
      axisLabel: { color: T.muted, fontSize: 10 },
      splitLine: { lineStyle: { color: T.split } },
      ...yAxisFor(maxRankOf(state.lineMeta, null)),
    },
    series: series.map((s) => ({
      name: s.name,
      type: "line",
      data: s.vals,
      connectNulls: false,
      symbol: s.symbol,
      symbolSize: 7,
      lineStyle: { width: 2.5 },
    })),
  }, true);
}

// 明细渲染双路径（渲染层分治）：同一份数据，PC = 11 列表格 / MB = 两行式卡片，两容器互斥
function renderTable() {
  const L = state.latest;
  const th = $("#th-prizedelta");
  if (th) {
    const self = !!L?.self || !!L?.rows?.[0]?.isSelf;
    const base = SELF_PERIOD_BASE[state.period] || "基准";
    th.title = self ? `Δ賞金：较${base}（万円）` : "与上一快照的賞金变化（万円）";
  }
  const mb = JB.device.isMb();
  $("#rank-table").hidden = mb;
  $("#rank-cards").hidden = !mb;
  if (mb) renderCards(L, false);
  else renderTablePc(L);
  renderMore();
}

// 距上一名赏金差：直接按名次取上一行（L.rows 按順位排序）；第 1 名/缺数据返回 null（显示「先頭/—」）
function gapToPrev(L, r) {
  const prev = L.rows[r.rank - 2];
  if (!prev || prev.prizeOverall == null || r.prizeOverall == null) return null;
  return prev.prizeOverall - r.prizeOverall;
}

// PC 路径：表格（现状保留）
function renderTablePc(L) {
  const tbody = $("#rank-table tbody");
  tbody.innerHTML = "";
  const frag = document.createDocumentFragment();
  const rows = state.expanded ? L.rows : L.rows.slice(0, state.limit);
  for (const r of rows) {
    const ch = r.change?.[state.period];
    const tr = document.createElement("tr");
    tr.dataset.sire = r.sire.id;
    if (r.rank <= 3) tr.classList.add("top3");
    if (state.curve.has(r.sire.id)) tr.classList.add("picked");
    // 自算榜 16 列定宽后长名会被省略号截断，title 兜住完整名（官方榜一样受益，无副作用）
    const sireLink = r.sire.id
      ? `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener" title="${esc(r.sire.name)}">${nameRuby(r.sire)}</a>`
      : `<span title="${esc(r.sire.name)}">${nameRuby(r.sire)}</span>`;
    const rep = r.repProgeny
      ? r.repProgeny.id
        ? `<a class="sire-link" href="${jbisUrl(r.repProgeny.id)}" target="_blank" rel="noopener" title="${esc(r.repProgeny.name)}">${nameRuby(r.repProgeny)}</a>`
        : `<span title="${esc(r.repProgeny.name)}">${nameRuby(r.repProgeny)}</span>`
      : "—";
    tr.title = "点击加入/移出排名曲线";
    const aeiCell = hasAeiGraded(L)
      ? `${fmt(r.aeiOverall, 2)} / ${fmt(r.aeiGraded, 2)}`
      : fmt(r.aeiOverall, 2);
    const gap = gapToPrev(L, r);
    tr.innerHTML = `
      <td class="rank">${r.rank}</td>
      <td class="name">${sireLink}</td>
      <td class="num c-rankdelta ${deltaCls(ch)}" title="${deltaTitle(ch, r.isSelf)}">${deltaTxt(ch)}</td>
      <td class="num">${fmt(r.starts)} / ${fmt(r.runners)}</td>
      <td class="num">${fmt(r.wins)} / ${fmt(r.winners)}</td>
      <td class="num col-self rec" title="1着-2着-3着-着外（着外含4着及以后、中止；除外・取消不计入）">${
        r.record ? `${r.record.r1}-${r.record.r2}-${r.record.r3}-${r.record.out}` : "—"
      }</td>
      <td class="num col-self" title="勝馬率 = 勝利頭数 ÷ 出走頭数">${
        r.winRate != null ? r.winRate.toFixed(1) + "%" : "—"
      }</td>
      <td class="num col-self" title="芝の勝ちレース平均距離（1着のみ）">${
        r.winDistTurf != null ? fmt(r.winDistTurf) : "—"
      }</td>
      <td class="num col-self" title="ダートの勝ちレース平均距離（1着のみ）">${
        r.winDistDirt != null ? fmt(r.winDistDirt) : "—"
      }</td>
      <td class="num">${fmt(r.gradedWins)} / ${fmt(r.gradedWinners)}</td>
      <td class="num">${aeiCell}</td>
      <td class="num">${fmt(r.prizeOverall, 1)}</td>
      <td class="num gap" title="${gap != null ? `距上一名 ${fmtManOku(gap)}円` : "ランキング先頭"}">${gap != null ? fmtManOku(gap) : "先頭"}</td>
      <td class="num">${fmt(r.prizeGraded, 1)}</td>
      <td class="num c-prizedelta${r.isSelf ? " drillable" : ""}" ${r.isSelf ? `data-drill="${r.sire.id}"` : ""} title="${prizeDeltaTitle(ch, r.isSelf)}${r.isSelf ? "（点击查看该期间赢得赏金的比赛）" : ""}">${prizeDeltaTxt(ch)}</td>
      <td class="name">${rep}</td>`;
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);
}

// MB 卡片：两行式 —— 行1 = 順位 + Δ順位徽章 + 马名 + 賞金全般（主数值）；
// 行2 = 勝利/重賞 次级指标 + 代表産駒。字段与 PC 行共用同一组映射（deltaCls/deltaTxt/fmt），口径不走样
function mbCardHTML(r) {
  const L = state.latest;
  const ch = r.change?.[state.period];
  const gap = gapToPrev(L, r);
  const sireLink = r.sire.id
    ? `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener" title="${esc(r.sire.name)}">${nameRuby(r.sire)}</a>`
    : `<span title="${esc(r.sire.name)}">${nameRuby(r.sire)}</span>`;
  const rep = r.repProgeny
    ? r.repProgeny.id
      ? `<a class="sire-link" href="${jbisUrl(r.repProgeny.id)}" target="_blank" rel="noopener" title="${esc(r.repProgeny.name)}">${nameRuby(r.repProgeny)}</a>`
      : `<span title="${esc(r.repProgeny.name)}">${nameRuby(r.repProgeny)}</span>`
    : "—";
  return `
    <div class="mb-card${r.rank <= 3 ? " top3" : ""}${state.curve.has(r.sire.id) ? " picked" : ""}" data-sire="${r.sire.id || ""}">
      <div class="mb-row1">
        <span class="mb-rank">${r.rank}</span>
        <span class="mb-delta ${deltaCls(ch)}" title="${deltaTitle(ch, r.isSelf)}">${deltaTxt(ch)}</span>
        <span class="mb-name">${sireLink}</span>
        <span class="mb-prize-col">
          <span class="mb-prize">${fmt(r.prizeOverall, 0)}<small>万円</small></span>
          <span class="mb-gap">${gap != null ? `差 ${fmtManOku(gap)}` : "先頭"}</span>
        </span>
      </div>
      <div class="mb-row2">
        <span class="mb-stat">勝利 ${fmt(r.wins)}/${fmt(r.winners)}</span>
        <span class="mb-stat">重賞 ${fmt(r.gradedWins)}/${fmt(r.gradedWinners)}</span>
        <span class="mb-rep">代表産駒：${rep}</span>
      </div>${
        r.isSelf
          ? `
      <div class="mb-row3">
        <span class="mb-kv"><b>戦績</b>${r.record ? `${r.record.r1}-${r.record.r2}-${r.record.r3}-${r.record.out}` : "—"}</span>
        <span class="mb-kv"><b>勝馬率</b>${r.winRate != null ? r.winRate.toFixed(1) + "%" : "—"}</span>
        <span class="mb-kv"><b>勝距</b>芝 ${r.winDistTurf != null ? fmt(r.winDistTurf) : "—"} / ダ ${r.winDistDirt != null ? fmt(r.winDistDirt) : "—"}</span>
      </div>`
          : ""
      }
    </div>`;
}

// MB 路径：卡片列表。append=true 时只追加新增区间（「查看更多」增量 +30，不整表重建）
function renderCards(L, append) {
  const wrap = $("#rank-cards");
  const shown = Math.min(state.mbShown, L.rows.length);
  if (append) {
    if (shown > state.mbPrev) {
      wrap.insertAdjacentHTML("beforeend", L.rows.slice(state.mbPrev, shown).map(mbCardHTML).join(""));
    }
  } else {
    wrap.innerHTML = L.rows.slice(0, shown).map(mbCardHTML).join("");
  }
  state.mbPrev = shown;
}

// 明细底部：查看更多 / 收起（PC 默认前 50 + 展开全部；MB 默认 30 + 增量 +30）
function renderMore() {
  const L = state.latest;
  const el = $("#table-more");
  const mb = JB.device.isMb();
  const shown = mb ? Math.min(state.mbShown, L.rows.length) : (state.expanded ? L.rows.length : state.limit);
  if (shown >= L.rows.length) {
    const collapsible = mb ? L.rows.length > MB_PAGE : state.expanded;
    el.innerHTML = collapsible ? `<button id="btn-collapse">收起（显示前 ${mb ? MB_PAGE : state.limit} 名）</button>` : "";
    return;
  }
  el.innerHTML = mb
    ? `<button id="btn-expand">更多（${shown}/${L.rows.length}）</button>`
    : `<button id="btn-expand">展开全部（共 ${L.rows.length} 名）</button>`;
}

// ============================================================
// 期间赏金明细（自算榜专属）：点「Δ賞金」单元格 → 列出该期间赢得赏金的比赛
// 数据源 derived/self/<年>.races.json（懒加载一次，约 400KB；含全部中央场次与赏金）
// 排序：1着置顶，其余按赏金降序 —— 这样「加总 = 该期间新增赏金」可直接对账
// ============================================================
const PERIOD_WINDOW_KEY = { daily: "day", weekly: "week", monthly: "month", yearly: "year" };

async function loadSelfRaces() {
  const y = state.selfYear || state.latest?.year;
  if (state.racesCache?.year === y) return state.racesCache;
  const d = await json(`derived/self/${y}.races.json`);
  state.racesCache = { year: y, ...d };
  return state.racesCache;
}

function drillRows(sireId, races, target) {
  const wk = PERIOD_WINDOW_KEY[state.period] || "day";
  const gw = races.periods?.windows?.[wk] || {};
  // 性别维度：牡・セ 合并口径要同时收 牡 与 セ（与单元格合并规则一致）
  const sexKeys = state.sex === "colt" ? ["牡", "セ"] : state.sex === "filly" ? ["牝"] : null;
  const base = races.rows
    .filter((x) => {
      if (x.s !== sireId) return false;
      if (state.surface === "turf" && x.u !== "t") return false;
      if (state.surface === "dirt" && x.u !== "d") return false;
      if (sexKeys && !sexKeys.includes(x.x)) return false;
      return true;
    })
    .sort((a, b) => (a.k === 1 ? 0 : 1) - (b.k === 1 ? 0 : 1) || b.p - a.p);

  // 区间以单元格的 Δ 值为准：从最新日期往前累加，累计达到 Δ 的最早日期即区间起点
  // （周末快照沿用缓存不刷新，周一 Δ 会一并补进周六+周日赛果，单按日历区间会漏）
  if (target != null && target > 0) {
    const byDate = new Map();
    for (const x of base) byDate.set(x.d, (byDate.get(x.d) || 0) + x.p);
    const dates = [...byDate.keys()].sort().reverse();
    let acc = 0;
    let from = null;
    for (const d of dates) {
      acc += byDate.get(d);
      from = d;
      if (acc >= target - 0.05) break;
    }
    if (from != null) return { rows: base.filter((x) => x.d >= from), from, to: dates[0] };
    return { rows: [], from: gw.from, to: gw.to };
  }

  // Δ 缺失/为 0：退回日历区间
  const rows = base.filter((x) => (!gw.from || x.d >= gw.from) && (!gw.to || x.d <= gw.to));
  return { rows, from: gw.from, to: gw.to };
}

function ensureDrill() {
  if ($("#drill-mask")) return;
  document.body.insertAdjacentHTML("beforeend", `
    <div class="drill-mask" id="drill-mask" hidden>
      <div class="drill-panel" role="dialog" aria-modal="true" aria-labelledby="drill-title">
        <div class="drill-head">
          <div class="drill-titles"><b id="drill-title"></b><span id="drill-sub"></span></div>
          <button id="drill-close" aria-label="关闭">×</button>
        </div>
        <div class="drill-body" id="drill-body"></div>
        <div class="drill-foot" id="drill-foot"></div>
      </div>
    </div>`);
  $("#drill-close").onclick = closeDrill;
  $("#drill-mask").addEventListener("click", (e) => {
    if (e.target.id === "drill-mask") closeDrill();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDrill();
  });
}

function closeDrill() {
  const m = $("#drill-mask");
  if (m) m.hidden = true;
}

const SURF_JP = { t: "芝", d: "ダート", j: "障害" };

async function openDrill(sireId) {
  ensureDrill();
  const row = state.latest?.rows.find((r) => r.sire.id === sireId);
  const mask = $("#drill-mask");
  mask.hidden = false;

  const periodLabel = { daily: "日", weekly: "周", monthly: "月", yearly: "年" }[state.period];
  const surfLabel = SELF_SURFS.find((x) => x.key === state.surface)?.label || "合計";
  const sexLabel = SELF_SEXES.find((x) => x.key === state.sex)?.label || "合計";
  $("#drill-title").textContent = row ? nameCn(row.sire) : sireId; // 弹层标题随字典换译名（未命中原文）
  $("#drill-sub").textContent = `期間=${periodLabel} ・ ${surfLabel} ・ ${sexLabel}`;

  const body = $("#drill-body");
  const foot = $("#drill-foot");
  body.innerHTML = `<p class="drill-empty">加载中…</p>`;
  foot.textContent = "";

  let races;
  try {
    races = await loadSelfRaces();
  } catch (e) {
    body.innerHTML = `<p class="drill-empty">明细加载失败：${esc(e.message)}</p>`;
    return;
  }

  const k = selfCellKey(state.surface, state.sex);
  const pack = row?.changes?.[k]?.[state.period];
  const res = drillRows(sireId, races, pack ? pack.prizeDelta : null);
  const rows = res.rows;
  const w = { from: res.from, to: res.to };

  if (!rows.length) {
    body.innerHTML = `<p class="drill-empty">该期间没有产生赏金的比赛${
      w.from ? `（区间 ${w.from} ~ ${w.to}）` : ""
    }</p>`;
    return;
  }

  const total = rows.reduce((a, x) => a + x.p, 0);
  body.innerHTML = `
    <table class="drill-table">
      <thead>
        <tr><th>日付</th><th>場</th><th class="dl">レース名</th><th class="dl">産駒</th><th>着順</th><th>距離</th><th class="dr">賞金 万</th></tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (x) => `<tr class="${x.k === 1 ? "win" : ""}">
          <td>${x.d.slice(5)}</td>
          <td>${esc(x.c)}</td>
          <td class="dl">${esc(x.r)}${x.g ? `<span class="g">${esc(x.g)}</span>` : ""}</td>
          <td class="dl"><a href="${jbisUrl(x.i)}" target="_blank" rel="noopener" title="${esc(x.h)}">${nameRuby({ id: x.i, name: x.h })}</a></td>
          <td class="num">${x.k ? x.k + "着" : "—"}</td>
          <td class="num">${x.m ? x.m : "—"}${x.u === "j" ? "（障）" : ""}</td>
          <td class="num">${fmt(x.p, 1)}</td>
        </tr>`
          )
          .join("")}
      </tbody>
    </table>`;
  foot.innerHTML =
    `共 ${rows.length} 場（1着 ${rows.filter((x) => x.k === 1).length}）` +
    ` ・ 合計 <b>${fmt(total, 1)}</b> 万円` +
    (w.from ? ` ・ 区间 ${w.from} ~ ${w.to}` : "");
}

// 点击明细行（链接除外）→ 增减曲线系列
function toggleCurve(id) {
  if (!id) return;
  if (state.curve.has(id)) state.curve.delete(id);
  else {
    if (state.curve.size >= CURVE_MAX) return; // 上限保护
    state.curve.add(id);
  }
  document.querySelectorAll("#rank-table tbody tr, #rank-cards .mb-card").forEach((el) =>
    el.classList.toggle("picked", state.curve.has(el.dataset.sire))
  );
  renderLine();
}

function deltaCls(ch) {
  if (!ch || ch.delta == null) return "delta-na";
  if (ch.delta === 0) return "delta-flat";
  return ch.delta < 0 ? "delta-up" : "delta-down";
}
function deltaTxt(ch) {
  if (!ch || ch.delta == null) return "—";
  if (ch.delta === 0) return "＝";
  return ch.delta < 0 ? `▲${-ch.delta}` : `▼${ch.delta}`;
}
function prizeDeltaTxt(ch) {
  if (!ch || ch.prizeDelta == null) return "—";
  return (ch.prizeDelta > 0 ? "+" : "") + fmt(ch.prizeDelta, 1);
}
// 自算榜四档基准（2026-12-21 定稿）：日=昨日、周=上周一、月=上月1日、年=年初至今；
// 官方榜不是这套口径，文案维持「上一快照」不变
const SELF_PERIOD_BASE = {
  daily: "昨日快照",
  weekly: "上周一快照",
  monthly: "上月1日快照",
  yearly: "年初",
};
// Δ 悬停/触摸解释（PC td 与 MB 卡片共用，title 供 hover/长按/读屏）
function deltaTitle(ch, isSelf) {
  const base = isSelf ? SELF_PERIOD_BASE[state.period] || "基准" : "上一快照";
  if (!ch || ch.delta == null) {
    return isSelf && state.period === "yearly" ? "年度重置，无上年同期对比" : `${base}无数据，暂无对比`;
  }
  if (ch.delta === 0) return `与${base}持平`;
  return ch.delta < 0 ? `较${base}上升 ${-ch.delta} 位` : `较${base}下降 ${ch.delta} 位`;
}
function prizeDeltaTitle(ch, isSelf) {
  const base = isSelf ? SELF_PERIOD_BASE[state.period] || "基准" : "上一快照";
  if (!ch || ch.prizeDelta == null) return `${base}无数据，暂无对比`;
  if (ch.prizeDelta === 0) return `与${base}持平`;
  return `较${base}${ch.prizeDelta > 0 ? "增加" : "减少"} ${fmt(Math.abs(ch.prizeDelta), 1)} 万円`;
}

// 明细切换动效：行级联入场（stagger）—— 每行/卡依次滑入，节奏递进；
// renderTable 已重建 DOM，新节点直接赋 delay 即可，无需 reflow 重触发。
// 只对前 14 行逐行递进，之后统一延迟入场（500 行逐个延时会拖沓）；reduced-motion 直接跳过。
function animateDetailSwap() {
  if (REDUCE_MOTION) return;
  const els = JB.device.isMb()
    ? Array.from($("#rank-cards").children)
    : Array.from($("#rank-table tbody").children);
  els.forEach((el, i) => {
    el.style.animationDelay = Math.min(i * 26, 340) + "ms";
    el.classList.add("row-in");
  });
}

// 期間开关滑动指示条：绝对定位条随选中按钮平移（offsetLeft 相对 .period-switch）
const psEl = $("#period-switch");
const psInd = document.createElement("span");
psInd.className = "ps-indicator";
psEl.appendChild(psInd);
function movePsIndicator(animate = true) {
  const on = psEl.querySelector("button.on");
  if (!on) return;
  if (!animate) psInd.style.transition = "none"; // 首次定位不播滑动，避免加载时从原点飞过去
  psInd.style.width = on.offsetWidth + "px";
  psInd.style.transform = `translateX(${on.offsetLeft}px)`;
  if (!animate) requestAnimationFrame(() => (psInd.style.transition = ""));
}
movePsIndicator(false);
window.addEventListener("resize", movePsIndicator);

document.querySelectorAll("#period-switch button").forEach((b) => {
  b.onclick = () => {
    state.period = b.dataset.p;
    document.querySelectorAll("#period-switch button").forEach((x) => x.classList.toggle("on", x === b));
    movePsIndicator();
    renderTable();
    animateDetailSwap();
    renderLine(); // x 轴粒度跟随期间
  };
});

document.querySelector("#rank-table tbody").addEventListener("click", (e) => {
  if (e.target.closest("a")) return; // 点名字/代表産駒 → 跳转 JBIS
  // Δ賞金 单元格：自算榜可点开该期间的赏金明细（优先于加曲线，避免误触）
  const drill = e.target.closest("td[data-drill]");
  if (drill) {
    openDrill(drill.dataset.drill);
    return;
  }
  const tr = e.target.closest("tr[data-sire]");
  if (tr) toggleCurve(tr.dataset.sire);
});

// MB 卡片同语义：点卡片主体加/减曲线，点链接（名字/代表産駒）跳 JBIS 不冒泡
$("#rank-cards").addEventListener("click", (e) => {
  if (e.target.closest("a")) return;
  const card = e.target.closest(".mb-card[data-sire]");
  if (card && card.dataset.sire) toggleCurve(card.dataset.sire);
});

$("#table-more").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const L = state.latest;
  const wrap = document.querySelector(".table-wrap");
  if (JB.device.isMb()) {
    if (b.id === "btn-expand") {
      state.mbShown = Math.min(state.mbShown + MB_PAGE, L.rows.length);
      renderCards(L, true); // 增量追加，不整表重建
      renderMore();
    } else {
      state.mbShown = MB_PAGE;
      state.mbPrev = 0;
      renderCards(L, false);
      renderMore();
      wrap.scrollTop = 0;
    }
  } else {
    state.expanded = b.id === "btn-expand";
    renderTable();
    if (!state.expanded) wrap.scrollTop = 0;
  }
});

$("#chart-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.dataset.c === state.chartTab) return;
  state.chartTab = b.dataset.c;
  applyChartTab();
});

main().catch((e) => {
  $("#meta").textContent = "加载失败：" + e.message;
  console.error(e);
});
