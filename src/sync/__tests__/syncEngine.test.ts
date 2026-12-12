import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { SETTING_KEYS } from '../../constants';
import type { LedgerInfo } from '../serverTypes';
import { runSync, selectActiveLedger } from '../syncEngine';

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  showToast: vi.fn(),
  getDB: vi.fn(),
  saveSetting: vi.fn(),
  getSetting: vi.fn(),
  getActiveLedgerId: vi.fn(),
  setActiveLedgerId: vi.fn(),
  adoptUnassignedRowsIntoLedger: vi.fn(),
  clampFutureTimestamps: vi.fn(),
  setCustomCategoriesCache: vi.fn(),
  apiSyncPull: vi.fn(),
  apiSyncPush: vi.fn(),
  apiGetLedgers: vi.fn(),
  getSyncConfig: vi.fn(),
  refreshMembersCache: vi.fn(),
}));

vi.mock('react-native', () => ({ DeviceEventEmitter: { emit: mocks.emit } }));
vi.mock('../../components/Toast', () => ({ showToast: mocks.showToast }));
vi.mock('../../database/ledgerDB', () => ({
  getDB: mocks.getDB,
  saveSetting: mocks.saveSetting,
  getSetting: mocks.getSetting,
  getActiveLedgerId: mocks.getActiveLedgerId,
  setActiveLedgerId: mocks.setActiveLedgerId,
  adoptUnassignedRowsIntoLedger: mocks.adoptUnassignedRowsIntoLedger,
  clampFutureTimestamps: mocks.clampFutureTimestamps,
  setCustomCategoriesCache: mocks.setCustomCategoriesCache,
}));
vi.mock('../apiClient', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  apiSyncPull: mocks.apiSyncPull,
  apiSyncPush: mocks.apiSyncPush,
  apiGetLedgers: mocks.apiGetLedgers,
  getSyncConfig: mocks.getSyncConfig,
}));
vi.mock('../memberUtils', () => ({ refreshMembersCache: mocks.refreshMembersCache }));

const familyLedger: LedgerInfo = { id: 1, name: '家庭账本', type: 'family', role: 'member' };
const personalLedger: LedgerInfo = { id: 2, name: '个人账本', type: 'personal', role: 'owner' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('runSync ledger scope', () => {
  let activeLedger: number;
  let settings: Map<string, string>;
  let insertedLedgerIds: number[];
  let pullStarted: () => void;
  let started: Promise<void>;
  let dbMock: {
    getAllAsync: Mock;
    getFirstAsync: Mock;
    runAsync: Mock;
    withTransactionAsync: Mock;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    activeLedger = 1;
    settings = new Map([
      [SETTING_KEYS.SYNC_TOKEN, 'token'],
      [SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, '1'],
      [SETTING_KEYS.SYNC_USER_ID, '42'],
      [SETTING_KEYS.SYNC_LEDGER_EXPLICIT, '42'],
    ]);
    insertedLedgerIds = [];
    pullStarted = () => {};
    started = new Promise<void>((r) => {
      pullStarted = r;
    });

    mocks.getSyncConfig.mockResolvedValue({ baseUrl: 'http://server', token: 'token' });
    mocks.getSetting.mockImplementation(async (key: string) => settings.get(key) ?? null);
    mocks.saveSetting.mockImplementation(async (key: string, value: string) => {
      settings.set(key, value);
    });
    mocks.getActiveLedgerId.mockImplementation(() => activeLedger);
    mocks.setActiveLedgerId.mockImplementation((id: number) => {
      activeLedger = id;
    });
    mocks.apiGetLedgers.mockResolvedValue({ ledgers: [personalLedger, familyLedger] });
    mocks.apiSyncPush.mockResolvedValue({ applied: 0, rejected: 0, serverTime: 1000 });
    mocks.adoptUnassignedRowsIntoLedger.mockResolvedValue(undefined);
    mocks.clampFutureTimestamps.mockResolvedValue(0);
    mocks.setCustomCategoriesCache.mockResolvedValue(undefined);
    mocks.refreshMembersCache.mockResolvedValue([]);

    const db = {
      getAllAsync: vi.fn().mockResolvedValue([]),
      getFirstAsync: vi.fn().mockResolvedValue(null),
      runAsync: vi.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO ledger_records')) insertedLedgerIds.push(Number(params.at(-1)));
        return { changes: 1 };
      }),
      withTransactionAsync: vi.fn(async (cb: () => Promise<void>) => cb()),
    };
    dbMock = db;
    mocks.getDB.mockResolvedValue(db);
  });

  it('pull 在途时全局账本变化，响应仍写入请求账本且只推进请求账本水位', async () => {
    const pull = deferred<{
      serverTime: number;
      changes: {
        records: [
          {
            uuid: 'record-0001';
            userId: 99;
            amount: 25;
            category: 'food';
            type: 'expense';
            note: '创建者的流水';
            date: '2026-11-28';
            timestamp: 1000;
            reimbursable: 0;
            reimbursed: 0;
            updatedAt: 1000;
            deleted: 0;
          },
        ];
        recurring: [];
        customCategories: [];
      };
    }>();
    mocks.apiSyncPull.mockImplementation(() => {
      pullStarted();
      return pull.promise;
    });

    const syncing = runSync();
    await started;
    activeLedger = 2; // 模拟后台同步在途时用户切到个人账本
    pull.resolve({
      serverTime: 1000,
      changes: {
        records: [
          {
            uuid: 'record-0001',
            userId: 99,
            amount: 25,
            category: 'food',
            type: 'expense',
            note: '创建者的流水',
            date: '2026-11-28',
            timestamp: 1000,
            reimbursable: 0,
            reimbursed: 0,
            updatedAt: 1000,
            deleted: 0,
          },
        ],
        recurring: [],
        customCategories: [],
      },
    });

    const result = await syncing;
    expect(result.ok).toBe(true);
    expect(insertedLedgerIds).toEqual([1]);
    expect(settings.get('sync.last_pull_at.1')).toBe('1000');
    expect(settings.has('sync.last_pull_at.2')).toBe(false);
  });

  it('旧用户未显式选择账本时，即使保存的是个人账本也优先同步家庭账本', async () => {
    settings.set(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, '2');
    settings.delete('sync.ledger_explicit');
    mocks.apiSyncPull.mockResolvedValue({
      serverTime: 1000,
      changes: { records: [], recurring: [], customCategories: [] },
    });

    const result = await runSync();
    expect(result.ok).toBe(true);
    expect(mocks.apiSyncPull).toHaveBeenCalledWith('http://server', 'token', 0, 1, 0);
    expect(settings.get(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID)).toBe('1');
  });

  it('切账本会等待当前同步结束，不在半程修改全局作用域', async () => {
    const pull = deferred<{
      serverTime: number;
      changes: { records: []; recurring: []; customCategories: [] };
    }>();
    mocks.apiSyncPull.mockImplementation(() => {
      pullStarted();
      return pull.promise;
    });

    const syncing = runSync();
    await started;
    let switchDone = false;
    const switching = selectActiveLedger(personalLedger, true).then(() => {
      switchDone = true;
    });
    await Promise.resolve();
    expect(switchDone).toBe(false);
    expect(activeLedger).toBe(1);
    expect(settings.get(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID)).toBe('1');

    pull.resolve({ serverTime: 1000, changes: { records: [], recurring: [], customCategories: [] } });
    await syncing;
    await switching;

    expect(switchDone).toBe(true);
    expect(activeLedger).toBe(2);
    expect(settings.get(SETTING_KEYS.SYNC_LEDGER_EXPLICIT)).toBe('42');
    expect(mocks.emit).toHaveBeenCalledWith('ledger:scope_changed');
  });

  it('等待切账本时发生注销，旧选择不会复活已清空的账本作用域', async () => {
    const pull = deferred<{
      serverTime: number;
      changes: { records: []; recurring: []; customCategories: [] };
    }>();
    mocks.apiSyncPull.mockImplementation(() => {
      pullStarted();
      return pull.promise;
    });

    const syncing = runSync();
    await started;
    const switching = selectActiveLedger(personalLedger, true);
    const rejected = expect(switching).rejects.toThrow('登录状态已变化');
    settings.set(SETTING_KEYS.SYNC_TOKEN, '');
    settings.set(SETTING_KEYS.SYNC_USER_ID, '0');
    settings.set(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, '0');
    activeLedger = 0;

    pull.resolve({ serverTime: 1000, changes: { records: [], recurring: [], customCategories: [] } });
    await syncing;
    await rejected;

    expect(activeLedger).toBe(0);
    expect(settings.get(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID)).toBe('0');
  });

  it('显式选择标记属于其他账号时，不继承该账号的账本偏好', async () => {
    settings.set(SETTING_KEYS.SYNC_USER_ID, '43');
    settings.set(SETTING_KEYS.SYNC_LEDGER_EXPLICIT, '42');
    settings.set(SETTING_KEYS.SYNC_ACTIVE_LEDGER_ID, '2');
    mocks.apiSyncPull.mockResolvedValue({
      serverTime: 1000,
      changes: { records: [], recurring: [], customCategories: [] },
    });

    const result = await runSync();
    expect(result.ok).toBe(true);
    expect(mocks.apiSyncPull).toHaveBeenCalledWith('http://server', 'token', 0, 1, 0);
  });

  it('旧家庭账本只全量补拉一次，不重置 push 水位', async () => {
    settings.set('sync.last_pull_at.1', '999');
    settings.set('sync.last_push_at.1', '777');
    const sinceValues: number[] = [];
    mocks.apiSyncPull.mockImplementation(async (_base: string, _token: string, since: number) => {
      sinceValues.push(since);
      return { serverTime: 1000, changes: { records: [], recurring: [], customCategories: [] } };
    });

    await runSync();
    await runSync();

    expect(sinceValues).toEqual([0, 1000]);
    expect(settings.get('sync.last_push_at.1')).toBe('777');
    expect(settings.get('sync.family_pull_rescan_v1.1')).toBe('1');
  });

  it('服务端支持序号时：首次从 0 全量，之后按 serverSeq 增量', async () => {
    const seqCalls: (number | undefined)[] = [];
    mocks.apiSyncPull.mockImplementation(
      async (_base: string, _token: string, _since: number, _ledgerId: number, sinceSeq?: number) => {
        seqCalls.push(sinceSeq);
        return {
          serverTime: 2000,
          serverSeq: 7,
          changes: { records: [], recurring: [], customCategories: [] },
        };
      },
    );

    await runSync();
    expect(settings.get('sync.last_pull_seq.1')).toBe('7');
    expect(settings.get('sync.last_pull_at.1')).toBe('2000');

    await runSync();
    expect(seqCalls).toEqual([0, 7]);
  });

  it('老服务端无 serverSeq：不写序号水位，继续维护时间戳水位', async () => {
    mocks.apiSyncPull.mockResolvedValue({
      serverTime: 3000,
      changes: { records: [], recurring: [], customCategories: [] },
    });

    await runSync();

    expect(settings.has('sync.last_pull_seq.1')).toBe(false);
    expect(settings.get('sync.last_pull_at.1')).toBe('3000');
  });

  it('大批量全量补拉分批应用，所有记录仍写入请求账本', async () => {
    const records = Array.from({ length: 450 }, (_, i) => ({
      uuid: `bulk-record-${String(i).padStart(4, '0')}`,
      userId: 99,
      amount: 1,
      category: 'food',
      type: 'expense' as const,
      note: '',
      date: '2026-12-06',
      timestamp: 1000 + i,
      reimbursable: 0,
      reimbursed: 0,
      updatedAt: 1000 + i,
      deleted: 0,
    }));
    mocks.apiSyncPull.mockResolvedValue({
      serverTime: 5000,
      serverSeq: 450,
      changes: { records, recurring: [], customCategories: [] },
    });

    const result = await runSync();

    expect(result.ok).toBe(true);
    expect(result.pulled).toBe(450);
    expect(insertedLedgerIds).toHaveLength(450);
    expect(new Set(insertedLedgerIds)).toEqual(new Set([1]));
    expect(settings.get('sync.last_pull_seq.1')).toBe('450');
  });

  it('本机编辑过的周期流水拒绝被规则原值覆盖，并把版本顶回服务端', async () => {
    const rule = {
      uuid: 'rule-edit-0001',
      amount: 100,
      category: 'housing',
      type: 'expense',
      note: '',
      name: '房租',
    };
    const localRecordForPush = {
      uuid: 'rule-edit-0001@2026-12-06',
      userId: 42,
      amount: 5,
      category: 'food',
      type: 'expense',
      note: '我改过',
      date: '2026-12-06',
      timestamp: 1000,
      reimbursable: 0,
      reimbursed: 0,
      updatedAt: 100,
      deleted: 0,
      manualEdit: 1,
    };
    dbMock.getAllAsync.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM recurring_rules') && sql.includes('WHERE ledger_id')) return [rule];
      if (sql.includes('FROM ledger_records') && sql.includes('updated_at > ?')) {
        return [localRecordForPush];
      }
      return [];
    });
    dbMock.getFirstAsync.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM ledger_records')) {
        return {
          id: 7,
          updated_at: 100,
          amount: 5,
          category: 'food',
          type: 'expense',
          note: '我改过',
          date: '2026-12-06',
          reimbursable: 0,
          deleted: 0,
          manual_edit: 1,
        };
      }
      return null;
    });
    mocks.apiSyncPull.mockResolvedValue({
      serverTime: 5000,
      serverSeq: 9,
      changes: {
        records: [
          {
            uuid: 'rule-edit-0001@2026-12-06',
            userId: 99,
            amount: 100,
            category: 'housing',
            type: 'expense',
            note: '房租',
            date: '2026-12-06',
            timestamp: 1000,
            reimbursable: 0,
            reimbursed: 0,
            updatedAt: 4000,
            deleted: 0,
          },
        ],
        recurring: [],
        customCategories: [],
      },
    });

    const result = await runSync();

    expect(result.ok).toBe(true);
    expect(result.pulled).toBe(1);
    // 发现规则原值覆盖后，同一轮同步里会立刻再推一次用户版本
    expect(mocks.apiSyncPush).toHaveBeenCalledTimes(2);
    const pushedChanges = mocks.apiSyncPush.mock.calls[0][2] as {
      records: { manualEdit?: number }[];
    };
    expect(pushedChanges.records[0].manualEdit).toBe(1);
    expect(result.pushed).toBe(2);
    // 不允许把规则原值写进本地
    const inserted = dbMock.runAsync.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO ledger_records'),
    );
    expect(inserted).toHaveLength(0);
    // 本地版本顶到服务端之上，下一轮推送会把用户的版本发回去
    const bumped = dbMock.runAsync.mock.calls.find(([sql]) =>
      String(sql).includes('SET updated_at = MAX(?, updated_at + 1) WHERE id = ?'),
    );
    expect(bumped).toBeTruthy();
    expect(bumped?.[1]).toEqual([4000, 7]);
  });
});
