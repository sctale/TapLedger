import type { LedgerInfo } from './serverTypes';

/**
 * 选择当前账本。
 *
 * 产品语义：加入家庭后默认进入家庭共享账本，但用户手动选过个人账本时必须尊重选择。
 * 因此“未显式选择 + 有家庭”优先家庭；显式选择则优先保存且仍可访问的账本。
 */
export function chooseActiveLedger(
  ledgers: LedgerInfo[],
  savedId: number,
  explicit: boolean,
): LedgerInfo | null {
  const saved = ledgers.find((l) => l.id === savedId);
  if (explicit && saved) return saved;

  const family = ledgers.find((l) => l.type === 'family');
  if (family) return family;

  if (saved) return saved;
  return ledgers.find((l) => l.type === 'personal') ?? null;
}
