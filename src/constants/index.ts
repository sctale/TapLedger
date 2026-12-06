import type {
  CategoryConfig,
  CategoryConfigItem,
  CategoryDef,
  CustomCategory,
  RecordType,
  RecurringFrequency,
} from '../types';

// ===== 主题色（延续 TapMood 治愈暖色风格）=====
export const COLORS = {
  background: '#F8F6F3', // 暖米白背景
  bgAlt: '#F3EFE9', // 深一档背景
  surface: '#FFFFFF',
  surfaceAlt: '#FFF9F5', // 暖色卡片底
  text: '#2D2D2D', // 深灰主文字
  textSecondary: '#6E6E6E',
  textTertiary: '#857F78', // 次次级(对比度 ≥ WCAG AA)
  border: '#F0EDE8', // 暖灰边框
  borderSubtle: '#E8E4DE',
  accent: '#7986CB', // 强调靛蓝
  accentDark: '#5C6BC0',
  income: '#81C784', // 收入薄荷绿
  expense: '#FF8A65', // 支出暖橙
  transfer: '#4DB6AC', // 转账青色
  danger: '#E57373',
  white: '#FFFFFF',
  overlay: 'rgba(45,45,45,0.35)', // 弹窗遮罩
  heatmap: ['#FFE0B2', '#FFB74D', '#FF8A65', '#F4511E'], // 热力图 0-3 级（暖橙=消费语义，与选中靛蓝区分）
  warningBg: '#FFF3E0', // 待报销底色
  warningBorder: '#FFB74D',
  warningText: '#E65100',
  incomeBg: '#E8F5E9', // 收入徽标底色
  incomeText: '#2E7D32',
};

// ===== 间距（大留白，Headspace 风格）=====
export const SPACING = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
  xxxl: 64,
};

// ===== 圆角规范 =====
export const RADIUS = {
  xs: 8,
  sm: 12,
  md: 16,
  lg: 20,
  xl: 24,
  pill: 999,
};

// ===== 字体大小 =====
export const FONT_SIZE = {
  xs: 11,
  sm: 13,
  md: 15,
  lg: 18,
  xl: 22,
  xxl: 28,
  xxxl: 36,
  hero: 48,
  display: 44, // 记账页金额大字号
};

// ===== 自定义分类可选色板 =====
export const CATEGORY_COLORS = [
  '#FFB74D',
  '#7986CB',
  '#F48FB1',
  '#4DB6AC',
  '#A1887F',
  '#9575CD',
  '#E57373',
  '#64B5F6',
  '#FFD54F',
  '#90A4AE',
] as const;

// ===== 自定义分类预设图标池（精选常用 30 个，平铺不分支出/收入，点选 + 支持自定义输入）=====
export const CATEGORY_ICONS: string[] = [
  // 餐饮
  '🍜',
  '🍔',
  '☕',
  '🍺',
  '🍰',
  // 交通
  '🚗',
  '🚌',
  '🚇',
  '✈️',
  // 购物
  '🛍️',
  '👕',
  '👟',
  // 娱乐
  '🎮',
  '🎬',
  '🎤',
  // 日用/居住
  '🛒',
  '🏠',
  '💡',
  // 医疗/教育
  '💊',
  '📚',
  // 收入
  '💼',
  '💰',
  '🧧',
  '📈',
  '🏦',
  // 其他
  '🐱',
  '🌱',
  '📱',
  '📌',
  '🎁',
];

// ===== 支出分类（内置柔和色系）=====
export const EXPENSE_CATEGORIES: CategoryDef[] = [
  { key: 'food', label: '餐饮', emoji: '🍜', color: '#FFB74D' },
  { key: 'transport', label: '交通', emoji: '🚌', color: '#7986CB' },
  { key: 'shopping', label: '购物', emoji: '🛍️', color: '#F48FB1' },
  { key: 'fun', label: '娱乐', emoji: '🎮', color: '#4DB6AC' },
  { key: 'daily', label: '日用', emoji: '🛒', color: '#A1887F' },
  { key: 'housing', label: '居住', emoji: '🏠', color: '#9575CD' },
  { key: 'medical', label: '医疗', emoji: '💊', color: '#E57373' },
  { key: 'education', label: '教育', emoji: '📚', color: '#64B5F6' },
  { key: 'other', label: '其他', emoji: '📦', color: '#90A4AE' },
];

// ===== 收入分类（内置）=====
export const INCOME_CATEGORIES: CategoryDef[] = [
  { key: 'salary', label: '工资', emoji: '💼', color: '#81C784' },
  { key: 'bonus', label: '红包', emoji: '🧧', color: '#FFD54F' },
  { key: 'invest', label: '理财', emoji: '📈', color: '#4DB6AC' },
  { key: 'other', label: '其他', emoji: '💰', color: '#90A4AE' },
];

// ===== 自定义分类缓存（启动时从 DB 加载）=====
let customCategories: CustomCategory[] = [];

export function setCustomCategories(list: CustomCategory[]): void {
  customCategories = list;
}

// ===== 分类显隐/排序配置缓存（启动时从 DB 加载）=====
let categoryConfig: CategoryConfig | null = null;

export function setCategoryConfig(config: CategoryConfig | null): void {
  categoryConfig = config;
}

export function getCategoryConfig(): CategoryConfig | null {
  return categoryConfig;
}

// 确保配置覆盖当前所有内置 + 自定义分类（新增分类默认可见并追加到末尾）
export function ensureFullCategoryConfig(
  custom: CustomCategory[],
  config: CategoryConfig | null,
): CategoryConfig {
  const build = (type: RecordType): CategoryConfigItem[] => {
    const builtin = type === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
    const typeCustom = custom.filter((c) => c.type === type);
    const result: CategoryConfigItem[] = [];
    const added = new Set<string>();

    // 保留配置中仍然有效的分类（保持用户自定义顺序）
    for (const item of config?.[type] ?? []) {
      if (builtin.some((c) => c.key === item.key) || typeCustom.some((c) => c.key === item.key)) {
        result.push(item);
        added.add(item.key);
      }
    }

    // 新增内置分类：默认可见，按默认顺序追加
    for (const c of builtin) {
      if (!added.has(c.key)) {
        result.push({ key: c.key, visible: true });
        added.add(c.key);
      }
    }

    // 新增自定义分类：默认可见，追加到末尾
    for (const c of typeCustom) {
      if (!added.has(c.key)) {
        result.push({ key: c.key, visible: true });
        added.add(c.key);
      }
    }

    return result;
  };

  return { expense: build('expense'), income: build('income') };
}

function buildVisibleCategoryList(
  type: RecordType,
  builtin: CategoryDef[],
  custom: CategoryDef[],
  config: CategoryConfig | null,
): CategoryDef[] {
  if (!config) {
    return [...builtin, ...custom];
  }

  const items = type === 'expense' ? config.expense : config.income;
  const configMap = new Map(items.map((i) => [i.key, i.visible]));
  const builtinMap = new Map(builtin.map((c) => [c.key, c]));
  const customMap = new Map(custom.map((c) => [c.key, c]));
  const result: CategoryDef[] = [];
  const added = new Set<string>();

  // 按配置顺序添加分类：隐藏项也要标记已处理，避免被下方兜底循环重新加入（v0.7.1 修复）
  for (const item of items) {
    if (added.has(item.key)) continue;
    added.add(item.key);
    if (configMap.get(item.key) === false) continue;
    const def = builtinMap.get(item.key) ?? customMap.get(item.key);
    if (def) {
      result.push(def);
    }
  }

  // 配置中未出现的自定义分类：默认可见，追加末尾
  for (const c of custom) {
    if (!added.has(c.key)) {
      result.push(c);
      added.add(c.key);
    }
  }

  // 配置中未出现的内置分类：默认可见，追加末尾（按默认顺序）
  for (const c of builtin) {
    if (!added.has(c.key)) {
      result.push(c);
      added.add(c.key);
    }
  }

  return result;
}

// 按类型取分类（内置 + 自定义；应用显隐/排序配置）
export function getCategories(type: RecordType): CategoryDef[] {
  const builtin = type === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
  const custom = customCategories
    .filter((c) => c.type === type)
    .map((c) => ({
      key: c.key,
      label: c.label,
      emoji: c.emoji,
      color: c.color,
    }));
  return buildVisibleCategoryList(type, builtin, custom, categoryConfig);
}

// 根据 key 查找分类定义（跨类型兜底 + 自定义；忽略显隐，用于展示已有记录）
export function findCategory(key: string, type: RecordType): CategoryDef {
  const builtin = type === 'expense' ? EXPENSE_CATEGORIES : INCOME_CATEGORIES;
  const custom = customCategories
    .filter((c) => c.type === type)
    .map((c) => ({ key: c.key, label: c.label, emoji: c.emoji, color: c.color }));
  return (
    [...builtin, ...custom].find((c) => c.key === key) ??
    [...EXPENSE_CATEGORIES, ...INCOME_CATEGORIES].find((c) => c.key === key) ?? {
      key,
      label: key,
      emoji: '📌',
      color: '#90A4AE',
    }
  );
}

// ===== 周期记账频率 =====
export const RECURRING_FREQUENCIES: { key: RecurringFrequency; label: string }[] = [
  { key: 'daily', label: '每天' },
  { key: 'weekly', label: '每周' },
  { key: 'monthly', label: '每月' },
  { key: 'yearly', label: '每年' },
];

export function getFrequencyLabel(f: RecurringFrequency): string {
  return RECURRING_FREQUENCIES.find((x) => x.key === f)?.label ?? f;
}

// ===== 全局事件名 =====
export const LEDGER_EVENTS = {
  RECORDED: 'ledger:recorded',
  DATA_IMPORTED: 'ledger:data_imported',
  CATEGORIES_CHANGED: 'ledger:categories_changed',
  SYNC_DONE: 'ledger:sync_done', // 一轮同步完成
  AUTH_CHANGED: 'ledger:auth_changed', // 登录态变化（登录/退出/加入家庭）
  LEDGER_SCOPE_CHANGED: 'ledger:scope_changed', // 个人/家庭账本作用域切换
  SETTINGS_CHANGED: 'ledger:settings_changed', // 设置变更（月度预算等，跨页即时生效）
} as const;

// 设置项 key
export const SETTING_KEYS = {
  MONTHLY_BUDGET: 'monthly_budget',
  DEFAULT_TYPE: 'default_type',
  // ===== 家庭同步 =====
  SYNC_SERVER_URL: 'sync.server_url',
  SYNC_TOKEN: 'sync.token',
  SYNC_USER_ID: 'sync.user_id',
  SYNC_USER_DISPLAY: 'sync.user_display',
  SYNC_USER_AVATAR: 'sync.user_avatar',
  SYNC_FAMILY_NAME: 'sync.family_name', // 家庭名（管理页摘要显示用；空=未入家庭）
  SYNC_LAST_PULL_AT: 'sync.last_pull_at', // 服务端时间光标（老服务端回落用）
  SYNC_LAST_PULL_SEQ: 'sync.last_pull_seq', // 服务端序号光标（v0.12.2；按账本拼后缀）
  SYNC_LAST_PUSH_AT: 'sync.last_push_at', // 本地 updated_at 水位
  SYNC_LAST_SYNC_TIME: 'sync.last_sync_time', // 上次同步完成的人类时间戳
  SYNC_MEMBERS_JSON: 'sync.members_json', // 家庭成员缓存（v0.5 记账人标识）
  SYNC_ACTIVE_LEDGER_ID: 'sync.active_ledger_id', // 当前账本 id（个人/家庭）
  SYNC_ACTIVE_LEDGER_NAME: 'sync.active_ledger_name', // 当前账本名
  SYNC_LEDGER_EXPLICIT: 'sync.ledger_explicit', // 手动选过账本的用户 ID（空=未显式选择；用于跨账号隔离偏好）
  SYNC_FAMILY_PULL_RESCAN: 'sync.family_pull_rescan_v1', // 家庭账本一次性全量补拉标记（按账本 ID 拼后缀）
  // ===== 快捷记账偏好（v0.9.1，随手记式）=====
  CONTINUOUS_MODE: 'continuous_mode', // 连记开关（保存后不弹提示，便于连续补记）
  LAST_AMOUNT_BY_CATEGORY: 'last_amount_by_category', // 各分类最近一次金额（JSON: {categoryKey: number}）
  HAPTIC_LEVEL: 'haptic_level', // 触感档位：off | subtle（默认，只在结果上振）| full（含按键与选择）
} as const;

// 生成同步 uuid（本地库与服务端都拿它当记录身份，服务端 records.uuid 是全局主键）
// 此前只用 Math.random()：它既非密码学随机，尾部只有 8 个 base36 字符，
// 而 uuid 撞车在多台账本共用一个服务端时等于把别人的记录顶掉（服务端已加 family_id 守卫兜底，
// 但仍不该依赖碰撞概率）。优先用平台 crypto.randomUUID，拿不到时退回到
// 「时间戳 + 进程内递增序号 + 每次启动随机盐 + 随机串」，同毫秒内也不会自撞。
const UUID_BOOT_SALT = Math.random().toString(36).slice(2, 10);
let uuidSeq = 0;

export function genUuid(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof webCrypto?.randomUUID === 'function') {
    try {
      return webCrypto.randomUUID();
    } catch {
      // Hermes 等环境可能只有空壳 crypto，继续走兜底实现
    }
  }
  uuidSeq = (uuidSeq + 1) % 1679616; // 36^4，够用且短
  return `${Date.now().toString(36)}-${uuidSeq.toString(36).padStart(4, '0')}-${UUID_BOOT_SALT}${Math.random().toString(36).slice(2, 8)}`;
}

// 导出格式版本（v3：实体带 uuid/updatedAt 同步字段；导入兼容 v2）
export const EXPORT_VERSION = 3;
