// 抓取层：并发 + 全局间隔门 + 重试 + 逐条请求流水（jsonl）
//
// 2026-11-30 实测要点：
// 1) `/horse/*` 会随机返回 403（约 50%，同一 URL 立刻重试多半就过），属 CDN 边节点差异而非 IP 限速；
//    因此对 403 做短退避重试，而不是一撞就长时间封停。
// 2) 403 页面是 6.3KB HTML（200 也可能被塞 HTML），故 CSV 额外校验内容以 `"` 开头。
// 3) 全局并发 3、启动间隔 ~400ms（≈2.5 请求/秒）既快又不至于把 403 率推高。
import fs from "node:fs";
import path from "node:path";

export const UA = "Mozilla/5.0 (compatible; JBIS-Sire-Rank-History/1.2; research use)";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createFetcher({
  logFile,
  intervalMs = 400,
  maxConcurrent = 3,
  retries = 6,
  timeoutMs = 60000,
  banMs = 180000,
}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const stats = { total: 0, ok: 0, err: 0, blocked: 0, bytes: 0, byPurpose: {}, startedAt: Date.now() };
  let seq = 0;
  let inFlight = 0;
  let nextSlot = 0;
  let banUntil = 0;
  let consecutive403 = 0;

  // 自适应节流：按最近 30 次结果的 403 比例自动放大/收回间隔（被封得厉害就慢下来，恢复后再加速）
  const recent = [];
  const note = (okFlag) => { recent.push(okFlag ? 1 : 0); if (recent.length > 30) recent.shift(); };
  function tunedInterval() {
    if (recent.length < 8) return intervalMs;
    const blockRate = 1 - recent.reduce((a, b) => a + b, 0) / recent.length;
    if (blockRate > 0.6) return Math.min(intervalMs * 4, 8000);
    if (blockRate > 0.3) return Math.min(intervalMs * 2, 5000);
    return intervalMs;
  }

  const log = (rec) => fs.appendFileSync(logFile, JSON.stringify(rec) + "\n");

  // 全局门：最多 maxConcurrent 个在飞，且任意两次启动至少间隔 intervalMs
  async function acquire() {
    for (;;) {
      const now = Date.now();
      if (now < banUntil) {
        await sleep(Math.min(banUntil - now, 5000));
        continue;
      }
      if (inFlight < maxConcurrent) {
        const slot = Math.max(now, nextSlot);
        if (slot > now) await sleep(slot - now);
        nextSlot = Math.max(slot, Date.now()) + tunedInterval();
        inFlight++;
        return;
      }
      await sleep(60);
    }
  }
  const release = () => { inFlight--; };

  async function raw(url, purpose, encoding) {
    const n = ++seq;
    stats.total++;
    const key = purpose.split(":")[0];
    stats.byPurpose[key] = (stats.byPurpose[key] || 0) + 1;

    let lastErr;
    let timeouts = 0; // 同一 URL 连续超时次数：JBIS 边节点偶发「不应答」，硬重试 7 次会把一头种马拖成 8 分钟
    for (let attempt = 0; attempt <= retries; attempt++) {
      await acquire();
      const t0 = Date.now();
      let released = false;
      const rel = () => { if (!released) { released = true; release(); } };
      try {
        const ctrl = new AbortController();
        const tm = setTimeout(() => ctrl.abort(), timeoutMs);
        const res = await fetch(url, {
          headers: { "User-Agent": UA, Accept: "*/*" },
          signal: ctrl.signal,
        });
        clearTimeout(tm);
        const buf = Buffer.from(await res.arrayBuffer());
        rel();

        if (res.status === 403) {
          stats.blocked++;
          note(false);
          consecutive403++;
          // 连续 10 次全被拦才判定真限速 → 全局冷却
          if (consecutive403 >= 10) {
            banUntil = Date.now() + banMs;
            consecutive403 = 0;
          }
          log({ seq: n, ts: new Date().toISOString(), purpose, url, status: 403, bytes: buf.length, ms: Date.now() - t0, attempt });
          lastErr = new Error("HTTP 403");
          // 阶梯等待：短封禁（边节点抖动）几秒就过，长封禁靠 20～30s 熬过去
          await sleep([2000, 5000, 10000, 20000, 30000, 30000][Math.min(attempt, 5)]);
          continue;
        }
        if (!res.ok) throw new Error("HTTP " + res.status);
        consecutive403 = 0;
        note(true);

        const text = new TextDecoder(encoding).decode(buf);
        if (encoding === "shift_jis" && !text.trimStart().startsWith('"')) throw new Error("not csv");

        stats.ok++;
        stats.bytes += buf.length;
        log({ seq: n, ts: new Date().toISOString(), purpose, url, status: res.status, bytes: buf.length, ms: Date.now() - t0, attempt });
        return text;
      } catch (e) {
        rel();
        note(false);
        lastErr = e;
        const timedOut = e?.name === "AbortError" || /aborted|timeout/i.test(String(e?.message || e));
        log({ seq: n, ts: new Date().toISOString(), purpose, url, status: "ERR", error: String(e.message || e), ms: Date.now() - t0, attempt });
        // 超时是「对面不应答」，重试同一个 URL 往往还是不应答：
        // 2026-12-11 一头种马被 7 次 × 60s 拖成 8 分钟，整榜累计 147 分钟，
        // 期间 9 头（含官方 #1）全被丢弃。现在同 URL 连续 2 次超时就放弃，
        // 交给上层的「沿用上一日完整值」兜底 —— 尽快失败比慢慢失败安全得多。
        if (timedOut && ++timeouts >= 2) {
          log({ seq: n, ts: new Date().toISOString(), purpose, url, status: "GIVEUP", note: "连续 2 次超时，放弃重试", ms: Date.now() - t0 });
          break;
        }
        if (!timedOut) timeouts = 0;
        if (attempt < retries) await sleep(1500 * 2 ** attempt);
      }
    }
    stats.err++;
    throw lastErr;
  }

  return {
    html: (url, purpose) => raw(url, purpose, "utf-8"),
    // 成绩 CSV 是 Shift_JIS（20 列），必须显式解码，否则日文场地名全乱
    csv: (url, purpose) => raw(url, purpose, "shift_jis"),
    stats,
    elapsed: () => Math.round((Date.now() - stats.startedAt) / 1000),
  };
}
