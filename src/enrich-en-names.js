// 英文名增量采集：跨站马名港译的「JBIS id → 英文名」桥（2026-12-25）
// ------------------------------------------------------------
// 背景：字典（maming-tongyi data/cross/horse-names.json）里非日本产马只有
// 英文名别名、没有片假名别名，而本站榜单显示的是 JBIS 片假名表记
// （`ドレフォン(USA)`）——名字直查必然落空。但本站数据自带 JBIS 马匹 id，
// JBIS 马匹页（/horse/{id}/）的 `hdg1-search__sub` 就是该马的英文名
// （带国别后缀，如 `Sinister Minister(USA)`）→ 抓一次、永久缓存成
// data/horse-en-names.json（id → en），消费端 horse-names.js 用它回退查字典：
// ドレフォン(USA) → Drefong(USA) → 泽芳。
//
// 规则（与 docs/DESIGN.md 的采集礼仪一致）：
//   - 只抓「榜单里带国别后缀且表记含片假名」的马：英文名表记的（Flightline(USA)）
//     名字直查就能命中，无需此桥；纯日马不带后缀，走字典 jbis_id 路径。
//   - 片假名表记已在字典别名里的跳过（客户端名字路径已可命中，省请求）。
//   - 单线程串行，间隔默认 3s（--interval 可调）；fetch 自带指数退避重试。
//   - 增量：已在 map 的不再抓；单匹失败计 _meta.failures，累计 5 次跳过
//     （JBIS 部分马匹页持续 500，如 0001328857 ナダル(USA)，重试无用）。
//   - 每 20 匹落盘一次，中断不丢进度。产出文件随 data/ 入库、随构建发布。
//
// 用法：node src/enrich-en-names.js [--interval 3000] [--limit 0] [--dry-run]
// CI：collect.yml 在 Build site 前跑（增量，日常只有几匹新马）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchHtml } from "./lib/fetch.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DATA_DIR = path.join(ROOT, "data");
const OUT = path.join(DATA_DIR, "horse-en-names.json");
// 字典生产地址（与 site/horse-names.js 的 MM_BASE 同源；只读别名做跳过判定）
const DICT_URL = "https://hinotoyk.github.io/maming-tongyi/data/cross/horse-names.json";

const args = process.argv.slice(2);
const getArg = (k, d) => {
  const i = args.indexOf("--" + k);
  return i >= 0 && i + 1 < args.length ? Number(args[i + 1]) : d;
};
const INTERVAL = getArg("interval", 3000);
const LIMIT = getArg("limit", 0); // 0 = 不限（调试时可 --limit 5）
const DRY = args.includes("--dry-run");
const MAX_TRIES = 5;
const TODAY = new Date().toISOString().slice(0, 10);

const KATA = /[\u30A0-\u30FF]/;
const SUFFIX = /\s*\(([A-Z]{2,3})\)$/;

/* JBIS 页面源码里的 HTML 实体（实测 `New Year&#39;s Day(USA)`）需解码，
 * 否则客户端 fold 后对不上字典别名。 */
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function fold(s) {
  let t = String(s ?? "");
  if (t.normalize) t = t.normalize("NFKC");
  return t.toLowerCase().replace(/[\s.\u30FB\u00B7\u2022]/g, "");
}

// ---- 1. 扫描全部快照，收集「后缀 + 片假名」马匹（id 去重，保最近出现顺序） ----
function collectCandidates() {
  const seen = new Map(); // id -> { id, name, seenAt (最后出现的快照日期) }
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith(".json") || e.name === "horse-en-names.json") continue;
      let d;
      try { d = JSON.parse(fs.readFileSync(p, "utf8")); } catch { continue; }
      if (!Array.isArray(d?.rows)) continue;
      const day = e.name.replace(/\.json$/, "");
      for (const r of d.rows) {
        for (const k of ["sire", "repProgeny"]) {
          const o = r[k];
          if (!o?.id || !o?.name) continue;
          if (!SUFFIX.test(o.name) || !KATA.test(o.name)) continue;
          const prev = seen.get(String(o.id));
          if (!prev || day > prev.day) seen.set(String(o.id), { id: String(o.id), name: o.name, day });
        }
      }
    }
  };
  walk(DATA_DIR);
  return [...seen.values()];
}

// ---- 2. 主流程 ----
const map = fs.existsSync(OUT)
  ? JSON.parse(fs.readFileSync(OUT, "utf8"))
  : { _meta: { schema: "horse-en-names/v1", source: "jbis.or.jp /horse/{id}/ hdg1-search__sub", failures: {} }, horses: {} };
map._meta.failures ||= {};

/* 归一历史条目：早期版本可能把 HTML 实体原样入库（New Year&#39;s Day → New Year's Day）。
 * 幂等：已解码的值不变。 */
{
  let fixed = 0;
  for (const id of Object.keys(map.horses)) {
    const e = map.horses[id];
    if (e?.en && /&(#\d+|#x[0-9a-fA-F]+|[a-z]+);/i.test(e.en)) {
      e.en = decodeEntities(e.en);
      fixed++;
    }
  }
  if (fixed) {
    map._meta.updated = TODAY;
    fs.writeFileSync(OUT, JSON.stringify(map, null, "\t") + "\n");
    console.log(`entity-decode pass: fixed ${fixed} legacy entries`);
  }
}

// 字典别名集（fold 后）——片假名表记已可命中的跳过
let dictFolds = null;
if (!DRY) {
  try {
    const res = await fetch(DICT_URL);
    if (res.ok) {
      const doc = await res.json();
      dictFolds = new Set();
      for (const h of doc.horses || []) for (const a of h.aliases || []) dictFolds.add(fold(a));
      console.log(`dict loaded: ${doc.horses?.length ?? 0} horses`);
    } else {
      console.warn(`dict HTTP ${res.status} → 不做别名跳过（多抓无害）`);
    }
  } catch (e) {
    console.warn(`dict fetch failed (${e.message}) → 不做别名跳过`);
  }
}

const cands = collectCandidates();
const todo = cands.filter((c) => {
  if (map.horses[c.id]) return false;                       // 已有
  const f = map._meta.failures[c.id];
  if (f && f.n >= MAX_TRIES) return false;                  // 失败太多次
  if (dictFolds && dictFolds.has(fold(c.name.replace(SUFFIX, "")))) return false; // 名字路径已可命中
  return true;
});
console.log(`candidates: ${cands.length}, todo: ${todo.length}${DRY ? " (dry-run)" : ""}`);
if (DRY) {
  for (const c of todo) console.log("  would fetch:", c.id, c.name);
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = 0, fail = 0, saved = 0;
const save = () => {
  map._meta.updated = TODAY;
  fs.writeFileSync(OUT, JSON.stringify(map, null, "\t") + "\n");
  saved++;
};
for (let i = 0; i < todo.length; i++) {
  const c = todo[i];
  if (i > 0) await sleep(INTERVAL);
  const url = `https://www.jbis.or.jp/horse/${c.id}/`;
  try {
    const html = await fetchHtml(url);
    const m = html.match(/<span class="hdg1-search__sub">([^<]*)<\/span>/);
    const en = m ? decodeEntities(m[1]).trim() : "";
    if (!en) throw new Error("no hdg1-search__sub on page");
    map.horses[c.id] = { en, name: c.name, at: TODAY };
    delete map._meta.failures[c.id];
    ok++;
    console.log(`ok  ${c.id} ${c.name} → ${en}`);
  } catch (e) {
    fail++;
    const f = (map._meta.failures[c.id] ||= { n: 0, last: "" });
    f.n++; f.last = TODAY;
    console.log(`ERR ${c.id} ${c.name} → ${e.message} (tries=${f.n})`);
  }
  if ((i + 1) % 20 === 0) save();
}
save();
console.log(`done: ok=${ok} fail=${fail} total=${Object.keys(map.horses).length} (saved ${saved}x)`);
