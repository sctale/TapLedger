import { describe, expect, it } from 'vitest';
import { chooseActiveLedger } from '../ledgerSelection';
import type { LedgerInfo } from '../serverTypes';

const personal: LedgerInfo = { id: 10, name: '爸爸的个人账本', type: 'personal', role: 'owner' };
const family: LedgerInfo = { id: 20, name: '一家人的账本', type: 'family', role: 'member' };

describe('chooseActiveLedger', () => {
  it('未显式选择且已加入家庭时，默认家庭账本（新成员/旧自动个人账本用户）', () => {
    expect(chooseActiveLedger([personal, family], personal.id, false)).toEqual(family);
  });

  it('显式选择个人账本后，即使已加入家庭也尊重用户选择', () => {
    expect(chooseActiveLedger([personal, family], personal.id, true)).toEqual(personal);
  });

  it('显式选择家庭账本后保持家庭账本', () => {
    expect(chooseActiveLedger([personal, family], family.id, true)).toEqual(family);
  });

  it('保存的账本已不可访问时回退到家庭账本', () => {
    expect(chooseActiveLedger([personal, family], 999, true)).toEqual(family);
  });

  it('没有家庭时回退到个人账本', () => {
    expect(chooseActiveLedger([personal], 999, true)).toEqual(personal);
  });

  it('没有任何可访问账本时返回 null', () => {
    expect(chooseActiveLedger([], 0, false)).toBeNull();
  });
});
