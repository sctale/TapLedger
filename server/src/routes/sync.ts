import { Router } from 'express';
import { z } from 'zod';
import { db, currentSyncSeq, nextSyncSeq } from '../db';
import { requireAuth, canAccessLedger } from '../auth';
import type { SyncChanges } from '../types';

const router = Router();
router.use(requireAuth);

// ===== 校验 schema =====
const uuidSchema = z.string().min(8).max(64);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const typeSchema = z.enum(['expense', 'income']);

const recordSchema = z.object({
  uuid: uuidSchema,
  amount: z.number().positive(),
  category: z.string().min(1).max(40),
  type: typeSchema,
  note: z.string().max(60).default(''),
  date: dateSchema,
  timestamp: z.number().int().nonnegative(),
  reimbursable: z.number().int().min(0).max(1).default(0),
  reimbursed: z.number().int().min(0).max(1).default(0),
  updatedAt: z.number().int().nonnegative(),
  deleted: z.number().int().min(0).max(1).default(0),
  // v0.5.12：新客户端标记“用户手动编辑/删除/核销过”，用于放行与模板同值的真实编辑
  manualEdit: z.number().int().min(0).max(1).optional(),
});

const recurringSchema = z.object({
  uuid: uuidSchema,
  name: z.string().min(1).max(20),
  amount: z.number().positive(),
  type: typeSchema,
  category: z.string().min(1).max(40),
  frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  dayOfWeek: z.number().int().min(0).max(6).default(0),
  dayOfMonth: z.number().int().min(1).max(31).default(1),
  monthOfYear: z.number().int().min(1).max(12).default(1),
  note: z.string().max(60).default(''),
  enabled: z.number().int().min(0).max(1).default(1),
  lastGenerated: z.string().max(10).default(''),
  updatedAt: z.number().int().nonnegative(),
  deleted: z.number().int().min(0).max(1).default(0),
});

const customCategorySchema = z.object({
  uuid: uuidSchema,
  key: z.string().min(1).max(60),
  label: z.string().min(1).max(12),
  emoji: z.string().max(8).default('📌'),
  color: z.string().max(16).default('#90A4AE'),
  type: typeSchema,
  updatedAt: z.number().int().nonnegative(),
  deleted: z.number().int().min(0).max(1).default(0),
});

const pullSchema = z.object({
  since: z.number().int().nonnegative().default(0),
  // v0.5.10：新客户端带序号游标；老客户端不带，走原时间戳模式
  sinceSeq: z.number().int().nonnegative().optional(),
  ledgerId: z.number().int().positive(),
});

// 周期流水 uuid 约定：`规则 uuid@YYYY-MM-DD`（客户端 runRecurringCheck 生成）。
// 用于把这类流水的记账人强制归到规则创建者，兜住还在跑老版本、会代生成流水的设备；
// v0.5.12 起还用它识别「规则原值」，阻止模板覆盖已存在的发生实例。
const RULE_RECORD_UUID = /^(.+)@(\d{4}-\d{2}-\d{2})$/;

interface RuleTemplateRow {
  ownerId: number;
  amount: number;
  category: string;
  type: string;
  note: string;
  name: string;
}

const findRuleTemplate = db.prepare(
  'SELECT user_id as ownerId, amount, category, type, note, name FROM recurring WHERE uuid = ? AND family_id = ?',
);
const findRecordFamilyAndVersion = db.prepare(
  'SELECT family_id as familyId, updated_at as updatedAt FROM records WHERE uuid = ?',
);
const touchRecordVersion = db.prepare('UPDATE records SET updated_at = ?, sync_seq = ? WHERE uuid = ?');

// 判断一条推送是否就是「规则原值」：金额/分类/类型/备注/日期全部与规则自动生成内容一致。
function isTemplatePayload(
  data: {
    amount: number;
    category: string;
    type: string;
    note: string;
    date: string;
    reimbursable: number;
    deleted: number;
  },
  rule: RuleTemplateRow,
  dueDate: string,
): boolean {
  return (
    data.amount === rule.amount &&
    data.category === rule.category &&
    data.type === rule.type &&
    data.note === (rule.note || rule.name) &&
    data.date === dueDate &&
    data.reimbursable === 0 &&
    data.deleted === 0
  );
}

// ===== 通用 LWW upsert（仅当传入 updated_at 更新时覆盖）=====
//
// 两条不变量（v0.5.6 安全审查修复）：
// 1. WHERE 带上 family_id = @familyId：uuid 是全局主键，缺这条守卫时
//    任何登录用户只要知道（或撞上）别人账本的 uuid，就能把字段写进**那本账本**的行里
//    （SET 子句不改 family_id，所以数据留在原账本——等于跨账本篡改）。
// 2. SET 子句不再更新 user_id：user_id 是「记账人」（作者），只在插入时落定。
//    此前每次编辑都会把作者改写成最后编辑的人，成员支出排行与报销归属随之错位。
//    客户端传的 userId 仍被 schema 丢弃，伪造记账人的能力不变。
const UPSERTS = {
  records: db.prepare(`
    INSERT INTO records (uuid, family_id, user_id, amount, category, type, note, date, timestamp, reimbursable, reimbursed, updated_at, deleted, sync_seq)
    VALUES (@uuid, @familyId, @userId, @amount, @category, @type, @note, @date, @timestamp, @reimbursable, @reimbursed, @updatedAt, @deleted, @syncSeq)
    ON CONFLICT(uuid) DO UPDATE SET
      amount = excluded.amount, category = excluded.category,
      type = excluded.type, note = excluded.note, date = excluded.date, timestamp = excluded.timestamp,
      reimbursable = excluded.reimbursable, reimbursed = excluded.reimbursed,
      updated_at = excluded.updated_at, deleted = excluded.deleted, sync_seq = excluded.sync_seq
    WHERE excluded.updated_at > records.updated_at AND records.family_id = excluded.family_id
  `),
  recurring: db.prepare(`
    INSERT INTO recurring (uuid, family_id, user_id, name, amount, type, category, frequency, day_of_week, day_of_month, month_of_year, note, enabled, last_generated, updated_at, deleted, sync_seq)
    VALUES (@uuid, @familyId, @userId, @name, @amount, @type, @category, @frequency, @dayOfWeek, @dayOfMonth, @monthOfYear, @note, @enabled, @lastGenerated, @updatedAt, @deleted, @syncSeq)
    ON CONFLICT(uuid) DO UPDATE SET
      name = excluded.name, amount = excluded.amount, type = excluded.type,
      category = excluded.category, frequency = excluded.frequency,
      day_of_week = excluded.day_of_week, day_of_month = excluded.day_of_month, month_of_year = excluded.month_of_year,
      note = excluded.note, enabled = excluded.enabled, last_generated = excluded.last_generated,
      updated_at = excluded.updated_at, deleted = excluded.deleted, sync_seq = excluded.sync_seq
    WHERE excluded.updated_at > recurring.updated_at AND recurring.family_id = excluded.family_id
  `),
  custom_categories: db.prepare(`
    INSERT INTO custom_categories (uuid, family_id, key, label, emoji, color, type, updated_at, deleted, sync_seq)
    VALUES (@uuid, @familyId, @key, @label, @emoji, @color, @type, @updatedAt, @deleted, @syncSeq)
    ON CONFLICT(uuid) DO UPDATE SET
      key = excluded.key, label = excluded.label, emoji = excluded.emoji, color = excluded.color,
      type = excluded.type, updated_at = excluded.updated_at, deleted = excluded.deleted,
      sync_seq = excluded.sync_seq
    WHERE excluded.updated_at > custom_categories.updated_at AND custom_categories.family_id = excluded.family_id
  `),
};

// POST /api/sync/pull —— 拉取 since 之后的全部变更（含墓碑）
router.post('/pull', (req, res) => {
  const parsed = pullSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: '缺少账本参数 ledgerId' });
    return;
  }
  const { since, sinceSeq, ledgerId } = parsed.data;
  if (!canAccessLedger(req.authUser!, ledgerId)) {
    res.status(403).json({ error: '无权访问该账本' });
    return;
  }

  // v0.5.10 序号模式（新客户端）：游标与客户端时钟完全解耦。
  // 先取序号快照再查数据：快照之后入库的行序号只会更大，本轮不返回，下一轮自然补上；
  // 快照之前的行一定已提交，不会「水位推过了数据却没拿到」。
  if (typeof sinceSeq === 'number') {
    const snapshot = currentSyncSeq();
    const changes: SyncChanges = {
      records: db
        .prepare(
          'SELECT uuid, family_id as familyId, user_id as userId, amount, category, type, note, date, timestamp, reimbursable, reimbursed, updated_at as updatedAt, deleted, sync_seq as syncSeq FROM records WHERE family_id = ? AND sync_seq > ? AND sync_seq <= ? ORDER BY sync_seq ASC',
        )
        .all(ledgerId, sinceSeq, snapshot) as never,
      recurring: db
        .prepare(
          'SELECT uuid, family_id as familyId, user_id as userId, name, amount, type, category, frequency, day_of_week as dayOfWeek, day_of_month as dayOfMonth, month_of_year as monthOfYear, note, enabled, last_generated as lastGenerated, updated_at as updatedAt, deleted, sync_seq as syncSeq FROM recurring WHERE family_id = ? AND sync_seq > ? AND sync_seq <= ? ORDER BY sync_seq ASC',
        )
        .all(ledgerId, sinceSeq, snapshot) as never,
      customCategories: db
        .prepare(
          'SELECT uuid, family_id as familyId, key, label, emoji, color, type, updated_at as updatedAt, deleted, sync_seq as syncSeq FROM custom_categories WHERE family_id = ? AND sync_seq > ? AND sync_seq <= ? ORDER BY sync_seq ASC',
        )
        .all(ledgerId, sinceSeq, snapshot) as never,
    };
    res.json({ serverTime: Date.now(), serverSeq: snapshot, changes });
    return;
  }

  // 老客户端（不带 sinceSeq）：保持原时间戳增量行为，忽略 sync_seq。
  const changes: SyncChanges = {
    records: db
      .prepare(
        'SELECT uuid, family_id as familyId, user_id as userId, amount, category, type, note, date, timestamp, reimbursable, reimbursed, updated_at as updatedAt, deleted FROM records WHERE family_id = ? AND updated_at > ?',
      )
      .all(ledgerId, since) as never,
    recurring: db
      .prepare(
        'SELECT uuid, family_id as familyId, user_id as userId, name, amount, type, category, frequency, day_of_week as dayOfWeek, day_of_month as dayOfMonth, month_of_year as monthOfYear, note, enabled, last_generated as lastGenerated, updated_at as updatedAt, deleted FROM recurring WHERE family_id = ? AND updated_at > ?',
      )
      .all(ledgerId, since) as never,
    customCategories: db
      .prepare(
        'SELECT uuid, family_id as familyId, key, label, emoji, color, type, updated_at as updatedAt, deleted FROM custom_categories WHERE family_id = ? AND updated_at > ?',
      )
      .all(ledgerId, since) as never,
  };
  res.json({ serverTime: Date.now(), changes });
});

// POST /api/sync/push —— 上传本地变更（逐条 LWW upsert）
router.post('/push', (req, res) => {
  const body = req.body ?? {};
  const ledgerId = Number(body.ledgerId);
  if (!Number.isInteger(ledgerId) || ledgerId <= 0) {
    res.status(400).json({ error: '缺少账本参数 ledgerId' });
    return;
  }
  if (!canAccessLedger(req.authUser!, ledgerId)) {
    res.status(403).json({ error: '无权访问该账本' });
    return;
  }
  const userId = req.authUser!.id;
  // updated_at 钳制到服务端时钟：客户端设备时钟超前（改错时区/手动调时间）时，
  // 一条「未来的」updated_at 会永久压制后续所有正常编辑——LWW 比不过就再也改不动了。
  // 钳制只压低版本号，不丢数据：该条仍然入库，后续编辑按服务端时间依次覆盖。
  const serverNow = Date.now();

  let applied = 0;
  let skipped = 0; // 版本不比服务端新 / uuid 属于别的账本：正常幂等丢弃
  let guarded = 0; // v0.5.12：已存在的周期流水拒绝被「规则原值」回写
  const invalidIds: string[] = []; // 字段不合法：必须让用户知道，否则本地有、服务端永远没有
  const invalidCounts: Record<string, number> = {};

  const tally = (kind: 'records' | 'recurring' | 'customCategories', raw: unknown) => {
    const schema =
      kind === 'records' ? recordSchema : kind === 'recurring' ? recurringSchema : customCategorySchema;
    const p = schema.safeParse(raw);
    if (!p.success) {
      const id = typeof (raw as { uuid?: unknown })?.uuid === 'string' ? (raw as { uuid: string }).uuid : '?';
      if (invalidIds.length < 20) invalidIds.push(id);
      invalidCounts[kind] = (invalidCounts[kind] ?? 0) + 1;
      return;
    }
    // 作者兜底纠正只影响插入作者；updated_at 不因此抬高（v0.12.5 教训）。
    const data = {
      ...p.data,
      updatedAt: Math.min(p.data.updatedAt, serverNow),
    } as typeof p.data & { manualEdit?: number };
    let authorId = userId;
    let recordRule: RuleTemplateRow | undefined;
    let recordDueDate = '';
    if (kind === 'records') {
      const m = RULE_RECORD_UUID.exec((data as { uuid: string }).uuid);
      if (m) {
        recordRule = findRuleTemplate.get(m[1], ledgerId) as RuleTemplateRow | undefined;
        recordDueDate = m[2];
      }
      if (recordRule && recordRule.ownerId > 0) authorId = recordRule.ownerId;
    }
    const manualEdit = kind === 'records' && (data as { manualEdit?: number }).manualEdit === 1;

    // v0.5.12：发生实例隔离——已存在的周期流水不接受「规则原值」回写，无论推它的设备多新。
    // 真实编辑（manualEdit=1 或内容与模板不同）和删除仍按 LWW 正常应用。
    if (kind === 'records' && recordRule && !manualEdit) {
      const existing = findRecordFamilyAndVersion.get((data as { uuid: string }).uuid) as
        { familyId: number; updatedAt: number } | undefined;
      if (
        existing &&
        existing.familyId === ledgerId &&
        isTemplatePayload(
          data as {
            amount: number;
            category: string;
            type: string;
            note: string;
            date: string;
            reimbursable: number;
            deleted: number;
          },
          recordRule,
          recordDueDate,
        )
      ) {
        // 模板版本更高时只把已有行版本顶到服务端当前时间（内容不动），
        // 让持有模板的旧设备下次拉取时接受用户编辑，而不是继续保留自己的模板。
        if (data.updatedAt > existing.updatedAt) {
          touchRecordVersion.run(serverNow, nextSyncSeq(), (data as { uuid: string }).uuid);
        }
        guarded++;
        return;
      }
    }

    // manualEdit 只是放行信号，不写入记录表
    delete (data as { manualEdit?: number }).manualEdit;
    // 每条尝试入库的变更分配序号；LWW 拒绝（changes=0）时序号留空号，不影响正确性。
    const syncSeq = nextSyncSeq();
    const info =
      kind === 'records'
        ? UPSERTS.records.run({ ...data, familyId: ledgerId, userId: authorId, syncSeq })
        : kind === 'recurring'
          ? UPSERTS.recurring.run({ ...data, familyId: ledgerId, userId, syncSeq })
          : UPSERTS.custom_categories.run({ ...data, familyId: ledgerId, syncSeq });
    if (info.changes > 0) applied++;
    else skipped++;
  };

  // 事务整体提交：单条失败不污染其余（校验失败的条目在 tally 内直接计入 invalid）
  const run = db.transaction(() => {
    for (const raw of Array.isArray(body.records) ? body.records : []) tally('records', raw);
    for (const raw of Array.isArray(body.recurring) ? body.recurring : []) tally('recurring', raw);
    for (const raw of Array.isArray(body.customCategories) ? body.customCategories : [])
      tally('customCategories', raw);
  });
  run();

  const invalid = invalidIds.length > 0 ? Object.values(invalidCounts).reduce((s, n) => s + n, 0) : 0;
  const errors: string[] = [];
  if (invalid > 0) {
    errors.push(`${invalid} 条数据不符合服务端字段限制，未上传（详见 invalidIds）`);
  }
  res.json({
    serverTime: serverNow,
    applied,
    // rejected 保留原语义（= 未生效条数），老客户端只看这个字段也不会出错
    rejected: skipped + invalid + guarded,
    skipped,
    invalid,
    guarded: guarded > 0 ? guarded : undefined,
    invalidIds: invalidIds.length > 0 ? invalidIds : undefined,
    errors: errors.length > 0 ? errors : undefined,
  });
});

export default router;
