// 快照读写：一份快照同时落「原始 JSON」与「gzip」两份，入库只提交 gz。
//
// 为什么：快照 v3 约 1.7MB/天（periods 占一半，36 个格 × 4 档），一年 600MB+。
// 实测 gzip(level 9) 压到 86KB（20.6 倍），一年约 31MB，仓库不会被撑爆。
// 原始 JSON 仍写本地：排查问题、手改数据、跑 status/summary 都直接可读，成本只有磁盘。
//
// 读路径统一走 readSnapshotFile()：本地有原始 JSON 就读原始，CI（只有 gz）自动解压。
import fs from "node:fs";
import zlib from "node:zlib";

const DATE_RE = /^(\d{4}-\d{2}-\d{2})\.json(\.gz)?$/;

// 某年目录下所有快照日期（.json / .json.gz 都算，同一日期只算一次），升序
export function listSnapshotDates(dir) {
  if (!fs.existsSync(dir)) return [];
  const set = new Set();
  for (const f of fs.readdirSync(dir)) {
    const m = DATE_RE.exec(f);
    if (m) set.add(m[1]);
  }
  return [...set].sort();
}

// 解析出实际存在的文件路径：优先原始 JSON，其次 gz；都没有返回 null
export function snapshotPath(dir, date) {
  const raw = `${dir}/${date}.json`;
  if (fs.existsSync(raw)) return raw;
  const gz = `${raw}.gz`;
  if (fs.existsSync(gz)) return gz;
  return null;
}

// 读快照：按扩展名决定是否解压
export function readSnapshotFile(file) {
  if (!file) return null;
  const buf = fs.readFileSync(file);
  const text = file.endsWith(".gz") ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return JSON.parse(text);
}

export function readSnapshot(dir, date) {
  return readSnapshotFile(snapshotPath(dir, date));
}

// 写快照：原始 JSON + gz 一起写。gz 用确定性参数（Node 的 gzip 头部 mtime 恒为 0），
// 同样内容重复写不会产生不同字节，避免 git 出现无意义的改动。
export function writeSnapshot(file, obj) {
  const text = JSON.stringify(obj);
  fs.writeFileSync(file, text);
  fs.writeFileSync(`${file}.gz`, zlib.gzipSync(Buffer.from(text, "utf8"), { level: 9 }));
  return { raw: text.length, gz: fs.statSync(`${file}.gz`).size };
}
