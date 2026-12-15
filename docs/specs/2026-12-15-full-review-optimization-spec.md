# SPEC：TapLedger 全项目审查与优化路线

日期：2026-12-15
基线：`main@acd6bca`（app v0.12.10 / server v0.5.12；用户 NAS 已升级到 0.5.12）
状态：审查完成，方案待排期（未改代码）

## 0. 结论摘要

项目整体基础不错：严格 TypeScript（无 `any`）、服务端 JWT fail-fast/限流/管理员令牌定值比较/每日热备份、发布门禁齐全、SPEC 文化完整。但经过 0.12.2→0.12.10 这轮连续修复，暴露出几类**系统性**问题，优先级如下：

| 优先级 | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P0 | 服务端依赖存在已知漏洞 | `npm audit`：4 条（proxy-addr critical、body-parser high、zod high、qs moderate） | 公网反代暴露面，高危 DoS/IP 伪造 |
| P0 | 同步“黑盒”：后台失败无提示、无待上传数、无刷新入口 | `App.tsx syncInBackground` 静默吞错；SyncScreen 只有上次同步时间；全局无 `RefreshControl` | 用户反复误判“没同步/没触发”，排查成本高 |
| P0 | 首次全量 dirty 推送不分批 | `collectPushChanges` 一次取全部 `local_dirty=1`；服务端 body 10MB；push 超时 30s | 账本变大后首轮补推可能 413/超时，用户只看到失败 |
| P1 | App 服务端版本提示阈值仍停在 0.5.10，缺兼容矩阵 | `SyncScreen.tsx:735` 仅比较 `0.5.10`（NAS 已升级到 0.5.12） | 其他 0.5.10/0.5.11 用户看不到发生实例守卫/作者不抬版本未生效的提示 |
| P1 | 依赖版本漂移 | `expo install --check` 报 7 个包不匹配（expo、expo-constants 57 vs 56、expo-sqlite、expo-sharing、expo-splash-screen、expo-file-system、eslint-config-expo） | 运行时兼容性与后续升级风险 |
| P1 | 服务端自测不在发版门禁里 | `docker-push.ps1` 只跑 typecheck/build/冒烟；`selftest_ledger.ps1` 靠人工 | 守卫/同步回归只能靠用户发现 |
| P1 | 发生实例守卫对“旧模板+规则已改”仍有绕过口 | 0.5.12 只按当前规则内容匹配模板；旧客户端推旧模板不匹配时按普通编辑处理 | 规则改金额后，旧设备补生成可能覆盖编辑 |
| P1 | 数据库迁移是散落的 `ensureColumn`/`hasColumn` | `ledgerDB.ts` 多处一次性迁移与 `hadLocalDirty` 判断，顺序敏感 | 以后再加列/改主键容易漏迁或半迁 |
| P2 | 内容冲突仍依赖客户端时钟（LWW） | `updated_at` 来自设备时间；dirty 只解决“推不推”，不解决“谁赢” | 跨设备并发编辑仍可能按错误时钟丢失 |
| P2 | 工坊镜像策略/并发发布脆弱 | 校验脚本硬性要求 ghfast.top，但该节点当前全超时；并发发布会 `sites_preview_changed` | 站点保留死节点，发布互相打断 |
| P2 | 大文件与可维护性 | `ledgerDB.ts` 1245 行、`syncEngine.ts` 725 行、`StatsScreen.tsx` 1305 行、`LedgerScreen.tsx` 853 行 | 审查与后续改动风险高 |
| P2 | 安全/隐私细节 | `app.use(cors())` 全开；允许配置 `http://` 无提示；迁移先于当日备份 | 公网自托管场景的纵深不足 |

## 1. 审查范围与方法

- 通读：`App.tsx`、`src/sync/*`、`src/database/ledgerDB.ts`、主要屏、`server/src/*`、`scripts/*`、`server/scripts/*`、最近 15 条提交与 5 份 SPEC。
- 依赖：`npm audit --registry=https://registry.npmjs.org`（client/server）；`npx expo install --check`；`npm outdated`。
- 结构：文件行数、测试文件、TODO/any/console 扫描、同步触发与 UI 提示路径核对。
- 未做：真机/模拟器运行验证（本轮只读审查 + 静态/命令证据）。

## 2. P0：建议下一轮立即处理

### P0-2 服务端依赖漏洞

- **证据**：`npm audit`（server）4 条：
  - `proxy-addr`（critical，IPv4-mapped IPv6 信任子网 IP 伪造）→ 修 Express 传递依赖；
  - `body-parser`（high，压缩请求尾部字节 DoS）；
  - `qs`（moderate，数组上限绕过/DoS）；
  - `zod`（high，超大约束集合内存耗尽；修复需 3.x→4.6.7 大版本）。
- **优化**：
  1. 先 `npm audit fix` 修前三者（不破坏 API），跑 typecheck/build/smoke/selftest 后发布 server 0.5.13。
  2. 单独评估 zod 4 迁移（`safeParse`/error.issues/默认值行为差异），配套把 `selftest_ledger.ps1` 纳入自动化，迁移验证通过后再发。
  3. 发布脚本增加 `npm audit --omit=dev` 的**告警**（critical/high 打印，不直接阻断，避免镜像源不可用卡发布）。
- **验收**：`npm audit --omit=dev` 无 critical/high；接口自测通过。

### P0-3 同步可观测性与刷新入口

- **现状**：`App.tsx` 的 `syncInBackground` 静默吞错；后台同步失败时用户没有任何提示；SyncScreen 只显示「上次同步时间」；三个主页面都没有下拉刷新。用户这轮多次无法判断“到底同步没有”。
- **优化**：
  1. `SyncResult` 落库/落设置：`last_sync_error`、`last_sync_count`（上传/下载）、`pending_push_count`（本地 dirty 行数）。
  2. SyncScreen 显示：待上传条数、上次同步结果（成功条数 / 失败原因），失败时用醒目样式；成功则清空错误。
  3. 手动同步/切账本/登录 等已有 toast 保持不变；**明细页**加 `RefreshControl` 或显式“同步并刷新”，用于成员端快速拉取。
  4. 连点/并发保护复用 `isSyncing()`。
- **验收**：断开服务器后记账 → SyncScreen 显示待上传 N 条与失败原因；恢复后自动同步归零；成员端下拉/点击能立即拉取。

### P0-4 推送分批与 10MB/超时保护

- **现状**：`collectPushChanges` 一次返回全部 dirty 行；服务端 `express.json({ limit: '10mb' })`；`apiSyncPush` 30s。0.12.9 升级首轮会把全部存量标脏补推，账本变大后可能 413/超时。
- **优化**：
  1. 推送按批（建议 200 行/批或按序列化大小 ~1MB）拆分，逐批 `apiSyncPush` 并逐批清 dirty；失败时保留未推批次，下一轮继续。
  2. 处理 413/超时：明确提示“待上传数据过大/超时”，不静默；重试有上限/退避。
  3. 服务端可选放宽 body limit 或接受分批（无需改协议）。
- **验收**：构造 2000+ 条 dirty 记录可完整推送；中途断网后重试不丢不重复。

## 3. P1：随后一个迭代处理

### P1-1 Expo 依赖对齐

- `npx expo install --check` 报告：expo 56.0.19→~56.0.24、expo-constants 57.0.11→~56.0.27（跨大版本不匹配）、expo-file-system、expo-sharing、expo-splash-screen、expo-sqlite、eslint-config-expo。
- 方案：单独分支执行 `npx expo install --fix`，升级后跑 tsc/vitest/eslint/prettier + release 构建 + 真机冒烟（启动、SQLite、文件导出/备份、分享）。客户端 `npm audit` 的 22 条（ws/zod via Expo CLI）先做依赖树 triage，区分运行时/CLI，再决定是否升级 expo 工具链。

### P1-2 自动化服务端自测与同步回归

- 把 `selftest_ledger.ps1` 做成可一键启动临时 DATA_DIR → 跑脚本 → 清理的包装（或 Node 版集成测试），并挂进 `docker-push.ps1` 与 `release-app.ps1` 前置门禁（或至少 docker-push 必须跑）。
- 客户端补：`local_dirty` 推送行为（SQL 含 `local_dirty=1`、push 后清 dirty、并发新编辑不被误清）、迁移 `hadLocalDirty`、服务端守卫模板匹配的纯函数单测。
- 目标：最近几类回归（seq 游标、发生实例、watermark、dirty）都能在发布前被自动化拦住。

### P1-3 发生实例守卫加固（旧模板 + 规则已改）

- 现状：守卫用“当前规则内容”判断模板；若规则改过金额/备注，旧客户端推来的旧模板不匹配，会被当成真实编辑按 LWW 接受。
- 方案：结合 `manualEdit` 标记——**存在同 uuid 行时，非规则创建者（record 作者）且未带 `manualEdit=1` 的更新一律拒绝**；新客户端真实编辑已带 `manualEdit=1`，删除带 `deleted=1` 正常放行。这样不依赖模板内容与当前规则一致。
- 验收：修改规则金额后模拟旧客户端推旧模板，仍被忽略；新客户端带 manualEdit 的同值编辑生效。

### P1-4 版本化数据库迁移

- 客户端/服务端目前都是散落的 `hasColumn`/`ensureColumn` 一次性判断；建议引入 `PRAGMA user_version`（或 `schema_migrations` 表），按版本号顺序执行迁移，替代散落判断。
- 服务端迁移前先触发一次 `backup()`（即使当天已备份也可只做一次“升级前备份”）。
- 验收：旧库升级路径有测试；重复启动幂等；迁移失败可回滚/有备份。

### P1-5 工坊镜像与发布并发

- `verify-site.mjs` 现在硬性要求保留 `gh-proxy.com + ghfast.top`，但 `ghfast.top` 当前全超时；站点只能带着死节点发布。
- 方案：换一个实测可用的第二节点（或把“必需节点”改为配置项，允许单节点 + GitHub 原链），更新 app.js 兜底列表与 `mirrorCheckedAt`；发布前跑全量 verify（不能用 `--skip-links` 长期替代）。
- 并发：两个发布任务同时改 `site-data.js`/descriptor 会导致 `sites_preview_changed` 与覆盖刚写入的条目（ghfast.top 被反复加回）；建议站点发布加锁或串行队列，并在发布前重读合并。

### P1-6 服务端版本提示阈值与兼容矩阵（原 P0-1，NAS 已升级后降级）

- **现状**：用户 NAS 已升级到 server 0.5.12（2026-12-15 确认），版本脱节问题已解除；但 App 的旧版本提示阈值仍是 `0.5.10`（`SyncScreen.tsx:735`），服务端在 0.5.10/0.5.11 时不会提示 0.5.12 才有的发生实例守卫能力，仓库也没有 App ↔ Server 兼容矩阵。
- **优化**：
  1. 把“最低服务端版本”抽成常量（按功能：seq 游标 0.5.10、occurrence guard 0.5.12），SyncScreen 低于 0.5.12 时明确提示“周期流水保护/同步修复可能未生效”。
  2. 在 README/CHANGELOG/工坊条目中维护 **App ↔ Server 兼容矩阵**（app 0.12.10 配合 server 0.5.12 为完整修复；0.5.10 仅基础可用）。
  3. 发布检查清单：server 镜像推送 → NAS 升级确认（health 版本）→ 再验收 App 新特性。
- **验收**：服务端 0.5.10/0.5.11 时 SyncScreen 显示明确升级提示；0.5.12 时消失；矩阵文档可查。

## 4. P2：长期演进 / 维护性

1. **内容冲突模型**：dirty 只解决“推不推”，内容胜负仍是客户端 `updated_at` 的 LWW。长期可引入服务端单调 `rev`/HLC 或按字段 LWW，至少把已知局限写进文档；当前已有发生实例守卫兜住周期模板。
2. **首次全量拉取/补推分页**：pull 一次返回全部历史，30s 超时固定；大账本可加 `limit/hasMore` 游标分页。
3. **APK 体积与构建时间**：78.4MB 单包含多 ABI；评估 ABI split/App Bundle、R8 资源压缩；版本号变更触发全量 CMake 重编约 3 分钟，可评估 Gradle 配置缓存/构建缓存。
4. **拆分大文件**：`ledgerDB.ts`（1245 行）按 records/rules/categories/settings/import 拆模块；`syncEngine.ts` 拆 push/pull/apply；`StatsScreen`/`LedgerScreen` 拆子组件；本地写事务集中封装 dirty/manual 处理，避免新写入漏标。
5. **服务端纵深**：`cors()` 收紧到自托管/移动端不需要的跨域场景（或配置白名单）；客户端对非本地 `http://` 服务器给出明文传输提示；TRUST_PROXY 在部署文档中与 Lucky 场景强关联。
6. **索引与查询**：检查 `ledger_records(ledger_id, deleted, date)` 复合索引、`user_id` 过滤统计查询的执行计划；数据量大后补。
7. **测试与工程**：`tsconfig` 可评估 `noUncheckedIndexedAccess`；组件级测试（RNTL）目前空白；发布脚本增加 `expo install --check` 告警与依赖审计报告。
8. **文档**：README 增加「同步故障自查」；server README 示例版本同步到 0.5.12+；兼容矩阵进 README。

## 5. 已确认做得好的部分（保持）

- 严格 TS、无 `any`；服务端 JWT fail-fast、注册/加入限流、邀请码锁定、ADMIN_TOKEN 定值比较、每日热备份、升级前文档。
- 发布脚本本地门禁完整（vitest/tsc/eslint/prettier/apksigner/gh release/工坊同步），CHANGELOG 与 SPEC 记录细致。
- 0.12.2→0.12.10 的同步修复已形成可验证体系：seq 游标 + 发生实例守卫 + manual_edit + dirty 推送 + 60 项单测 + server selftest。

## 6. 建议排期（待确认）

- **批次 A（P0，建议立即）**：P0-2 依赖漏洞、P0-3 同步可观测与下拉刷新、P0-4 推送分批。
- **批次 B（P1）**：P1-1 Expo 对齐、P1-2 自动化 selftest/回归、P1-3 守卫加固、P1-4 版本化迁移、P1-5 镜像策略、P1-6 服务端版本提示/兼容矩阵。
- **批次 C（P2）**：内容版本模型、分页、体积/构建、拆文件、安全纵深、测试与文档。

## 7. 明确不做 / 需决策

- 不在本轮重写同步协议为 CRDT/操作日志（成本高，现有守卫 + dirty 已覆盖已报问题）。
- 是否把 `ghfast.top` 替换为其他公益节点、或允许单节点，需要结合用户网络实测决定。
- 是否继续支持 `http://` 局域网直连（若支持则只做警告，不强跳 HTTPS）。
- 依赖升级（Expo/Zod 4）需要单独构建与真机验证，不与 P0 修复混在一个发布里。
