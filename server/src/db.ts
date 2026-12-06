import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { randomInt } from 'node:crypto';

// 数据目录（Docker 内挂载 /app/data；本地开发为 server/data）
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(path.join(DATA_DIR, 'tapledger.db'));

// WAL 模式：读写并发更稳，NAS 断电容错更好
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// 建表（幂等）
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar_emoji TEXT NOT NULL DEFAULT '🙂',
    family_id INTEGER,
    family_role TEXT CHECK(family_role IN ('owner', 'member') OR family_role IS NULL),
    personal_family_id INTEGER,
    -- 令牌版本号：写进 JWT 载荷，改密/改注销凭据时 +1，旧 token 立即全部失效
    -- （JWT 无状态，否则 365 天长效 token 一旦泄露就没有撤销通道）
    token_version INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  -- 账本统一表：family 语义泛化为 ledger。type='personal' 个人账本（注册自动创建，仅本人读写）；
  -- type='family' 家庭账本（原家庭，多人共享）。
  CREATE TABLE IF NOT EXISTS families (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    invite_code TEXT NOT NULL UNIQUE,
    owner_id INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'family' CHECK(type IN ('personal', 'family')),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS records (
    uuid TEXT PRIMARY KEY,
    family_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL DEFAULT 0,
    amount REAL NOT NULL,
    category TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('expense', 'income')),
    note TEXT NOT NULL DEFAULT '',
    date TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    reimbursable INTEGER NOT NULL DEFAULT 0,
    reimbursed INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    sync_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_records_family_updated ON records(family_id, updated_at);
  CREATE INDEX IF NOT EXISTS idx_records_family_date ON records(family_id, date);

  CREATE TABLE IF NOT EXISTS recurring (
    uuid TEXT PRIMARY KEY,
    family_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL,
    amount REAL NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('expense', 'income')),
    category TEXT NOT NULL,
    frequency TEXT NOT NULL DEFAULT 'monthly',
    day_of_week INTEGER NOT NULL DEFAULT 0,
    day_of_month INTEGER NOT NULL DEFAULT 1,
    month_of_year INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_generated TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    sync_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_recurring_family_updated ON recurring(family_id, updated_at);

  CREATE TABLE IF NOT EXISTS custom_categories (
    uuid TEXT PRIMARY KEY,
    family_id INTEGER NOT NULL,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '📌',
    color TEXT NOT NULL DEFAULT '#90A4AE',
    type TEXT NOT NULL CHECK(type IN ('expense', 'income')),
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    sync_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_custom_cats_family_updated ON custom_categories(family_id, updated_at);

  -- 运维开关（管理面板读写）：allow_register / allow_join，'1' 开 '0' 关
  CREATE TABLE IF NOT EXISTS app_flags (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- 同步序号（v0.5.10）：增量拉取的游标不再使用客户端时钟/服务端时间，
  -- 而是每次实际写入分配的全局单调序号，彻底消除「时钟偏差导致永久漏拉」。
  CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  );
`);

// ===== 运维开关 =====
export function getFlag(key: string, fallback = '1'): string {
  const row = db.prepare('SELECT value FROM app_flags WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value ?? fallback;
}

export function setFlag(key: string, value: string): void {
  db.prepare(
    'INSERT INTO app_flags (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

// ===== 存量库迁移（新列）=====
// 若列不存在则 ALTER TABLE 补充，保证老库升级后字段一致
function hasColumn(table: string, column: string): boolean {
  const cols = db.pragma(`table_info(${table})`) as { name: string }[];
  return cols.some((c) => c.name === column);
}
if (hasColumn('families', 'type')) {
  // 已存在则跳过
} else {
  db.exec(
    "ALTER TABLE families ADD COLUMN type TEXT NOT NULL DEFAULT 'family' CHECK(type IN ('personal', 'family'))",
  );
}
if (!hasColumn('users', 'personal_family_id')) {
  db.exec('ALTER TABLE users ADD COLUMN personal_family_id INTEGER');
}
if (!hasColumn('users', 'token_version')) {
  db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
}

// ===== 同步序号迁移（v0.5.10）=====
// 老库没有 sync_seq：先补列，再按 updated_at 顺序回填序号，最后建索引。
// 索引必须放在补列之后，否则老库会在 CREATE INDEX 时因列不存在直接崩启动。
for (const table of ['records', 'recurring', 'custom_categories']) {
  if (!hasColumn(table, 'sync_seq')) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN sync_seq INTEGER NOT NULL DEFAULT 0`);
  }
}
db.exec(`
  INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('seq', 0);
  CREATE INDEX IF NOT EXISTS idx_records_family_sync ON records(family_id, sync_seq);
  CREATE INDEX IF NOT EXISTS idx_recurring_family_sync ON recurring(family_id, sync_seq);
  CREATE INDEX IF NOT EXISTS idx_custom_cats_family_sync ON custom_categories(family_id, sync_seq);
`);

/** 读取当前序号（pull 快照用；必须在查询数据前读取） */
const stmtGetSyncSeq = db.prepare("SELECT value FROM sync_meta WHERE key = 'seq'");
const stmtBumpSyncSeq = db.prepare("UPDATE sync_meta SET value = value + 1 WHERE key = 'seq'");

export function currentSyncSeq(): number {
  const row = stmtGetSyncSeq.get() as { value: number } | undefined;
  return row?.value ?? 0;
}

/** 分配下一个序号（push 每条实际入库的变更调用一次；必须在同一事务内） */
export function nextSyncSeq(): number {
  stmtBumpSyncSeq.run();
  return currentSyncSeq();
}

// 回填老库：所有 sync_seq=0 的行按 updated_at 顺序分配序号。
// 幂等：全部行都有序号后不再写入（正常启动零开销）。
function backfillSyncSeq(): void {
  const tables = ['records', 'recurring', 'custom_categories'] as const;
  const updates = {
    records: db.prepare('UPDATE records SET sync_seq = ? WHERE uuid = ?'),
    recurring: db.prepare('UPDATE recurring SET sync_seq = ? WHERE uuid = ?'),
    custom_categories: db.prepare('UPDATE custom_categories SET sync_seq = ? WHERE uuid = ?'),
  };
  const tx = db.transaction(() => {
    for (const table of tables) {
      const rows = db
        .prepare(`SELECT uuid FROM ${table} WHERE sync_seq = 0 ORDER BY updated_at ASC, rowid ASC`)
        .all() as { uuid: string }[];
      for (const row of rows) {
        updates[table].run(nextSyncSeq(), row.uuid);
      }
    }
  });
  tx();
}
backfillSyncSeq();

// 历史周期流水记账人纠正（v0.5.10 起随服务端升级执行）：
// 周期流水的 uuid 是「规则 uuid@YYYY-MM-DD」的确定性格式，作者应始终是规则创建者。
// 旧版本里任何成员的设备都可能代生成，作者被写成了「先打开 App 的人」。
// 只改写确实错位的行；推进 updated_at 并分配新序号，让所有客户端都能拉到纠正结果。
function repairRecurringRecordAuthors(): void {
  const rows = db
    .prepare(
      `SELECT r.uuid AS uuid, rule.user_id AS ownerId
       FROM records r
       JOIN recurring rule
         ON rule.family_id = r.family_id
        AND rule.uuid = substr(r.uuid, 1, length(r.uuid) - 11)
       WHERE r.uuid GLOB '*@[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
         AND rule.user_id > 0
         AND r.user_id <> rule.user_id`,
    )
    .all() as { uuid: string; ownerId: number }[];
  if (rows.length === 0) return;
  const now = Date.now();
  const update = db.prepare('UPDATE records SET user_id = ?, updated_at = ?, sync_seq = ? WHERE uuid = ?');
  const tx = db.transaction(() => {
    for (const row of rows) {
      update.run(row.ownerId, now, nextSyncSeq(), row.uuid);
    }
  });
  tx();
}
repairRecurringRecordAuthors();

// 生成 6 位大写字母数字邀请码（避开易混淆字符；CSPRNG，公网可达时抗预测/爆破）
export function genInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[randomInt(chars.length)];
  }
  return code;
}

// 生成唯一邀请码（撞码重试）
export function genUniqueInviteCode(): string {
  for (let i = 0; i < 10; i++) {
    const code = genInviteCode();
    const row = db.prepare('SELECT id FROM families WHERE invite_code = ?').get(code);
    if (!row) return code;
  }
  // 极小概率兜底：时间戳后 6 位
  return String(Date.now()).slice(-6).toUpperCase();
}
