import { describe, expect, it, vi } from 'vitest';
import { deleteRecord, getDB, updateRecord } from '../ledgerDB';

// expo-sqlite 在 Node 单测里不可用：用假原生库验证「语句串行队列」本身。
const fake = vi.hoisted(() => {
  let active = 0;
  let maxActive = 0;
  const events: string[] = [];
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await delay(5);
      return await fn();
    } finally {
      active--;
    }
  };
  const raw = {
    execAsync: vi.fn(async (sql: string) => {
      events.push(sql);
      await delay(1);
    }),
    runAsync: vi.fn(async (_sql: string, _params?: unknown[]) => {
      events.push('run');
      return track(async () => ({ changes: 1, lastInsertRowId: 1 }));
    }),
    getAllAsync: vi.fn(async (_sql: string) => track(async () => [])),
    getFirstAsync: vi.fn(async (_sql: string) => track(async () => null)),
  };
  return {
    raw,
    events,
    reset() {
      active = 0;
      maxActive = 0;
      events.length = 0;
    },
    max() {
      return maxActive;
    },
  };
});

vi.mock('expo-sqlite', () => ({
  openDatabaseAsync: vi.fn(async () => fake.raw),
}));

describe('数据库语句串行队列', () => {
  it('Promise.all 并发查询在底层串行执行，不同时 prepare/finalize', async () => {
    const db = await getDB();
    fake.reset();

    await Promise.all([db.getAllAsync('a'), db.getAllAsync('b'), db.getAllAsync('c')]);

    expect(fake.max()).toBe(1);
  });

  it('事务 BEGIN/COMMIT 走同一队列；任务抛错时回滚', async () => {
    const db = await getDB();

    fake.reset();
    await db.withTransactionAsync(async () => {
      await db.runAsync('UPDATE x');
    });
    expect(fake.events[0]).toBe('BEGIN');
    expect(fake.events.at(-1)).toBe('COMMIT');

    fake.reset();
    await expect(
      db.withTransactionAsync(async () => {
        await db.runAsync('UPDATE y');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(fake.events[0]).toBe('BEGIN');
    expect(fake.events.at(-1)).toBe('ROLLBACK');
  });

  it('编辑/删除记录时版本号用 MAX(当前, 原版本+1)，只增不减', async () => {
    await getDB();
    fake.reset();

    await updateRecord(1, {
      amount: 1,
      category: 'food',
      type: 'expense',
      note: '',
      reimbursable: false,
      date: '2026-12-09',
      timestamp: 1,
    });
    const updateSql = vi.mocked(fake.raw.runAsync).mock.calls.at(-1)?.[0] as string;
    expect(updateSql).toContain('MAX(?, updated_at + 1)');
    expect(updateSql).toContain('manual_edit = 1');
    expect(updateSql).toContain('local_dirty = 1');

    await deleteRecord(2);
    const deleteSql = vi.mocked(fake.raw.runAsync).mock.calls.at(-1)?.[0] as string;
    expect(deleteSql).toContain('MAX(?, updated_at + 1)');
    expect(deleteSql).toContain('manual_edit = 1');
    expect(deleteSql).toContain('local_dirty = 1');
  });
});
