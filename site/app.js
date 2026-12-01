// 種牡馬ランキング 展示（Apache ECharts 本地自托管）
// 简约清爽版：4 套低彩主题（?theme=mint|mist|ink|sand），默认 mint 薄荷
const $ = (s) => document.querySelector(s);
const MB_PAGE = 30; // MB 端明细分页：默认 30 条，「查看更多」每次增量 +30 追加（PC 保持「展开全部」现状）
const state = { view: "rank", type: null, year: null, surface: "overall", index: null, latest: null, self: null, selfShown: MB_PAGE, selfPrev: 0, selfExpanded: false, period: "daily", expanded: false, limit: 50, mbShown: MB_PAGE, mbPrev: 0, chartTab: "bar" };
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

// 深链：?type=...&year=...（theme 见上）
const qsType = new URLSearchParams(location.search).get("type");
const qsYear = (() => { const y = new URLSearchParams(location.search).get("year"); return y ? parseInt(y, 10) : null; })();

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
  // 自算视图不依赖官方榜数据（state.latest），单独兜底，否则「先自算、再缩到手机」不会重渲染
  if (!state.latest && state.view !== "self") return;
  if (state.view === "self") {
    // 自算视图：只重建 L1（自算 tab 文案随设备）与自身图表，排名区不参与
    state.selfShown = MB_PAGE;
    state.selfPrev = 0;
    renderTabs();
    if (state.self) renderSelf(state.self);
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
  // 深链直达自算视图（?type=self-2yo-central）
  if (index.self?.available && qsType === index.self.id) {
    renderHint();
    return selectSelf();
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
        // 切族时尽量保留当前场地（目标族有该变体才用，否则回落総合）
        const variant = state.surface === "overall" ? null : typeOf(`${t.base}-${state.surface}`);
        selectType(variant ? variant.id : t.id, state.year);
      };
      tabs.appendChild(b);
    }
  }
  // 末尾追加「自算」入口（数据源 data-self/，非 JBIS 官方维度；无自算快照时整项不出现）
  if (state.index.self?.available) {
    const b = document.createElement("button");
    b.textContent = JB.device.isMb() ? "2歳 自算" : "中央 サラ系 2歳（自算：芝/ダ × 牡/牝）";
    b.dataset.self = "1";
    b.title = "自算榜：JBIS 2歳榜未提供的 芝/ダート × 牡/牝 拆分，由产驹成绩聚合";
    b.onclick = () => selectSelf();
    tabs.appendChild(b);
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
  // 自算 tab 的选中态独立于官方榜（两个视图互斥）
  const selfBtn = document.querySelector('#type-tabs button[data-self]');
  if (selfBtn) selfBtn.classList.toggle("on", state.view === "self");
}

// L1（仅 MB 三层导航生效）：切换类别——保持区内当前选择、并尽量保留当前场地
function selectGroup(gid) {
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
  state.type = id;
  state.surface = t.surface || "overall";
  syncTabsOn();
  renderDivSwitch(groupOf(id));
  renderSurfaceSwitch(t);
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
// 自算视图：2歳 × 芝/ダート × 牡/牝（JBIS 2歳榜不提供这两个维度）
// 数据源 derived/self.json（由 src/self/ 产出，口径见 docs/DESIGN.md §14）
// 与官方榜视图互斥：body[data-view] 切换，CSS 控制两套区块显隐
// ============================================================
async function selectSelf() {
  state.view = "self";
  document.body.dataset.view = "self";
  // 自算榜没有 年度/場/区分 三个维度，三行统一收掉
  renderDivSwitch(null);
  for (const sel of ["#year-switch", "#surface-switch"]) {
    const el = $(sel);
    el.classList.remove("show");
    el.innerHTML = "";
  }
  syncTabsOn();
  const usp = new URLSearchParams(location.search);
  usp.set("type", state.index?.self?.id || "self-2yo-central");
  usp.delete("year");
  history.replaceState(null, "", `?${usp.toString()}`);
  try {
    if (!state.self) state.self = await json("derived/self.json");
  } catch (e) {
    $("#meta").textContent = "自算数据未生成：" + e.message;
    return;
  }
  renderSelf(state.self);
}

function renderSelf(s) {
  state.selfShown = MB_PAGE;
  state.selfPrev = 0;
  $("#meta").textContent = `自算 · ${s.date} 更新 ｜ JBIS 2歳榜（中央）${fmt(s.totals?.sires)} 頭`;
  $("#self-note-text").textContent = `${s.name} · 出生年 ${s.birthYear} · ${s.status === "complete" ? "全量完成" : "部分完成（" + s.status + "）"}`;
  $("#self-range").textContent = `全 ${s.rows.length} 頭 · 赏金只计中央 10 場（与官方中央榜同口径）`;

  // 汇总：官方合计 / 自算合计 / 差额 / 障害残差 / 逐匹 0 误差
  const rows = s.rows;
  const sum = (f) => rows.reduce((a, r) => a + (f(r) || 0), 0);
  const central = sum((r) => r.self.prizeCentral);
  const turf = sum((r) => r.self.prizeTurf);
  const dirt = sum((r) => r.self.prizeDirt);
  const jump = central - turf - dirt; // 障害（跳栏）：既非芝也非ダ，非误差
  const off = s.totals?.officialPrize ?? sum((r) => r.official.prizeOverall);
  const exact = s.totals?.exactSires ?? rows.filter((r) => r.diff?.exact).length;
  const stats = [
    { label: "官方中央合计", value: fmt(off, 1), unit: "万円" },
    { label: "自算合计", value: fmt(central, 1), unit: "万円" },
    { label: "差", value: fmt(central - off, 1), unit: "万円" },
    { label: "障害残差", value: fmt(jump, 1), unit: "万円" },
    { label: "逐匹 0 误差", value: `${exact} / ${rows.length}`, unit: "" },
  ];
  $("#self-sum").innerHTML = stats
    .map((x) => `<div><dt>${esc(x.label)}</dt><dd>${esc(x.value)}${x.unit ? `<small>${esc(x.unit)}</small>` : ""}</dd></div>`)
    .join("");
  $("#self-caveats").textContent = (s.caveats || []).join("；");

  renderSelfBar(s);
  renderSelfSex(s);
  renderSelfTable(s);
}

// 自算视图的两张图：同一批 top N，左=芝/ダ堆叠，右=牡/牝堆叠
function selfTop(s) {
  return s.rows.slice(0, isNarrow() ? 10 : 20);
}

function selfBarOption(top, narrow, series, sub) {
  return {
    animation: !REDUCE_MOTION,
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "shadow" },
      backgroundColor: T.tipBg,
      borderColor: T.tipLine,
      textStyle: { color: T.ink, fontSize: 12 },
      formatter: (ps) => {
        const r = top[ps[0].dataIndex];
        const line = (label, v) => `${label}：${fmt(v, 1)} 万円`;
        return `${esc(r.sire.name)}（#${r.selfRank}）<br/>` +
          line("合計", r.self.prizeCentral) + "<br/>" +
          series.map((x, i) => line(x.label, x.raw(r))).join("<br/>") +
          `<br/>官方：${fmt(r.official.prizeOverall, 1)} 万円`;
      },
    },
    grid: { left: narrow ? 112 : 156, right: narrow ? 52 : 56, top: 10, bottom: 30 },
    xAxis: {
      type: "value",
      name: "万円",
      splitNumber: narrow ? 4 : 5,
      nameTextStyle: { color: T.muted, fontSize: 10 },
      axisLabel: { color: T.muted, fontSize: narrow ? 9 : 10 },
      axisLine: { show: false },
      splitLine: { lineStyle: { color: T.split } },
    },
    yAxis: {
      type: "category",
      data: top.map((r) => r.sire.name),
      inverse: true,
      axisLabel: { fontSize: 11.5, color: T.ink, fontFamily: FONT_BODY, width: narrow ? 100 : 148, overflow: "truncate" },
      axisLine: { lineStyle: { color: T.axis } },
      axisTick: { show: false },
    },
    series: series.map((x, i) => ({
      name: x.label,
      type: "bar",
      stack: "p",
      data: top.map(x.raw),
      barMaxWidth: 15,
      itemStyle: { color: x.color, borderRadius: i === series.length - 1 ? [0, 2, 2, 0] : 0 },
      label: i === series.length - 1
        ? { show: true, position: "right", fontSize: 10, color: T.muted, formatter: (p) => fmt(top[p.dataIndex].self.prizeCentral, narrow ? 0 : 1) }
        : undefined,
    })),
  };
}

function renderSelfBar(s) {
  const top = selfTop(s);
  const narrow = isNarrow();
  $("#self-bar-sub").textContent = `Top-${top.length} · 万円 · 障害不计入`;
  const series = [
    { label: "芝", raw: (r) => r.self.prizeTurf, color: T.accent },
    { label: "ダート", raw: (r) => r.self.prizeDirt, color: T.bar2 },
  ];
  chart("chart-self-bar").setOption(selfBarOption(top, narrow, series), true);
}

function renderSelfSex(s) {
  const top = selfTop(s);
  const narrow = isNarrow();
  $("#self-sex-sub").textContent = `Top-${top.length} · 万円 · 中央赏金`;
  const series = [
    { label: "牡", raw: (r) => r.bySex?.牡?.prizeCentral, color: T.accent },
    { label: "牝", raw: (r) => r.bySex?.牝?.prizeCentral, color: T.bar },
  ];
  chart("chart-self-sex").setOption(selfBarOption(top, narrow, series), true);
}

// 明细双路径：PC 表格 / MB 卡片（与官方榜同一套设备判定与样式家族）
function renderSelfTable(s) {
  const mb = JB.device.isMb();
  $("#self-table").hidden = mb;
  $("#self-cards").hidden = !mb;
  if (mb) {
    const shown = Math.min(state.selfShown, s.rows.length);
    $("#self-cards").innerHTML = s.rows.slice(0, shown).map(selfCardHTML).join("");
    state.selfPrev = shown;
  } else {
    const rows = state.selfExpanded ? s.rows : s.rows.slice(0, state.limit);
    $("#self-table tbody").innerHTML = rows.map(selfRowHTML).join("");
  }
  renderSelfMore(s);
}

const jumpOf = (r) => (r.self.prizeCentral || 0) - (r.self.prizeTurf || 0) - (r.self.prizeDirt || 0);

function selfRowHTML(r) {
  const sireLink = r.sire.id
    ? `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener">${esc(r.sire.name)}</a>`
    : esc(r.sire.name);
  const d = r.diff || {};
  const dTxt = d.prize == null ? "—" : d.exact ? "0" : fmt(d.prize, 1);
  return `
    <tr${(r.selfRank ?? r.rank) <= 3 ? ' class="top3"' : ""}>
      <td class="rank">${r.selfRank ?? r.rank}</td>
      <td class="name">${sireLink}</td>
      <td>${fmt(r.self.prizeCentral, 1)}</td>
      <td>${fmt(r.self.prizeTurf, 1)}</td>
      <td>${fmt(r.self.prizeDirt, 1)}</td>
      <td class="c-hide-mb">${fmt(jumpOf(r), 1)}</td>
      <td>${fmt(r.bySex?.牡?.prizeCentral, 1)}</td>
      <td>${fmt(r.bySex?.牝?.prizeCentral, 1)}</td>
      <td class="c-hide-mb">${fmt(r.self.earners)}</td>
      <td class="c-hide-mb">${fmt(r.progeny?.total)}</td>
      <td class="c-hide-mb" title="自算中央赏金 − 官方中央赏金">${dTxt}</td>
    </tr>`;
}

function selfCardHTML(r) {
  const sireLink = r.sire.id
    ? `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener">${esc(r.sire.name)}</a>`
    : esc(r.sire.name);
  return `
    <div class="mb-card${(r.selfRank ?? r.rank) <= 3 ? " top3" : ""}">
      <div class="mb-row1">
        <span class="mb-rank">${r.selfRank ?? r.rank}</span>
        <span class="mb-name">${sireLink}</span>
        <span class="mb-prize-col">
          <span class="mb-prize">${fmt(r.self.prizeCentral, 0)}<small>万円</small></span>
          <span class="mb-gap">芝 ${fmt(r.self.prizeTurf, 0)} / ダ ${fmt(r.self.prizeDirt, 0)}</span>
        </span>
      </div>
      <div class="mb-row2">
        <span class="mb-stat">牡 ${fmt(r.bySex?.牡?.prizeCentral, 0)}</span>
        <span class="mb-stat">牝 ${fmt(r.bySex?.牝?.prizeCentral, 0)}</span>
        <span class="mb-rep">有賞金 ${fmt(r.self.earners)} / 産駒 ${fmt(r.progeny?.total)}</span>
      </div>
    </div>`;
}

function renderSelfMore(s) {
  const el = $("#self-more");
  const mb = JB.device.isMb();
  const shown = mb ? Math.min(state.selfShown, s.rows.length) : (state.selfExpanded ? s.rows.length : state.limit);
  if (shown >= s.rows.length) {
    const collapsible = mb ? s.rows.length > MB_PAGE : state.selfExpanded;
    el.innerHTML = collapsible ? `<button id="self-collapse">收起（显示前 ${mb ? MB_PAGE : state.limit} 名）</button>` : "";
    return;
  }
  el.innerHTML = mb
    ? `<button id="self-expand">更多（${shown}/${s.rows.length}）</button>`
    : `<button id="self-expand">展开全部（共 ${s.rows.length} 名）</button>`;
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
  $("#hero-name").innerHTML = `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener">${esc(r.sire.name)}</a>`;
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
        return `${esc(r.sire.name)}（#${r.rank}）<br/>賞金全般：${fmt(r.prizeOverall, 1)} 万円<br/>賞金重賞：${fmt(r.prizeGraded, 1)} 万円<br/>${gap != null ? `距上一名：${fmtManOku(gap)}円<br/>` : ""}勝利：${fmt(r.wins)} / ${fmt(r.winners)} 頭<br/>重賞：${fmt(r.gradedWins)} / ${fmt(r.gradedWinners)} 頭`;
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
      data: top.map((r) => r.sire.name),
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
  const allDates = L.dates?.length ? L.dates : [L.date];
  const buckets = bucketDates(allDates, state.period);
  const selected = [...state.curve].map((id) => L.rows.find((r) => r.sire.id === id)).filter(Boolean);
  const histories = [];
  for (const r of selected) {
    try { histories.push(await json(`derived/sire-history/${L.board}/${r.sire.id}.json`)); }
    catch { /* 无历史则跳过 */ }
  }
  const series = histories.map((h, i) => {
    const vals = buckets.map((b) => {
      const p = h.history.find((x) => x.date === b.date);
      return p ? p.rank : null;
    });
    return { name: h.sire.name, vals, symbol: CURVE_SYMBOLS[i % CURVE_SYMBOLS.length] };
  });
  state.lineMeta = Object.fromEntries(series.map((s) => [s.name, s.vals]));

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
        const rows = ps
          .map((p) => `${p.marker}${esc(p.seriesName)}：${p.value == null ? "—" : "第 " + p.value + " 名"}`)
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
    const sireLink = r.sire.id
      ? `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener">${esc(r.sire.name)}</a>`
      : esc(r.sire.name);
    const rep = r.repProgeny
      ? r.repProgeny.id
        ? `<a class="sire-link" href="${jbisUrl(r.repProgeny.id)}" target="_blank" rel="noopener">${esc(r.repProgeny.name)}</a>`
        : esc(r.repProgeny.name)
      : "—";
    tr.title = "点击加入/移出排名曲线";
    const aeiCell = hasAeiGraded(L)
      ? `${fmt(r.aeiOverall, 2)} / ${fmt(r.aeiGraded, 2)}`
      : fmt(r.aeiOverall, 2);
    const gap = gapToPrev(L, r);
    tr.innerHTML = `
      <td class="rank">${r.rank}</td>
      <td class="name">${sireLink}</td>
      <td class="num c-rankdelta ${deltaCls(ch)}" title="${deltaTitle(ch)}">${deltaTxt(ch)}</td>
      <td class="num">${fmt(r.starts)} / ${fmt(r.runners)}</td>
      <td class="num">${fmt(r.wins)} / ${fmt(r.winners)}</td>
      <td class="num">${fmt(r.gradedWins)} / ${fmt(r.gradedWinners)}</td>
      <td class="num">${aeiCell}</td>
      <td class="num">${fmt(r.prizeOverall, 1)}</td>
      <td class="num gap" title="${gap != null ? `距上一名 ${fmtManOku(gap)}円` : "ランキング先頭"}">${gap != null ? fmtManOku(gap) : "先頭"}</td>
      <td class="num">${fmt(r.prizeGraded, 1)}</td>
      <td class="num c-prizedelta" title="${prizeDeltaTitle(ch)}">${prizeDeltaTxt(ch)}</td>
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
    ? `<a class="sire-link" href="${jbisUrl(r.sire.id)}" target="_blank" rel="noopener">${esc(r.sire.name)}</a>`
    : esc(r.sire.name);
  const rep = r.repProgeny
    ? r.repProgeny.id
      ? `<a class="sire-link" href="${jbisUrl(r.repProgeny.id)}" target="_blank" rel="noopener">${esc(r.repProgeny.name)}</a>`
      : esc(r.repProgeny.name)
    : "—";
  return `
    <div class="mb-card${r.rank <= 3 ? " top3" : ""}${state.curve.has(r.sire.id) ? " picked" : ""}" data-sire="${r.sire.id || ""}">
      <div class="mb-row1">
        <span class="mb-rank">${r.rank}</span>
        <span class="mb-delta ${deltaCls(ch)}" title="${deltaTitle(ch)}">${deltaTxt(ch)}</span>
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
      </div>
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
// Δ 悬停/触摸解释（PC td 与 MB 卡片共用，title 供 hover/长按/读屏）
function deltaTitle(ch) {
  if (!ch || ch.delta == null) return "上一快照无数据，暂无对比";
  if (ch.delta === 0) return "与上一快照持平";
  return ch.delta < 0 ? `较上一快照上升 ${-ch.delta} 位` : `较上一快照下降 ${ch.delta} 位`;
}
function prizeDeltaTitle(ch) {
  if (!ch || ch.prizeDelta == null) return "上一快照无数据，暂无对比";
  if (ch.prizeDelta === 0) return "与上一快照持平";
  return `较上一快照${ch.prizeDelta > 0 ? "增加" : "减少"} ${fmt(Math.abs(ch.prizeDelta), 1)} 万円`;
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

// 自算明细：同官方榜的「查看更多 / 收起」语义（MB 增量追加，PC 展开全部）
$("#self-more").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || !state.self) return;
  const s = state.self;
  const wrap = $("#self-view .table-wrap");
  if (JB.device.isMb()) {
    if (b.id === "self-expand") {
      state.selfShown = Math.min(state.selfShown + MB_PAGE, s.rows.length);
      const shown = Math.min(state.selfShown, s.rows.length);
      $("#self-cards").insertAdjacentHTML("beforeend", s.rows.slice(state.selfPrev, shown).map(selfCardHTML).join(""));
      state.selfPrev = shown;
      renderSelfMore(s);
    } else {
      state.selfShown = MB_PAGE;
      renderSelfTable(s);
      wrap.scrollTop = 0;
    }
  } else {
    state.selfExpanded = b.id === "self-expand";
    renderSelfTable(s);
    if (!state.selfExpanded) wrap.scrollTop = 0;
  }
});

main().catch((e) => {
  $("#meta").textContent = "加载失败：" + e.message;
  console.error(e);
});
