/* ============================================================
 * horse-names.js —— 跨站马名港译（ruby 注音式）展示层
 * ------------------------------------------------------------
 * 移植自 yunji-web / kzn-web 的 front/public/horse-names.js（母版 yunji-web
 * main@871fd25）。本站没有 yj-cache/YJ_DATA 基础设施，故把算法移植为
 * **自包含模块**：fetch maming-tongyi 马名字典 + localStorage 12h SWR 缓存
 * + fail-closed（字典缺失/加载失败/未命中 → 原文，绝不空白、不造名）。
 *
 * 用途：本站数据里的马名存的是 JBIS 原值（片假名 `キズナ`、英文 `Halo(USA)`）。
 * 本模块在**展示层**命中字典时返回简体港译（sc）：数据文件里的原值一律不动。
 *
 * 与母版的差异（本站的关键优势）：
 *   快照 rows[].sire / repProgeny 带 **JBIS 马匹 id**，而字典每条带 jbis_id
 *   （日马非空）→ **优先按 jbis_id 精确命中**（无重名问题）；
 *   非日马（字典无 jbis_id、片假名表记也不在别名里）→ 本站自采集的
 *   data/horse-en-names.json（id→英文名桥，src/enrich-en-names.js）回退：
 *   ドレフォン(USA) → Drefong(USA) → 泽芳；
 *   名字归一索引仅作无 id 场景（如逐场明细的产驹、旧数据）的回退，
 *   回退路径完整保留母版的两级消歧（出生年 → 国别；无后缀优先 JPN）。
 *
 * 字典：maming-tongyi 发布的 data/cross/horse-names.json（schema cross/horse-names/v1），
 *   每条 = { uid, sc, hk, original, birth_year, jbis_id, origin, aliases[] }。
 *
 * 字典地址单源：本站构建为纯复制（build-site.js 不做任何注入），也没有
 * cross_site 配置链，故单源点定在模块顶部常量 MM_BASE（改地址只动这一处）。
 * 本地联调：URL 带 ?mmdev=1 → 指向本机 maming-tongyi（serve.py 9094，已带 CORS）。
 *
 * 缓存（12h SWR）：localStorage 存 { ts, doc }——
 *   新鲜（<12h）→ 直接用，不发请求；过期 → 先用旧值渲染、后台拉新（SWR）；
 *   无缓存 → 等首次拉取（失败也 resolve，进入 fail-closed 原文态）；
 *   拉取成功 → 原地重建索引并回写缓存。写 localStorage 一律 try/catch
 *   （隐私模式/配额满不影响页面）。
 *
 * 重名处理（名字回退路径，与母版一致）：
 *   同一别名指向多匹马 → 先按国别过滤（名字尾部后缀 (USA)/(IRE)… 经 ORIGIN_MAP
 *   换算成字典 origin；无后缀按 JBIS 惯例优先 JPN），再按出生年精确过滤；
 *   每级唯一命中才采用，否则 null（宁可不出译名，不出错名）。
 *
 * 用法：
 *   JB.horseNames.ready()                  → Promise<boolean>（字典就绪与否；失败也 resolve）
 *   JB.horseNames.hit({id, name, year})    → { sc, hk, birth_year, jbis_id, origin, uid } | null
 *                                            （也兼容母版签名 hit(name, year)）
 *   JB.horseNames.hitById(jbisId)          → 同上 | null
 *   JB.horseNames.cn({id, name, year})     → 译名字符串；未命中 → 原文
 * 归一规则（与 maming 导出 _meta.fold 一致）：NFKC + 小写 + 去空白 / . / ・ / · / •
 * 查询前先剥尾部国别后缀（`サンデーサイレンス(USA)` → `サンデーサイレンス`），
 * 后缀剥离只影响字典查询键，返回的原文仍带后缀。
 * ============================================================ */
window.JB = window.JB || {};
JB.horseNames = (function () {
  "use strict";

  /* 字典地址单源（生产）：maming-tongyi 的 GitHub Pages。 */
  var MM_BASE = "https://hinotoyk.github.io/maming-tongyi/";
  /* 本地联调地址：本站 9092，maming-tongyi 9094（四兄弟站约定，见 src/config.js 注释） */
  var MM_DEV = "http://127.0.0.1:9094/maming-tongyi/";
  var CACHE_KEY = "jb.horseNames.v1";
  var TTL = 12 * 3600 * 1000; /* 12h，与母版 YJ.cache 的 horseNames 条目一致 */

  /* 后缀 JBIS 码 → 字典 origin（ISO 3166-1 alpha-3）。两套码都收：
   * JBIS 惯例（GB/IRE/SAF/GER/NZ/BRZ/ITY/CHI/URU…），
   * 字典 origin 用 ISO（GBR/IRL/ZAF/DEU/NZL/BRA/ITA/CHL/URY…）。 */
  var ORIGIN_MAP = {
    USA:"USA", GBR:"GBR", GB:"GBR", IRL:"IRL", IRE:"IRL", AUS:"AUS",
    FRA:"FRA", FR:"FRA", DEU:"DEU", GER:"DEU",
    ZAF:"ZAF", SAF:"ZAF", NZL:"NZL", NZ:"NZL", HKG:"HKG", HK:"HKG",
    ARG:"ARG", KOR:"KOR", SGP:"SGP", SIN:"SGP", BRA:"BRA", BRZ:"BRA",
    CAN:"CAN", CHL:"CHL", CHI:"CHL", ITA:"ITA", ITY:"ITA", SWE:"SWE",
    TUR:"TUR", PER:"PER", CZE:"CZE", ESP:"ESP", SPA:"ESP", AUT:"AUT",
    HRV:"HRV", CRO:"CRO", DNK:"DNK", DEN:"DEN", HUN:"HUN", SAU:"SAU",
    BEL:"BEL", NLD:"NLD", NED:"NED", MAR:"MAR", POL:"POL", JPN:"JPN",
    MEX:"MEX", URY:"URY", URU:"URY"
  };

  var BY_ID = null;    /* { jbis_id: entry } —— id 精确索引（日马非空，首选） */
  var BY_NAME = null;  /* { folded: [entry...] } —— 名字归一索引（回退，可能一对多） */
  var EN = null;       /* { jbis_id: en } —— 本站 id→英文名桥（data/horse-en-names.json，
                        * 由 src/enrich-en-names.js 采集 JBIS 马匹页 hdg1-search__sub）。
                        * 非日马的片假名表记不在字典别名里（字典只有英文名），
                        * id→英文名→字典 是唯一通路：ドレフォン(USA) → Drefong(USA) → 泽芳 */
  var PROMISE = null;
  var SUFFIX = /\s*\(([A-Z]{2,3})\)$/;   /* 国别后缀：(USA) / (IRE) / (GER) … */

  function fold(s) {
    var t = String(s == null ? "" : s);
    if (t.normalize) t = t.normalize("NFKC");
    return t.toLowerCase().replace(/[\s.\u30FB\u00B7\u2022]/g, "");
  }

  function build(doc) {
    var byId = {};
    var byName = {};
    var horses = (doc && doc.horses) || [];
    for (var i = 0; i < horses.length; i++) {
      var h = horses[i];
      if (!h || !h.sc) continue;
      var entry = {
        sc: h.sc, hk: h.hk || null,
        birth_year: h.birth_year || null,
        jbis_id: h.jbis_id || null,
        origin: h.origin || null, uid: h.uid
      };
      if (h.jbis_id && !byId[h.jbis_id]) byId[h.jbis_id] = entry;
      var aliases = h.aliases || [];
      for (var j = 0; j < aliases.length; j++) {
        var k = fold(aliases[j]);
        if (!k) continue;
        var arr = byName[k] || (byName[k] = []);
        var seen = false;
        for (var m = 0; m < arr.length; m++) { if (arr[m].uid === h.uid) { seen = true; break; } }
        if (!seen) arr.push(entry);
      }
    }
    /* 原地替换引用：SWR 后台刷新完成后，下一次查询即用新图（无需通知调用方） */
    BY_ID = byId;
    BY_NAME = byName;
  }

  function readCache() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var c = JSON.parse(raw);
      return c && c.doc && c.ts ? c : null;
    } catch (e) { return null; }
  }

  function writeCache(doc) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), doc: doc })); }
    catch (e) { /* 隐私模式/配额满：缓存失效可接受，功能不受影响 */ }
  }

  function baseUrl() {
    if (/[?&]mmdev=1/.test(location.search)) return MM_DEV;
    return MM_BASE;
  }

  /* en 桥（同站相对路径，随 data/ 一起发布，几十 KB）：失败只降级掉
   * 「非日马英文名回退」，不影响其余命中路径。独立于字典刷新——
   * ready() 走 localStorage 缓存路径时不会调 refresh()，en 必须单独拉。 */
  var EN_PROMISE = null;
  function loadEn() {
    if (EN_PROMISE) return EN_PROMISE;
    EN_PROMISE = fetch("data/horse-en-names.json").then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (doc) {
      if (doc && doc.horses) {
        var m = {};
        for (var id in doc.horses) {
          if (doc.horses[id] && doc.horses[id].en) m[id] = doc.horses[id].en;
        }
        EN = m;
      }
      return true;
    }).catch(function () { return false; /* 同 fail-closed */ });
    return EN_PROMISE;
  }

  function refresh() {
    var url = baseUrl().replace(/\/?$/, "/") + "data/cross/horse-names.json";
    var p = fetch(url).then(function (r) {
      if (!r.ok) throw new Error(String(r.status));
      return r.json();
    }).then(function (doc) {
      build(doc);
      writeCache(doc);
      return true;
    }).catch(function () {
      return false; /* fail-closed：保持现状（空图/旧图）→ 原文 */
    });
    return Promise.all([p, loadEn()]);
  }

  /* SWR 就绪：有缓存立即用（过期则后台刷新）；无缓存等首次拉取。
   * en 桥无论哪条路径都加载（本地缓存命中时 refresh 不会执行）；
   * en 只有几十 KB 且同站，等待它不影响首屏；字典 SWR 后台刷新不阻塞。 */
  function ready() {
    if (PROMISE) return PROMISE;
    PROMISE = new Promise(function (resolve) {
      var cached = readCache();
      if (cached) {
        build(cached.doc);
        loadEn().then(function () { resolve(true); });
        if (Date.now() - cached.ts >= TTL) refresh(); /* SWR：旧值先行，后台拉新 */
        return;
      }
      refresh().then(resolve); /* 无缓存：等字典 + en 都就位 */
    });
    return PROMISE;
  }

  /* 出生年过滤：arr 里 birth_year === y 的唯一命中才返回，否则 null */
  function byYear(arr, year) {
    if (year == null || year === "") return null;
    var y = parseInt(String(year).slice(0, 4), 10);
    if (y !== y) return null;   /* NaN 即 parseInt 失败则跳过 */
    var m = [];
    for (var i = 0; i < arr.length; i++) if (arr[i].birth_year === y) m.push(arr[i]);
    return m.length === 1 ? m[0] : null;
  }

  /* 信号冲突检测：唯一候选也不许带着矛盾被采用（2026-12-25 用户反馈：
   * ナダル(USA) 2017 唯一候选是字典 au-nadal（AUS 2020），短路直接错配「网坛巨星」）。
   *   国别：查询带后缀码且字典 origin 与之矛盾 → 冲突；
   *   出生年：查询带年份且字典 birth_year 与之矛盾 → 冲突。
   * 只拦「确定的矛盾」，缺信号（origin/birth_year 为 null、查询没带年份）不拦。 */
  function conflict(entry, code, year) {
    if (!entry) return true;
    var target = code ? ORIGIN_MAP[code] : null;
    if (target && entry.origin && entry.origin !== target) return true;
    if (year != null && year !== "") {
      var y = parseInt(String(year).slice(0, 4), 10);
      if (y === y && entry.birth_year != null && entry.birth_year !== y) return true;
    }
    return false;
  }

  /* 国别过滤：origin 与目标一致的候选；无一致者返回 null（调用方回退全量） */
  function byOrigin(arr, target) {
    if (!target) return null;
    var m = [];
    for (var i = 0; i < arr.length; i++) if (arr[i].origin === target) m.push(arr[i]);
    return m.length ? m : null;
  }

  /* 名字回退路径（母版两级消歧）：同名多匹 → 出生年（精确，最强信号）→ 国别（后缀码；
   * 无后缀按 JBIS 惯例优先日本产）。每级唯一命中即采用，但唯一候选先过 conflict()
   * （国别/出生年矛盾即否决，见上）；仍不唯一 → null（原文）。 */
  function hitName(raw, year) {
    if (raw == null || !BY_NAME) return null;
    var s = String(raw);
    var sm = s.match(SUFFIX);           /* 抓后缀国别码（仅查询用，原文不动） */
    var code = sm ? sm[1] : null;
    var arr = BY_NAME[fold(s.replace(SUFFIX, ""))];
    if (!arr || !arr.length) return null;
    if (arr.length === 1) return conflict(arr[0], code, year) ? null : arr[0];
    if (code) {
      var sub = byOrigin(arr, ORIGIN_MAP[code]);
      if (sub) {
        var hitY = byYear(sub, year);
        if (hitY) return hitY;
        if (sub.length === 1 && !conflict(sub[0], code, year)) return sub[0];   /* 国别唯一：后缀即身份信号 */
      }
      return byYear(arr, year);                /* 后缀码认不出/落空 → 只剩年份 */
    }
    var hitY2 = byYear(arr, year);
    if (hitY2) return hitY2;
    var jpn = byOrigin(arr, "JPN");
    return (jpn && jpn.length === 1 && !conflict(jpn[0], code, year)) ? jpn[0] : null;
  }

  /* en 桥：id → 本站英文名 → 字典（英文名自带国别后缀，hitName 内做国别过滤） */
  function hitEn(jbisId, year) {
    if (jbisId == null || !EN) return null;
    var en = EN[String(jbisId)];
    return en ? hitName(en, year) : null;
  }

  /* 主入口：id 精确命中优先（本站数据自带 JBIS 马匹 id，无重名问题），
   * 无 id / id 不在字典 → 名字归一回退（保留两级消歧）→ 仍落空且带 id
   * → en 桥（id→英文名→字典，救非日马的片假名表记，如 ドレフォン(USA)）。
   * 兼容母版签名 hit(name, year)。 */
  function hit(x, year) {
    if (x == null) return null;
    if (typeof x === "string") return hitName(x, year);
    var o = x;
    if (o.id && BY_ID) {
      var byId = BY_ID[String(o.id)];
      if (byId) return byId;                 /* id 精确命中：不理会名字歧义 */
    }
    var byN = hitName(o.name, o.year != null ? o.year : year);
    if (byN) return byN;
    if (o.id != null) return hitEn(o.id, o.year != null ? o.year : year);
    return null;
  }

  function hitById(jbisId) {
    if (jbisId == null) return null;
    if (BY_ID) {
      var byId = BY_ID[String(jbisId)];
      if (byId) return byId;
    }
    return hitEn(jbisId, null);
  }

  function cn(x, year) {
    if (x == null) return "";
    var name = typeof x === "string" ? x : x.name;
    var h = hit(x, year);
    return h ? h.sc : String(name == null ? "" : name);
  }

  return { ready: ready, hit: hit, hitById: hitById, cn: cn, fold: fold };
})();
