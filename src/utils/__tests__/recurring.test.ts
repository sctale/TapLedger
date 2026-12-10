import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { isDueOn, runRecurringCheck } from '../recurring';
import type { RecurringRule } from '../../types';

const mocks = vi.hoisted(() => ({
  addRecord: vi.fn(),
  getRecurringRules: vi.fn(),
  setRecurringLastGenerated: vi.fn(),
  getSetting: vi.fn(),
  claimUnownedRecurringRules: vi.fn(),
  hasRecordWithUuid: vi.fn(),
}));

// recurring.ts 顶层会 import 数据库层（依赖 expo-sqlite 原生模块），
// 在纯 Node 单测里把它整体 mock 掉，验证到期判断与「规则归属创建者」的生成逻辑。
vi.mock('../../database/ledgerDB', () => ({
  addRecord: mocks.addRecord,
  getRecurringRules: mocks.getRecurringRules,
  setRecurringLastGenerated: mocks.setRecurringLastGenerated,
  getSetting: mocks.getSetting,
  claimUnownedRecurringRules: mocks.claimUnownedRecurringRules,
  hasRecordWithUuid: mocks.hasRecordWithUuid,
}));

const rule = (patch: Partial<RecurringRule>): RecurringRule =>
  ({ frequency: 'monthly', dayOfMonth: 1, dayOfWeek: 0, monthOfYear: 1, ...patch }) as RecurringRule;

const fullRule = (patch: Partial<RecurringRule>): RecurringRule => ({
  id: 1,
  uuid: 'rule-uuid-0001',
  userId: 0,
  name: '房租',
  amount: 100,
  type: 'expense',
  category: 'housing',
  frequency: 'daily',
  dayOfWeek: 0,
  dayOfMonth: 1,
  monthOfYear: 1,
  note: '',
  enabled: true,
  lastGenerated: '',
  createdAt: new Date(2025, 0, 1).getTime(),
  updatedAt: 0,
  deleted: false,
  ...patch,
});

describe('isDueOn 周期规则到期判断', () => {
  it('daily 恒为真', () => {
    expect(isDueOn(rule({ frequency: 'daily' }), new Date(2026, 3, 7))).toBe(true);
  });

  it('weekly 按星期几匹配', () => {
    const wed = new Date(2026, 0, 7); // getDay() 依本地日期
    expect(isDueOn(rule({ frequency: 'weekly', dayOfWeek: wed.getDay() }), wed)).toBe(true);
    expect(isDueOn(rule({ frequency: 'weekly', dayOfWeek: (wed.getDay() + 1) % 7 }), wed)).toBe(false);
  });

  it('monthly 正常匹配日', () => {
    expect(isDueOn(rule({ frequency: 'monthly', dayOfMonth: 15 }), new Date(2026, 2, 15))).toBe(true);
    expect(isDueOn(rule({ frequency: 'monthly', dayOfMonth: 15 }), new Date(2026, 2, 14))).toBe(false);
  });

  it('monthly 月末兜底（31 号在小月按当月最后一天）', () => {
    // 2026-02 非闰年 → 28 天，dayOfMonth=31 兜底到 28 号
    expect(isDueOn(rule({ frequency: 'monthly', dayOfMonth: 31 }), new Date(2026, 1, 28))).toBe(true);
    expect(isDueOn(rule({ frequency: 'monthly', dayOfMonth: 31 }), new Date(2026, 1, 27))).toBe(false);
    // 2026-01 有 31 号
    expect(isDueOn(rule({ frequency: 'monthly', dayOfMonth: 31 }), new Date(2026, 0, 31))).toBe(true);
  });

  it('yearly 需同时匹配月份与日', () => {
    expect(
      isDueOn(rule({ frequency: 'yearly', monthOfYear: 3, dayOfMonth: 31 }), new Date(2026, 2, 31)),
    ).toBe(true);
    expect(
      isDueOn(rule({ frequency: 'yearly', monthOfYear: 4, dayOfMonth: 31 }), new Date(2026, 2, 31)),
    ).toBe(false);
  });

  it('未知频率返回 false', () => {
    expect(
      isDueOn(rule({ frequency: 'hourly' as unknown as RecurringRule['frequency'] }), new Date(2026, 0, 1)),
    ).toBe(false);
  });
});

describe('runRecurringCheck 规则归属创建者', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 10, 0, 0));
    mocks.claimUnownedRecurringRules.mockResolvedValue(0);
    mocks.hasRecordWithUuid.mockResolvedValue(false);
    mocks.setRecurringLastGenerated.mockResolvedValue(undefined);
    mocks.addRecord.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('只生成自己的规则，流水记账人取规则创建者', async () => {
    mocks.getSetting.mockResolvedValue('42');
    mocks.getRecurringRules.mockResolvedValue([
      fullRule({ id: 1, uuid: 'mine-0001', userId: 42 }),
      fullRule({ id: 2, uuid: 'other-0002', userId: 99 }),
    ]);

    const generated = await runRecurringCheck();

    expect(generated).toBe(1);
    expect(mocks.claimUnownedRecurringRules).toHaveBeenCalledWith(42);
    expect(mocks.addRecord).toHaveBeenCalledTimes(1);
    const opts = mocks.addRecord.mock.calls[0][6] as { userId: number; uuid: string };
    expect(opts.userId).toBe(42);
    expect(opts.uuid).toBe('mine-0001@2026-12-06');
    expect(mocks.setRecurringLastGenerated).toHaveBeenCalledWith(1, '2026-12-06');
  });

  it('未登录时只生成无主规则，不代生成已归属他人的规则', async () => {
    mocks.getSetting.mockResolvedValue(null);
    mocks.getRecurringRules.mockResolvedValue([
      fullRule({ id: 1, uuid: 'local-0001', userId: 0 }),
      fullRule({ id: 2, uuid: 'other-0002', userId: 99 }),
    ]);

    const generated = await runRecurringCheck();

    expect(generated).toBe(1);
    expect(mocks.claimUnownedRecurringRules).not.toHaveBeenCalled();
    const opts = mocks.addRecord.mock.calls[0][6] as { userId: number };
    expect(opts.userId).toBe(0);
  });

  it('当天已生成过则跳过', async () => {
    mocks.getSetting.mockResolvedValue('42');
    mocks.getRecurringRules.mockResolvedValue([
      fullRule({ id: 1, uuid: 'mine-0001', userId: 42, lastGenerated: '2026-12-06' }),
    ]);

    const generated = await runRecurringCheck();

    expect(generated).toBe(0);
    expect(mocks.addRecord).not.toHaveBeenCalled();
  });

  it('同一到期日的流水已存在时不再重复生成（保护用户编辑）', async () => {
    mocks.getSetting.mockResolvedValue('42');
    mocks.hasRecordWithUuid.mockResolvedValue(true);
    mocks.getRecurringRules.mockResolvedValue([fullRule({ id: 1, uuid: 'mine-0001', userId: 42 })]);

    const generated = await runRecurringCheck();

    expect(generated).toBe(0);
    expect(mocks.hasRecordWithUuid).toHaveBeenCalledWith('mine-0001@2026-12-06');
    expect(mocks.addRecord).not.toHaveBeenCalled();
    expect(mocks.setRecurringLastGenerated).toHaveBeenCalledWith(1, '2026-12-06');
  });
});
