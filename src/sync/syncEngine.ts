// 同步引擎：本地优先 + 增量双向同步（LWW）
// 流程：push 本地水位后的变更 → pull 服务端变更 → 本地 upsert（LWW）→ 更新水位
import { DeviceEventEmitter } from 'react-native';
import { LEDGER_EVENTS, SETTING_KEYS } from '../constants';
import { showToast } from '../components/Toast';
import {
  getDB,
  saveSetting,
  getSetting,
  getActiveLedgerId,
  setActiveLedgerId,
  adoptUnassignedRowsIntoLedger,
  clampFutureTimestamps,
} from '../database/ledgerDB';
import { apiSyncPull, apiSyncPush, apiGetLedgers, getSyncConfig, ApiError } from './apiClient';
import { chooseActiveLedger } from './ledgerSelection';
import type {
  LedgerInfo,
  SyncChanges,
  SyncCustomCategoryDTO,
  SyncRecordDTO,
  SyncRecurringDTO,
} from './serverTypes';

export interface SyncResult {
  ok: boolean;
  pushed: number;
  pulled: number;
  /** 因字段超出服务端限制而没能上传的条数（本地已存、家人看不到，需要如实提示） */
  invalid?: number;
  invalidIds?: string[];
  error?: string;
}

let syncing = false;
let syncWaiters: (() => void)[] = [];
let selectionSeq = 0;
let selectionQueue: Promise<void> = Promise.resolve();

export function isSyncing(): boolean {
  return syncing;
}

/** 等待当前同步结束（不轮询）。切账本必须串行，不能在半程切换全局作用域。 */
export async function waitForSync(): Promise<void> {
  if (!syncing) return;
  await new Promise<void>((resolve) => syncWaiters.push(resolve));
}

// 解析当前同步账本 id。未显式选择且已加入家庭 → 家庭；显式选择 → 尊重保存且可访问的账本。
async function resolveActiveLedgerId(baseUrl: string, token: string): Promise<number> {
  const [savedRaw, explicitRaw, userIdRaw] = await Promise.all([
    getSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID),
    getSetting(SETTING_KEYS.SYNC_LEDGER_EXPLICIT),
    getSetting(SETTING_KEYS.SYNC_USER_ID),
  ]);
  const savedId = Number(savedRaw ?? '0') || 0;
  const userId = Number(userIdRaw ?? '0') || 0;
  const explicit = userId > 0 && explicitRaw === String(userId);

  let ledgers: LedgerInfo[];
  try {
    ({ ledgers } = await apiGetLedgers(baseUrl, token));
  } catch (e) {
    // 凭证失效交给主 catch；账本列表临时失败时尊重已保存 ID，离线仍可尝试同步。
    if (e instanceof ApiError && e.status === 401) throw e;
    return savedId;
  }

  const target = chooseActiveLedger(ledgers, savedId, explicit);
  if (target) {
    await saveSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, String(target.id));
    await saveSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_NAME, target.name);
  }

  // 旧版本切账本竞态可能已经推进过家庭 pull 水位却没把数据写进家庭。
  // 每个家庭账本只重置一次 pull 水位，靠 LWW 幂等补拉；不重置 push、不删本地数据。
  for (const family of ledgers.filter((l) => l.type === 'family')) {
    const rescanKey = watermarkKey(SETTING_KEYS.SYNC_FAMILY_PULL_RESCAN, family.id);
    if ((await getSetting(rescanKey)) !== '1') {
      await saveSetting(watermarkKey(SETTING_KEYS.SYNC_LAST_PULL_AT, family.id), '0');
      await saveSetting(rescanKey, '1');
    }
  }

  return target?.id ?? 0;
}

// 手动/加入家庭时统一切换活动账本；内部先等待当前同步结束，避免半程切换。
export async function selectActiveLedger(ledger: LedgerInfo, explicit = true): Promise<void> {
  const task = selectionQueue.then(() => selectActiveLedgerNow(ledger, explicit));
  selectionQueue = task.catch(() => {});
  return task;
}

async function selectActiveLedgerNow(ledger: LedgerInfo, explicit: boolean): Promise<void> {
  const seq = ++selectionSeq;
  const [tokenBefore, userIdRaw] = await Promise.all([
    getSetting(SETTING_KEYS.SYNC_TOKEN),
    getSetting(SETTING_KEYS.SYNC_USER_ID),
  ]);
  const userId = Number(userIdRaw ?? '0') || 0;
  await waitForSync();
  // 等待期间可能已注销、401、或发起了更新的账本选择；旧请求不能把作用域“复活”。
  const [tokenAfter, userIdAfterRaw] = await Promise.all([
    getSetting(SETTING_KEYS.SYNC_TOKEN),
    getSetting(SETTING_KEYS.SYNC_USER_ID),
  ]);
  const userIdAfter = Number(userIdAfterRaw ?? '0') || 0;
  if (seq !== selectionSeq) throw new Error('账本选择已变更，请重试');
  if (!tokenBefore || !tokenAfter || userId <= 0 || userIdAfter !== userId) {
    throw new Error('登录状态已变化，请重新登录');
  }
  await saveSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, String(ledger.id));
  await saveSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_NAME, ledger.name);
  if (explicit) await saveSetting(SETTING_KEYS.SYNC_LEDGER_EXPLICIT, String(userId));
  setActiveLedgerId(ledger.id);
  const { setCustomCategoriesCache } = await import('../database/ledgerDB');
  await setCustomCategoriesCache(ledger.id);
  DeviceEventEmitter.emit(LEDGER_EVENTS.LEDGER_SCOPE_CHANGED);
  DeviceEventEmitter.emit(LEDGER_EVENTS.CATEGORIES_CHANGED);
}

// 每本账本独立水位 key（避免个人/家庭切换后互相污染）
function watermarkKey(base: string, ledgerId: number): string {
  return `${base}.${ledgerId}`;
}

// ===== push：收集本地 updated_at > 水位 的变更 =====

async function collectPushChanges(
  ledgerId: number,
): Promise<{ changes: Partial<SyncChanges>; maxLocalTs: number }> {
  const db = await getDB();

  // v0.12.9：按本地 dirty 标记推送，不再依赖 updated_at 水位。
  // 0.12.7 的保护回推会把水位推到服务器时间，手机时钟稍慢时新记账永远落在水位下、推不上去。
  const records = await db.getAllAsync<SyncRecordDTO & { user_id: number }>(
    `SELECT uuid, user_id as userId, amount, category, type, note, date, timestamp,
            reimbursable, reimbursed, updated_at as updatedAt, deleted, manual_edit as manualEdit
     FROM ledger_records WHERE local_dirty = 1 AND uuid != '' AND ledger_id = ? ORDER BY updated_at ASC`,
    [ledgerId],
  );

  const recurring = await db.getAllAsync<SyncRecurringDTO & { user_id: number }>(
    `SELECT uuid, user_id as userId, name, amount, type, category,
            frequency, day_of_week as dayOfWeek, day_of_month as dayOfMonth, month_of_year as monthOfYear,
            note, enabled, last_generated as lastGenerated, updated_at as updatedAt, deleted
     FROM recurring_rules WHERE local_dirty = 1 AND uuid != '' AND ledger_id = ? ORDER BY updated_at ASC`,
    [ledgerId],
  );

  const customCategories = await db.getAllAsync<SyncCustomCategoryDTO>(
    `SELECT uuid, key, label, emoji, color, type, updated_at as updatedAt, deleted
     FROM custom_categories WHERE local_dirty = 1 AND uuid != '' AND ledger_id = ? ORDER BY updated_at ASC`,
    [ledgerId],
  );

  // 水位推进：本次推送行中的最大 updated_at（保留给时钟善后逻辑使用）
  let maxLocalTs = 0;
  const rows = [...records, ...recurring, ...customCategories];
  for (const r of rows) {
    if (r.updatedAt > maxLocalTs) maxLocalTs = r.updatedAt;
  }

  return {
    changes: { records, recurring, customCategories },
    maxLocalTs,
  };
}

// ===== pull：服务端变更 → 本地 upsert（LWW）=====

// v0.12.3：首次序号全量补拉可能一次带回整本账本。此前整批数据塞在一个事务里，
// 页面查询会排在这个长事务后面，表现为明细/统计/管理页「加载失败」。
// 现在按 200 行一批、每批一个短事务，批间让出事件循环；水位仍只在全部成功后推进，
// 中途失败重试是 LWW 幂等的（已提交批次重复写入会被版本比较挡掉）。
const PULL_APPLY_BATCH_SIZE = 200;

type AppDB = Awaited<ReturnType<typeof getDB>>;

type PullApplyItem =
  | { kind: 'record'; row: SyncRecordDTO }
  | { kind: 'recurring'; row: SyncRecurringDTO }
  | { kind: 'customCategory'; row: SyncCustomCategoryDTO };

interface RulePayload {
  uuid: string;
  amount: number;
  category: string;
  type: string;
  note: string;
  name: string;
}

interface LocalRecordSnapshot {
  id: number;
  updated_at: number;
  amount: number;
  category: string;
  type: string;
  note: string;
  date: string;
  reimbursable: number;
  reimbursed: number;
  deleted: number;
  manual_edit: number;
}

const RULE_RECORD_UUID = /^(.+)@(\d{4}-\d{2}-\d{2})$/;

// 服务端推来的这条流水是否就是「规则原值」（周期自动生成的那份内容）
function isRuleGeneratedPayload(r: SyncRecordDTO, rules: Map<string, RulePayload>): boolean {
  const m = RULE_RECORD_UUID.exec(r.uuid);
  if (!m) return false;
  const rule = rules.get(m[1]);
  if (!rule) return false;
  return (
    r.amount === rule.amount &&
    r.category === rule.category &&
    r.type === rule.type &&
    r.note === (rule.note || rule.name) &&
    r.date === m[2] &&
    r.reimbursable === 0 &&
    r.deleted === 0
  );
}

function localRecordDiffers(local: LocalRecordSnapshot, r: SyncRecordDTO): boolean {
  return (
    local.amount !== r.amount ||
    local.category !== r.category ||
    local.type !== r.type ||
    local.note !== r.note ||
    local.date !== r.date ||
    local.reimbursable !== r.reimbursable ||
    local.reimbursed !== r.reimbursed ||
    local.deleted !== r.deleted
  );
}

async function applyRecordRow(
  db: AppDB,
  r: SyncRecordDTO,
  ledgerId: number,
  localIsFuture: (ts: number) => boolean,
  rules: Map<string, RulePayload>,
  onProtected?: () => void,
): Promise<number> {
  // 查找一律带 ledger_id：uuid 在本地没有唯一约束、也不分账本，
  // 少了这个条件，家庭账本的 pull 会改写个人账本里的同 uuid 行（与服务端同源的问题）
  const local = await db.getFirstAsync<LocalRecordSnapshot>(
    `SELECT id, updated_at, amount, category, type, note, date, reimbursable, reimbursed, deleted, manual_edit
     FROM ledger_records WHERE uuid = ? AND ledger_id = ?`,
    [r.uuid, ledgerId],
  );
  if (!local) {
    await db.runAsync(
      `INSERT INTO ledger_records (amount, category, type, note, date, timestamp, reimbursable, reimbursed, uuid, user_id, updated_at, deleted, local_dirty, ledger_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [
        r.amount,
        r.category,
        r.type,
        r.note,
        r.date,
        r.timestamp,
        r.reimbursable,
        r.reimbursed,
        r.uuid,
        r.userId,
        r.updatedAt,
        r.deleted,
        ledgerId,
      ],
    );
    return 1;
  }
  if (r.updatedAt > local.updated_at || localIsFuture(local.updated_at)) {
    // v0.12.6：本机手动编辑/删除过的周期流水，拒绝被「规则原值」覆盖（无论它来自哪台设备）。
    // 把本地版本顶到服务端之上，下一轮推送会同步回服务器，最终全家一致。
    if (local.manual_edit === 1 && isRuleGeneratedPayload(r, rules) && localRecordDiffers(local, r)) {
      await db.runAsync(
        'UPDATE ledger_records SET updated_at = MAX(?, updated_at + 1), local_dirty = 1 WHERE id = ?',
        [r.updatedAt, local.id],
      );
      onProtected?.();
      return 1;
    }
    await db.runAsync(
      `UPDATE ledger_records SET amount = ?, category = ?, type = ?, note = ?, date = ?, timestamp = ?,
       reimbursable = ?, reimbursed = ?, user_id = ?, updated_at = ?, deleted = ?, local_dirty = 0
       WHERE id = ?`,
      [
        r.amount,
        r.category,
        r.type,
        r.note,
        r.date,
        r.timestamp,
        r.reimbursable,
        r.reimbursed,
        r.userId,
        r.updatedAt,
        r.deleted,
        local.id,
      ],
    );
    return 1;
  }
  return 0;
}

async function applyRecurringRow(
  db: AppDB,
  r: SyncRecurringDTO,
  ledgerId: number,
  localIsFuture: (ts: number) => boolean,
): Promise<number> {
  const local = await db.getFirstAsync<{ id: number; updated_at: number }>(
    'SELECT id, updated_at FROM recurring_rules WHERE uuid = ? AND ledger_id = ?',
    [r.uuid, ledgerId],
  );
  if (!local) {
    await db.runAsync(
      `INSERT INTO recurring_rules (name, amount, type, category, frequency, day_of_week, day_of_month, month_of_year, note, enabled, last_generated, created_at, uuid, user_id, updated_at, deleted, local_dirty, ledger_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [
        r.name,
        r.amount,
        r.type,
        r.category,
        r.frequency,
        r.dayOfWeek,
        r.dayOfMonth,
        r.monthOfYear,
        r.note,
        r.enabled,
        r.lastGenerated,
        Date.now(),
        r.uuid,
        r.userId,
        r.updatedAt,
        r.deleted,
        ledgerId,
      ],
    );
    return 1;
  }
  if (r.updatedAt > local.updated_at || localIsFuture(local.updated_at)) {
    await db.runAsync(
      `UPDATE recurring_rules SET name = ?, amount = ?, type = ?, category = ?,
       frequency = ?, day_of_week = ?, day_of_month = ?, month_of_year = ?, note = ?, enabled = ?,
       last_generated = ?, user_id = ?, updated_at = ?, deleted = ?, local_dirty = 0 WHERE id = ?`,
      [
        r.name,
        r.amount,
        r.type,
        r.category,
        r.frequency,
        r.dayOfWeek,
        r.dayOfMonth,
        r.monthOfYear,
        r.note,
        r.enabled,
        r.lastGenerated,
        r.userId,
        r.updatedAt,
        r.deleted,
        local.id,
      ],
    );
    return 1;
  }
  return 0;
}

async function applyCategoryRow(
  db: AppDB,
  c: SyncCustomCategoryDTO,
  ledgerId: number,
  serverTime: number,
  localIsFuture: (ts: number) => boolean,
): Promise<number> {
  let applied = 0;
  // 主键是 (key, ledger_id)，改名会换主键 → 先按 uuid 清掉同账本里的旧 key 行，
  // 再按 (key, ledger_id) 做 LWW upsert。此前是 ON CONFLICT(key) DO NOTHING：
  // 另一本账本已有同 key 分类时这条会被永久吞掉（本地永远看不到，服务端每轮都还带着它）。
  const renamed = await db.getFirstAsync<{ rowid: number; updated_at: number }>(
    'SELECT rowid, updated_at FROM custom_categories WHERE uuid = ? AND key <> ? AND ledger_id = ?',
    [c.uuid, c.key, ledgerId],
  );
  if (renamed && (c.updatedAt > renamed.updated_at || localIsFuture(renamed.updated_at))) {
    await db.runAsync('DELETE FROM custom_categories WHERE rowid = ?', [renamed.rowid]);
    applied++;
  }
  const res = await db.runAsync(
    `INSERT INTO custom_categories (key, uuid, ledger_id, label, emoji, color, type, created_at, updated_at, deleted, local_dirty)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(key, ledger_id) DO UPDATE SET
       uuid = excluded.uuid, label = excluded.label, emoji = excluded.emoji, color = excluded.color,
       type = excluded.type, updated_at = excluded.updated_at, deleted = excluded.deleted, local_dirty = 0
     WHERE excluded.updated_at > custom_categories.updated_at
        OR custom_categories.updated_at > ?`,
    [
      c.key,
      c.uuid,
      ledgerId,
      c.label,
      c.emoji,
      c.color,
      c.type,
      Date.now(),
      c.updatedAt,
      c.deleted,
      serverTime,
    ],
  );
  if (res.changes > 0) applied++;
  return applied;
}

async function applyPullItem(
  db: AppDB,
  item: PullApplyItem,
  ledgerId: number,
  serverTime: number,
  localIsFuture: (ts: number) => boolean,
  rules: Map<string, RulePayload>,
  onProtected?: () => void,
): Promise<number> {
  try {
    switch (item.kind) {
      case 'record':
        return await applyRecordRow(db, item.row, ledgerId, localIsFuture, rules, onProtected);
      case 'recurring':
        return await applyRecurringRow(db, item.row, ledgerId, localIsFuture);
      case 'customCategory':
        return await applyCategoryRow(db, item.row, ledgerId, serverTime, localIsFuture);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 带上 uuid，便于定位是哪条服务端数据导致本批失败
    throw new Error(`同步数据应用失败（${item.row.uuid}）：${msg}`);
  }
}

async function applyPullChanges(
  changes: SyncChanges,
  serverTime: number,
  ledgerId: number,
): Promise<{ applied: number; protectedEdits: number }> {
  const db = await getDB();
  // v0.11.21：本地时间「跑到服务端时刻之后」说明这台设备时钟超前。
  // 此时本地 updated_at 不可信：它会让 r.updatedAt > local.updated_at 永远为假，
  // 家人的后续编辑被长期忽略；而服务端 push 时其实已把该行钳到服务端时间。
  // 故只要本地时间超前，就接受服务端版本（服务端时间是权威），再由 runSync 统一回落本地时间。
  const localIsFuture = (localTs: number): boolean => localTs > serverTime;
  // 周期规则原值映射：用于识别「服务端推来的这条流水只是规则自动生成的内容」。
  // 包含墓碑规则（规则删了，老设备仍可能按它生成）。
  const ruleRows = await db.getAllAsync<RulePayload>(
    'SELECT uuid, amount, category, type, note, name FROM recurring_rules WHERE ledger_id = ?',
    [ledgerId],
  );
  const rules = new Map(ruleRows.map((rule) => [rule.uuid, rule]));
  const items: PullApplyItem[] = [
    ...changes.records.map((row) => ({ kind: 'record' as const, row })),
    ...changes.recurring.map((row) => ({ kind: 'recurring' as const, row })),
    ...changes.customCategories.map((row) => ({ kind: 'customCategory' as const, row })),
  ];

  let applied = 0;
  let protectedEdits = 0;
  const onProtected = () => {
    protectedEdits++;
  };
  for (let offset = 0; offset < items.length; offset += PULL_APPLY_BATCH_SIZE) {
    const batch = items.slice(offset, offset + PULL_APPLY_BATCH_SIZE);
    await db.withTransactionAsync(async () => {
      for (const item of batch) {
        applied += await applyPullItem(db, item, ledgerId, serverTime, localIsFuture, rules, onProtected);
      }
    });
    if (offset + PULL_APPLY_BATCH_SIZE < items.length) {
      // 让出一帧，让页面查询/渲染能在批次之间执行，避免整轮同步把 UI 卡住
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  return { applied, protectedEdits };
}

// ===== 主入口：执行一轮 push + pull =====

export async function runSync(): Promise<SyncResult> {
  const config = await getSyncConfig();
  if (!config) {
    return { ok: false, pushed: 0, pulled: 0, error: '未配置同步' };
  }
  if (syncing) {
    return { ok: false, pushed: 0, pulled: 0, error: '同步进行中' };
  }
  syncing = true;
  try {
    // --- 确定当前账本 ---
    const ledgerId = await resolveActiveLedgerId(config.baseUrl, config.token);
    if (!ledgerId) {
      return { ok: false, pushed: 0, pulled: 0, error: '未选择账本，请在同步页选择个人/家庭账本' };
    }
    // 解析/切换活动账本后：DB 层读写限定到该账本，并把本地未归属存量一次性认领进来（幂等）
    const previousLedger = getActiveLedgerId();
    setActiveLedgerId(ledgerId);
    if (previousLedger !== ledgerId) {
      const { setCustomCategoriesCache } = await import('../database/ledgerDB');
      await setCustomCategoriesCache(ledgerId);
      DeviceEventEmitter.emit(LEDGER_EVENTS.LEDGER_SCOPE_CHANGED);
      DeviceEventEmitter.emit(LEDGER_EVENTS.CATEGORIES_CHANGED);
    }
    await adoptUnassignedRowsIntoLedger(ledgerId);

    // --- push ---
    const pushKey = watermarkKey(SETTING_KEYS.SYNC_LAST_PUSH_AT, ledgerId);
    // v0.12.9：推送成功后清除本地 dirty；清不掉就留到下一轮重试（幂等）。
    // 只清 updated_at <= 本次推送最大版本的行：push 在途时用户又改了同一行，新版本不能被误清。
    const clearPushedDirty = async (changes: Partial<SyncChanges>, maxTs: number): Promise<void> => {
      const db = await getDB();
      const clearTable = async (table: string, uuids: string[]): Promise<void> => {
        for (let offset = 0; offset < uuids.length; offset += 400) {
          const chunk = uuids.slice(offset, offset + 400);
          if (chunk.length === 0) continue;
          await db.runAsync(
            `UPDATE ${table} SET local_dirty = 0 WHERE ledger_id = ? AND updated_at <= ? AND uuid IN (${chunk
              .map(() => '?')
              .join(',')})`,
            [ledgerId, maxTs, ...chunk],
          );
        }
      };
      await clearTable(
        'ledger_records',
        (changes.records ?? []).map((r) => r.uuid),
      );
      await clearTable(
        'recurring_rules',
        (changes.recurring ?? []).map((r) => r.uuid),
      );
      await clearTable(
        'custom_categories',
        (changes.customCategories ?? []).map((c) => c.uuid),
      );
    };

    const pushLocalChanges = async (): Promise<{
      count: number;
      invalid: number;
      invalidIds?: string[];
    }> => {
      const { changes, maxLocalTs } = await collectPushChanges(ledgerId);
      const count = Object.values(changes).reduce((s, arr) => s + (arr?.length ?? 0), 0);
      if (count === 0) return { count: 0, invalid: 0 };
      const pushRes = await apiSyncPush(config.baseUrl, config.token, changes, ledgerId);
      // 推送已到达服务端（含被 LWW/守卫跳过的行）：清 dirty，避免每轮重发。
      await clearPushedDirty(changes, maxLocalTs);
      // v0.11.8：此前完全不看 push 响应，字段超限被服务端拒收时本地水位照样推进，
      // 那条数据就永远停在「我有、家人没有」且没有任何提示。
      // 水位仍然推进：不推进会让这条每轮同步重发一次、每轮都被拒，同步彻底卡死。
      // 真正的修复是导入/录入入口已按服务端上限归一（见 exportData.SERVER_LIMITS），
      // 这里只把残余的异常如实报给 UI。
      await saveSetting(pushKey, String(maxLocalTs));
      return {
        count,
        invalid: pushRes.invalid ?? 0,
        invalidIds: pushRes.invalidIds,
      };
    };

    const firstPush = await pushLocalChanges();
    let pushed = firstPush.count;
    let invalid = firstPush.invalid;
    const invalidIds: string[] = [...(firstPush.invalidIds ?? [])];

    // --- pull ---
    const pullKey = watermarkKey(SETTING_KEYS.SYNC_LAST_PULL_AT, ledgerId);
    const pullSeqKey = watermarkKey(SETTING_KEYS.SYNC_LAST_PULL_SEQ, ledgerId);
    const [lastPullStr, lastPullSeqStr] = await Promise.all([getSetting(pullKey), getSetting(pullSeqKey)]);
    const lastPullAt = Number(lastPullStr ?? '0') || 0;
    // v0.12.2：首次没有序号水位 → 从 0 全量补拉一次（LWW 幂等），
    // 把历史上因设备时钟偏差/推送竞态漏掉的流水补回来。
    // 老服务端不认 sinceSeq 也不返回 serverSeq，下面自动回落时间戳水位。
    const sinceSeq = Number(lastPullSeqStr ?? '0') || 0;
    const pullRes = await apiSyncPull(config.baseUrl, config.token, lastPullAt, ledgerId, sinceSeq);
    const serverTime = pullRes.serverTime || Date.now();
    const { applied: pulled, protectedEdits } = await applyPullChanges(pullRes.changes, serverTime, ledgerId);
    // 时间戳水位继续维护：服务端被回滚/降级到老版本时仍有可用游标
    await saveSetting(pullKey, String(serverTime));
    // 只有服务端确认支持序号（返回 serverSeq）才推进序号水位；
    // 老服务端的响应没有该字段 → 下次仍发 sinceSeq=0，等升级后自然全量补拉。
    if (typeof pullRes.serverSeq === 'number') {
      await saveSetting(pullSeqKey, String(pullRes.serverSeq));
    }
    await saveSetting(SETTING_KEYS.SYNC_LAST_SYNC_TIME, String(Date.now()));

    // v0.12.6：拉取时发现本机编辑被「规则原值」覆盖，本地版本已顶到服务端之上。
    // 同一轮立刻再推一次，保证服务器尽快拿到用户版本，而不是干等下一次前台/定时同步。
    if (protectedEdits > 0) {
      const retryPush = await pushLocalChanges();
      pushed += retryPush.count;
      invalid += retryPush.invalid;
      if (retryPush.invalidIds) invalidIds.push(...retryPush.invalidIds);
    }

    // v0.11.21：时钟超前设备的「未来时间」善后。
    // ① 本地行 updated_at 回落到服务端时间，避免长期压制家人编辑；
    // ② push 水位若已被未来值顶到前面，回落后这些行才能在下一轮重新推上去；
    //    （否则会出现「同步过一次以后本地新记账永远传不出去」）
    try {
      await clampFutureTimestamps(serverTime, ledgerId);
      const pushKey = watermarkKey(SETTING_KEYS.SYNC_LAST_PUSH_AT, ledgerId);
      const pushMark = Number((await getSetting(pushKey)) ?? '0') || 0;
      if (pushMark > serverTime) {
        // 回落到 serverTime - 1：push 取的是 updated_at > 水位，回落后的行正好等于
        // serverTime，若把水位设成 serverTime 它们会被跳过（下一轮再也传不上去）
        await saveSetting(pushKey, String(serverTime - 1));
      }
    } catch {
      // 善后失败不影响本轮同步结果，下一轮再试
    }

    // 有数据落库 → 通知页面刷新
    if (pulled > 0) {
      const { setCustomCategoriesCache } = await import('../database/ledgerDB');
      // 全局分类缓存只服务“当前查看账本”；同步目标已被用户切走时不要用旧账本覆盖它。
      if (getActiveLedgerId() === ledgerId) await setCustomCategoriesCache(ledgerId);
      DeviceEventEmitter.emit(LEDGER_EVENTS.RECORDED);
    }

    // 刷新家庭成员缓存（成员增减/改名后各端标识同步，v0.5）
    try {
      const { refreshMembersCache } = await import('./memberUtils');
      await refreshMembersCache(config.baseUrl, config.token);
    } catch (e) {
      // 已被移出家庭时 /family/members 会 403；清掉旧家庭缓存，避免个人账本继续显示家人徽章。
      if (e instanceof ApiError && e.status === 403) {
        await Promise.all([
          saveSetting(SETTING_KEYS.SYNC_MEMBERS_JSON, ''),
          saveSetting(SETTING_KEYS.SYNC_FAMILY_NAME, ''),
        ]);
      }
      // 成员缓存失败不影响同步主流程
    }

    return { ok: true, pushed, pulled, invalid, invalidIds: invalidIds.length ? invalidIds : undefined };
  } catch (e) {
    // 凭证失效（401）→ 自动清理登录态并通知 UI，避免同步静默失败、用户却以为仍登录
    // （v0.11.3；服务端 0.5.5 起默认 365 天长效）
    //
    // v0.11.11：把服务端给的**具体原因**原样透出来，并主动弹提示。
    // 三种 401 的处置方式完全不同，此前统一压成「登录已过期，请到同步页重新登录」，
    // 结果「服务端账号不见了」这种要紧的事和「token 到期了，重登就好」长得一模一样：
    //  · 登录已过期，请重新登录      = token 到期，或服务端换过 JWT_SECRET（全员一起掉线通常是这个）
    //  · 登录状态已在其他设备变更     = 有人在别处改了密码（token_version 递增，属预期）
    //  · 用户不存在                 = 服务端账号/数据库不见了（换 DATA_DIR、卷没挂上、从备份回滚）
    if (e instanceof ApiError && e.status === 401) {
      const reason = (e.message || '').trim() || '登录状态失效';
      const accountMissing = reason.includes('用户不存在');
      await Promise.all([
        saveSetting(SETTING_KEYS.SYNC_TOKEN, ''),
        saveSetting(SETTING_KEYS.SYNC_USER_ID, '0'),
        saveSetting(SETTING_KEYS.SYNC_USER_DISPLAY, ''),
        saveSetting(SETTING_KEYS.SYNC_USER_AVATAR, ''),
        saveSetting(SETTING_KEYS.SYNC_FAMILY_NAME, ''),
        saveSetting(SETTING_KEYS.SYNC_MEMBERS_JSON, ''),
        saveSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, '0'),
        saveSetting(SETTING_KEYS.SYNC_ACTIVE_LEDGER_NAME, ''),
      ]);
      setActiveLedgerId(0);
      try {
        const { setCustomCategoriesCache } = await import('../database/ledgerDB');
        await setCustomCategoriesCache(0);
        DeviceEventEmitter.emit(LEDGER_EVENTS.CATEGORIES_CHANGED);
      } catch {
        // 缓存刷新失败不影响登录态清理
      }
      DeviceEventEmitter.emit(LEDGER_EVENTS.AUTH_CHANGED);
      // 后台自动同步这条路径原本没有任何 UI 出口（返回值被 debounce 丢弃），
      // 用户只会发现"不知道什么时候被退出了"。这里补一次明确的提示。
      showToast(
        accountMissing
          ? '⚠️ 服务端查不到此账号（本地账本仍在）。请先检查 NAS 上的数据卷/数据库是否还在，再决定是否重新注册'
          : `登录已失效：${reason}。本地账本仍在，重新登录即可继续同步`,
        'error',
        6000,
      );
      return { ok: false, pushed: 0, pulled: 0, error: reason };
    }
    const msg = e instanceof ApiError ? e.message : '同步失败';
    return { ok: false, pushed: 0, pulled: 0, error: msg };
  } finally {
    syncing = false;
    // 一轮同步结束（无论成败）→ 通知 UI 刷新同步状态与成员缓存（v0.5）
    DeviceEventEmitter.emit(LEDGER_EVENTS.SYNC_DONE);
    const waiters = syncWaiters;
    syncWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

// 登录后归属：本地未记账人的存量（user_id=0）划归当前用户（记账人标记）
// 只处理「尚未归属任何账本」的那批（ledger_id=0，登录后会被 adopt 进当前账本）；
// 不加这个条件时，另一本账本里别人留下的无主记录也会被一起标成我的，报销对账口径就错了。
export async function claimLocalRecordsAsUser(userId: number): Promise<void> {
  const db = await getDB();
  await db.runAsync(
    'UPDATE ledger_records SET user_id = ? WHERE user_id = 0 AND deleted = 0 AND ledger_id = 0',
    [userId],
  );
}

// 墓碑清理：删除 90 天前的墓碑行（启动时调用，避免本地库无限膨胀）
export async function purgeOldTombstones(): Promise<void> {
  const db = await getDB();
  const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
  await db.runAsync('DELETE FROM ledger_records WHERE deleted = 1 AND updated_at < ?', [cutoff]);
  await db.runAsync('DELETE FROM recurring_rules WHERE deleted = 1 AND updated_at < ?', [cutoff]);
  await db.runAsync('DELETE FROM custom_categories WHERE deleted = 1 AND updated_at < ?', [cutoff]);
}
