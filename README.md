# JBIS-Sire-Rank-History

JBIS 种马排名（リーディングサイアー）每日历史记录。

记录 JBIS 排名（jbis.or.jp）5 类种马榜单的每日快照（全量收录），以纯文件（JSON）存储，可部署到 GitHub Pages 静态站点，回放排名变化（日/周/月/年：升/降/新登场/跌出榜）。

- **设计方案**：[docs/DESIGN.md](docs/DESIGN.md)（类型定义、数据契约、采集流程、GitHub Actions 调度与部署、图表方案）
- **数据**：`data/`（每日快照，随采集自动更新）
- **自算数据**：`data-self/`（中央 2歳 的芝/ダート × 牡/牝 拆分，由 `src/self/` 独立管道产出，见 DESIGN §14）；
  站点上直接接管「中央 サラ系 2歳」tab（版式与其它官方榜一致，多出 場 / 性 两行筛选；无自算快照时该 tab 回落官方数据）
- **图表**：`site/vendor/echarts.min.js`（ECharts 5.6.1，本地自托管，Apache-2.0）
- **实现语言**：Node.js（零依赖，内置 `fetch`）

## 快速开始

```bash
npm start        # 采集当日快照 → 构建站点 → 启动 http://127.0.0.1:9092/ 并打开浏览器
npm run collect  # 仅采集（写入 data/）
npm run self     # 自算管道（写入 data-self/，中央 2歳 × 芝/ダート × 牡/牝）
npm run build    # 仅构建（生成 _site/）
npm run serve    # 仅启动本地服务（端口固定 9092；--no-open 不弹浏览器）
```

> 端口 / 服务根 / 绑址单源 = 项目根 **`serve.config.json`**（本站 9092）。四兄弟站约定
> yunji-web 9090 / kzn-web 9091 / 本站 9092 / racing-calendar 9093；端口被占用时**直接报错退出，不自动顺延**
> （宿主站「云迹」按固定端口跨站引用本站产物，顺延即静默失配）。

## 自动运行与在线访问（GitHub）

推送到 GitHub 后无需本地参与：

- **自动更新数据**：`.github/workflows/collect.yml` 每日 11:30（北京时间，= 12:30 JST，晚于 JBIS 当日集计更新）定时采集 → 构建 → 将新快照提交回仓库 → 发布 Pages；也可在 Actions 页面手动触发（Run workflow）
- **在线访问**：仓库 Settings → Pages → Source 选 **GitHub Actions**（一次性设置），之后访问 `https://hinotoyk.github.io/jbis-sire-rank-history/`
- 补采历史年度（仅年度榜）：`node src/collect.js 2025` 本地执行后推送
