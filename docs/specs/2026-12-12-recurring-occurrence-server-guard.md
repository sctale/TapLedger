# SPEC：周期流水“发生实例”服务端守卫

日期：2026-12-12
基线：`main@09091a5`（app v0.12.7 / server v0.5.11 仓库版本；用户 NAS 实际仍是 0.5.10）
状态：已实现，随 server 0.5.12 / app 0.12.8 发布（2026-12-12）

## 1. 问题陈述

家庭创建者编辑周期规则自动生成的流水（金额/备注/分类等）后：

- 创建者本机显示已修改，并能保持（0.12.6 的 `manual_edit` 本地保护 + 0.12.7 的同一轮回推）；
- 但家庭成员设备上仍然显示规则原值。

这说明**服务器上最终保存/下发的仍是“规则原值”版本**，成员设备拉取到的就是它。仅靠客户端保护无法解决：服务器是同步的最终裁判，任何一台设备（尤其是旧版本、离线后补生成、或同账号第二台设备）把模板内容推上去，服务端仍会按普通 LWW 接收并覆盖。

## 2. 根因与现状证据

1. 服务端 push 对记录做通用 LWW upsert（`server/src/routes/sync.ts` UPSERTS.records）：只比较 `updated_at`，不区分“模板生成”与“用户编辑”。
2. 周期流水 uuid 是确定性的 `规则uuid@YYYY-MM-DD`，但服务端只拿它做作者纠正（`resolveRecordAuthor`），不把它当“发生实例”做只插入保护。
3. 旧客户端（<0.12.2）会给所有规则代生成；`last_generated` 是设备本地状态、不参与同步，另一台设备/离线设备仍可能补生成同一到期日。
4. 0.12.6/0.12.7 的 `manual_edit` 保护与立即回推只在**编辑设备本地**生效：它能拒绝模板覆盖本机显示并把用户版本推回去，但无法阻止服务端先接受另一台设备推来的模板；也无法强制成员设备立即拉取。
5. 成员设备若长时间不前台/不点同步，也不会主动拉取；但这是展示时机问题，不是数据正确性问题。数据正确性必须由服务端保证。

## 3. 全网红线做法调研

### 3.1 YNAB：已入账的计划交易是独立流水

YNAB 帮助文档明确：编辑“已入账的粗体交易”不会影响未来的 Scheduled Transaction；编辑顶部计划交易才会改变未来实例。也就是说，**一次发生被生成后就是普通流水，后续计划不会回写它**。

- 来源：[Editing and Deleting Scheduled Transactions](https://support.ynab.com/en_us/editing-and-deleting-scheduled-transactions-a-guide-Skru9yNJo.md)

### 3.2 iCalendar / RFC 5545：发生实例例外（RECURRENCE-ID）

iCalendar 用 `RECURRENCE-ID` 标识系列中的某一次发生，可以单独修改/取消该次；后续系列不会覆盖这个“broken-out instance”。这是周期事件领域最成熟的“单次例外”模型。

- 来源：[iCalendar.org 3.8.4.4 Recurrence ID](https://icalendar.org/iCalendar-RFC-5545/3-8-4-4-recurrence-id.html)
- 来源：[CalConnect iTIP Complex Topics](https://devguide.calconnect.org/itip/complex-cases/)

### 3.3 Actual Budget：计划发布后不能被旧规则动作回写

Actual Budget 的调度代码注释直接指出：发布计划交易会运行规则，若规则里残留旧的 `set amount` 动作，会把已发布金额改回旧值；他们通过保持规则动作与计划条件同步来避免。Actual 还用 `schedules_next_date` 维护下一次日期，按日期发布一次。

- 来源：[Actual Budget schedules/app.ts](https://github.com/actualbudget/actual/blob/master/packages/loot-core/src/server/schedules/app.ts)
- 来源：[Actual Budget Schedules 文档](https://actualbudget.org/docs/schedules/)

### 3.4 Firefly III：内容哈希幂等去重

Firefly III 对导入交易做内容哈希查重；同一笔内容不会重复导入，且**用户编辑后哈希不变**，不会被当成新交易再次导入。核心是“同一次发生只落一次”。

- 来源：[Firefly III Duplicate detection](https://docs.firefly-iii.org/references/data-importer/duplicate-detection/)

### 3.5 发生实例表 + 只插入（确定性日期）

公开实现示例：`recurring_occurrences` 用 `(rule_id, occurrence_on)` 唯一键，先 `ON CONFLICT DO NOTHING` 抢占日期，再在同一个数据库事务里写交易；两个 worker 抢同一天也只会产生一条，崩溃整体回滚，重放从 `starts_on` 重算而不是改游标。

- 来源：[recurrence.py（确定性日期 / 一发生一交易）](https://github.com/iam-iftekhar/personal-diary-and-money-manager/blob/master/app/services/recurrence.py)

### 3.6 LWW 的固有缺陷

PouchDB/CouchDB 把冲突显式暴露，默认只能选一个任意赢家；离线优先架构文章指出 LWW 的“时间”不可信：设备时钟可能偏差很大，服务器接收时间只代表到达顺序，离线昨天的编辑可能覆盖在线一小时的编辑。结论是：**对“生成 vs 编辑”这种语义冲突，不能只靠 LWW，必须在服务端加语义守卫。**

- 来源：[PouchDB Conflicts](https://pouchdb.com/guides/conflicts.html)
- 来源：[Offline-First Data & Sync](https://progressivewebapps.com/architecture/offline-first/)

## 4. 方案对比

### 方案 A：只升级所有手机（不升级服务端）

- 所有设备 ≥0.12.7 后不再代生成别人的规则，理论上减少冲突。
- 但旧设备、离线设备、同账号第二设备、重装设备仍可能生成；服务端仍接受模板覆盖。
- **单独不可行**。

### 方案 B：只保留客户端保护（现状 0.12.7）

- 编辑设备本地能保住显示并回推；但服务器仍可能被其它设备的模板覆盖，成员设备看到的仍是模板。
- **不作为最终方案**，作为防御层保留。

### 方案 C：服务端“发生实例守卫”（推荐）

在服务端 push 的 records 处理里，对 `规则uuid@日期` 形式的记录增加语义判断：

1. 若该 uuid 在服务端**已存在**：
   - 若推送内容是**模板原值**（金额/分类/类型/备注/日期与规则自动生成内容一致，`reimbursable=0`，`deleted=0`），**忽略这次内容更新**（保留已有记录），不改变已有内容；
   - 若该模板推送的 `updated_at` 比服务端已有行**更新**（它本来会覆盖编辑），则把已有行的 `updated_at` **推到服务端当前时间**并分配新的 `sync_seq`（**只动版本、不动内容**）。这样持有模板的旧设备下次拉取时，会因为服务端版本更新而接受编辑后的内容，不会继续保留自己那份“更新的模板”；
   - 若推送方显式携带 `manualEdit=1`（新客户端），视为真实编辑，按正常 LWW 应用；
   - 若内容不是模板原值，也视为真实编辑，按正常 LWW 应用；
   - 删除（`deleted=1`）正常应用，避免“删了又复活”。
2. 若该 uuid **不存在**：正常插入（第一次发生），作者按规则创建者落定。
3. 跳过时在响应里返回 `guarded` 计数（可选，用于诊断）；不改变已有行的内容。

**为什么可行**：模板原值是可识别的（规则 + 日期 + 固定字段）；真实编辑要么带 `manualEdit=1`，要么内容与模板不同。这样无论旧设备何时补生成、以多新的时间戳推上来，已存在的发生实例都不会被模板回写；真实编辑仍然正常同步。

### 方案 D：完整发生实例表 + 操作日志/CRDT（长期）

- 新增 `recurring_occurrences(rule_id, occurrence_on)` 唯一键，生成只插入；同步层改为操作日志（生成/编辑/删除）或 CRDT。
- 最健壮，但需要数据库迁移和同步协议大改；本轮不采用，记录为长期演进方向。

## 5. 方案 C 详细设计

### 5.1 服务端（0.5.12）

`server/src/routes/sync.ts`：

- `recordSchema` 增加可选 `manualEdit: z.number().int().min(0).max(1).optional()`（客户端新字段，老客户端没有）。
- 在 records 的 tally 中，upsert 前：

```
if (kind === 'records' && 存在同 uuid 的服务端行) {
  const rule = 查找同 family_id、uuid=前缀 的 recurring；
  const isTemplatePayload =
    rule &&
    data.amount === rule.amount &&
    data.category === rule.category &&
    data.type === rule.type &&
    data.note === (rule.note || rule.name) &&
    data.date === uuid 的 @ 后缀 &&
    data.reimbursable === 0 &&
    data.deleted === 0;
  const manualEdit = raw.manualEdit === 1;
  if (isTemplatePayload && !manualEdit) {
    // 发生实例已存在：模板推送只跳过，不改内容、不推版本
    guarded++;
    return;
  }
}
// 正常 LWW upsert
```

- 不新增数据库列；不迁移老库。
- 规则查找包含已删除规则（老设备仍可能按它生成）。

### 5.2 客户端（0.12.8）

- `collectPushChanges` 的 records SELECT 增加 `manual_edit as manualEdit`；`SyncRecordDTO` 增加可选 `manualEdit`。
- 服务端 schema 接收；老服务端会忽略该字段（Zod 默认 strip），不影响兼容。
- 保留 0.12.6/0.12.7 的本地保护与立即回推。
- 删除/核销的 `manual_edit=1` 也随 push 上传，确保删除/核销不被模板复活。

### 5.3 兼容性

- 新服务端 + 老客户端：模板匹配兜底；老客户端的真实编辑如果恰好等于模板值且无 flag，可能被守卫；概率低，升级客户端后消失。
- 老服务端 + 新客户端：忽略 `manualEdit`，行为同 0.12.7；本地保护仍在。
- 服务端 0.5.11 → 0.5.12 为向后兼容新增，可独立部署；先升服务端、再升 App 也可。

## 6. 用户故事与验收

### US-1：旧成员设备补生成不再覆盖创建者编辑

- Given：创建者在 0.12.7+ 编辑了某到期日流水；成员设备仍是旧版、随后补生成同一天模板并推送（`updated_at` 更新）。
- When：服务端处理该 push。
- Then：服务端忽略模板内容，已有流水保持创建者的编辑；
- And：若模板版本比已有行新，服务端把已有行的版本推到当前时间（内容不变）；成员设备下次 pull 会接受编辑后的金额/内容，不会继续保留自己那份更新的模板。
- And：不产生重复记录、不复活已删除流水。

### US-2：新客户端的真实编辑始终生效

- Given：任何成员在 0.12.8 把流水改成与模板相同的值（或普通值），推送带 `manualEdit=1`。
- Then：服务端按 LWW 应用；其它设备同步后看到该编辑。

### US-3：规则改金额不影响已发生实例

- Given：规则金额从 100 改为 120，已有到期日流水此前被编辑为 80。
- When：任意设备再推该到期日模板。
- Then：已发生的流水保持 80；下一个到期日生成 120。
- And：这是“计划只管未来、发生实例独立”的语义。

### US-4：删除不被模板复活

- Given：用户删除了某到期日流水（墓碑）。
- When：旧设备补生成同 uuid 模板并推送。
- Then：墓碑保持，流水不复活。

### US-5：服务端守卫可观测

- When：一次 push 中模板被跳过。
- Then：push 响应 `guarded` 计数增加（可选日志），便于排查“为什么没覆盖”。

## 7. 实施步骤

1. `server/src/routes/sync.ts`：records 模板守卫 + `manualEdit` schema + `guarded` 计数。
2. `server/src/types.ts` / 客户端 `serverTypes.ts`：DTO 字段。
3. 客户端 `collectPushChanges` 带上 `manualEdit`；本地 `updateRecord/deleteRecord/markAllReimbursed` 已设 `manual_edit=1`。
4. 服务端自测：规则 + 发生实例 + 编辑；旧客户端模板 push（更新 updatedAt）被 ignored；pull 返回编辑；`manualEdit=1` 编辑生效；删除不被复活。
5. 客户端单测：push DTO 字段、模板守卫判定纯函数（可抽到 server 侧测试）。
6. 发布：server 0.5.12 镜像（amd64+arm64）→ NAS `docker compose pull && up -d`；app 0.12.8 → GitHub + 工坊。
7. 真机复测：创建者编辑，成员旧版补生成后同步，两台都显示编辑值。

## 8. 明确不做

- 不重做通用同步协议（不引入 HLC/CRDT/操作日志）。
- 不改个人账本/家庭账本可见性语义。
- 不自动删除任何历史重复记录；如出现历史重复，另行清理。
- 不强制成员设备实时推送；成员设备需前台/手动同步才会拉取。

## 9. 风险与回滚

- 守卫误伤老客户端的“恰好等于模板”的真实编辑：概率低；0.12.8 带 `manualEdit` 后消除。
- 规则金额/备注修改后，旧客户端推来的旧模板可能与当前规则不匹配而绕守卫：已在 0.12.6+ 客户端 uuid 查重 + 服务端守卫双重兜底；极端情况需升级客户端。
- 服务端改动为纯逻辑、无迁移：回滚镜像即可；老客户端/新客户端均兼容。
- 部署顺序建议：先 0.5.12 服务端，再 0.12.8 App；0.12.7 已可配合 0.5.12 使用。

## 10. 调研来源

- YNAB：编辑已入账交易不影响未来计划 — https://support.ynab.com/en_us/editing-and-deleting-scheduled-transactions-a-guide-Skru9yNJo.md
- iCalendar RECURRENCE-ID — https://icalendar.org/iCalendar-RFC-5545/3-8-4-4-recurrence-id.html
- CalConnect iTIP 复杂场景（单次例外）— https://devguide.calconnect.org/itip/complex-cases/
- Actual Budget schedules 实现 — https://github.com/actualbudget/actual/blob/master/packages/loot-core/src/server/schedules/app.ts
- Actual Budget Schedules 文档 — https://actualbudget.org/docs/schedules/
- Firefly III Duplicate detection — https://docs.firefly-iii.org/references/data-importer/duplicate-detection/
- 发生实例表 + ON CONFLICT DO NOTHING — https://github.com/iam-iftekhar/personal-diary-and-money-manager/blob/master/app/services/recurrence.py
- PouchDB Conflicts — https://pouchdb.com/guides/conflicts.html
- Offline-First Data & Sync（LWW 时钟不可信）— https://progressivewebapps.com/architecture/offline-first/

## 11. 实施与验证记录

- [x] server 0.5.12：发生实例守卫 + 模板版本顶高 + `manualEdit` 放行；自测步骤 14 通过
      （模板推 `guarded=1`，编辑金额 2800 保留；真实编辑 3100 生效）
- [x] app 0.12.8：push 携带 `manualEdit`；60 项单测通过
- [x] GitHub Release v0.12.8：资产 `TapLedger-v0.12.8.apk`，sha256 `57fe6481…f58728b`，与本地一致
- [x] server 0.5.12 镜像已推 GHCR（`0.5.12` + `latest`，linux/amd64 + linux/arm64，
      digest `sha256:08cac58e…fc89083`）
- [x] SCTale 工坊线上已切到 0.12.8（当前国内节点仅保留 gh-proxy.com）
- [x] 用户 NAS 已升级到 0.5.12（2026-12-15 确认）
- [ ] 升级后真机复测（创建者编辑 → 成员同步看到新值）
