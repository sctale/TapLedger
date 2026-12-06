// 周期记账二级页面（顶栏返回按钮由外层 ManageScreen 渲染，本组件不含顶栏）
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  DeviceEventEmitter,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import {
  COLORS,
  LEDGER_EVENTS,
  RECURRING_FREQUENCIES,
  SETTING_KEYS,
  SPACING,
  findCategory,
} from '../../constants';
import {
  addRecurringRule,
  deleteRecurringRule,
  getRecurringRules,
  getSetting,
  updateRecurringRule,
  type RecurringRuleInput,
} from '../../database/ledgerDB';
import { formatMoney } from '../../utils/dateUtils';
import { hapticError, hapticLight, hapticSuccess } from '../../utils/haptics';
import { useToast } from '../../hooks/useToast';
import type { RecurringRule } from '../../types';
import RuleModal from './RuleModal';
import { manageStyles as styles } from './sharedStyles';

// sharedStyles 中缺失的行主体样式（可点击区域：图标 + 信息 + 金额）
const localStyles = StyleSheet.create({
  ruleMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
  },
});

export default function RecurringScreen() {
  const [rules, setRules] = useState<RecurringRule[]>([]);
  const [ruleModal, setRuleModal] = useState(false);
  const [editingRule, setEditingRule] = useState<RecurringRule | null>(null);
  // 当前账号 ID：规则固定到成员，列表只显示自己的（0=未登录，本地模式全部显示）
  const [currentUserId, setCurrentUserId] = useState(0);

  const { showToast } = useToast();

  // 自加载：规则（家庭账本里过滤掉家人创建的规则）
  const reload = useCallback(async () => {
    try {
      const [rs, uidRaw] = await Promise.all([getRecurringRules(), getSetting(SETTING_KEYS.SYNC_USER_ID)]);
      const uid = Number(uidRaw ?? '0') || 0;
      setCurrentUserId(uid);
      setRules(uid > 0 ? rs.filter((r) => r.userId === 0 || r.userId === uid) : rs);
    } catch {
      // 加载失败保持现状
    }
  }, []);

  // 挂载时加载；监听记账/导入/同步完成事件刷新，卸载时移除监听
  useEffect(() => {
    reload();
    const subs = [
      DeviceEventEmitter.addListener(LEDGER_EVENTS.RECORDED, reload),
      DeviceEventEmitter.addListener(LEDGER_EVENTS.DATA_IMPORTED, reload),
      DeviceEventEmitter.addListener(LEDGER_EVENTS.SYNC_DONE, reload),
      // 登录/退出与账本切换都会改变「我的规则」集合，必须重新过滤（v0.12.2）
      DeviceEventEmitter.addListener(LEDGER_EVENTS.AUTH_CHANGED, reload),
      DeviceEventEmitter.addListener(LEDGER_EVENTS.LEDGER_SCOPE_CHANGED, reload),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [reload]);

  // ===== 保存（新增/编辑） =====
  const handleSubmit = useCallback(
    async (values: RecurringRuleInput, editing: RecurringRule | null) => {
      if (!values.name.trim()) {
        hapticError();
        showToast('请输入名称', 'error');
        return;
      }
      if (!(values.amount > 0)) {
        hapticError();
        showToast('请输入有效金额', 'error');
        return;
      }
      try {
        if (editing) {
          // 编辑：合并原规则（保留 id/lastGenerated 等），enabled 以原规则为准
          await updateRecurringRule({
            ...editing,
            ...values,
            name: values.name.trim(),
            enabled: editing.enabled,
          });
          showToast('周期记账已更新');
        } else {
          // v0.12.2：新建规则立即落创建者，不再等同步时由服务端补作者
          const uidRaw = await getSetting(SETTING_KEYS.SYNC_USER_ID);
          const uid = Number(uidRaw ?? '0') || 0;
          await addRecurringRule({
            ...values,
            name: values.name.trim(),
            lastGenerated: '',
            userId: uid,
          });
          showToast('周期记账已添加');
        }
        hapticSuccess();
        setRuleModal(false);
        await reload();
      } catch {
        hapticError();
        showToast(editing ? '保存失败' : '添加失败', 'error');
      }
    },
    [reload, showToast],
  );

  // ===== 启用开关 =====
  const handleToggleRule = useCallback(
    async (rule: RecurringRule) => {
      try {
        await updateRecurringRule({ ...rule, enabled: !rule.enabled });
        hapticLight();
        await reload();
      } catch {
        hapticError();
      }
    },
    [reload],
  );

  // ===== 删除（二次确认） =====
  const handleDeleteRule = useCallback(
    (rule: RecurringRule) => {
      Alert.alert('删除周期记账', `删除「${rule.name}」？`, [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: async () => {
            try {
              await deleteRecurringRule(rule.id);
              hapticSuccess();
              await reload();
            } catch {
              hapticError();
            }
          },
        },
      ]);
    },
    [reload],
  );

  // 打开新增弹窗
  const openAdd = () => {
    setEditingRule(null);
    setRuleModal(true);
  };

  // 打开编辑弹窗（点击行主体）
  const openEdit = (rule: RecurringRule) => {
    setEditingRule(rule);
    setRuleModal(true);
  };

  return (
    <View style={styles.scroll}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.card}>
          {rules.length === 0 ? (
            <Text style={styles.emptyText}>还没有周期记账，添加工资/房租/订阅等自动记账 ✨</Text>
          ) : (
            rules.map((rule) => {
              const cat = findCategory(rule.category, rule.type);
              const freqLabel =
                RECURRING_FREQUENCIES.find((f) => f.key === rule.frequency)?.label ?? rule.frequency;
              return (
                <View key={rule.id} style={styles.ruleRow}>
                  {/* 行主体可点击 → 打开编辑弹窗；开关与删除在 Pressable 之外，保留独立行为 */}
                  <Pressable
                    style={localStyles.ruleMain}
                    onPress={() => openEdit(rule)}
                    accessibilityRole="button"
                    accessibilityLabel={`编辑周期规则${rule.name}`}
                  >
                    <View style={[styles.accIcon, { backgroundColor: `${cat.color}22` }]}>
                      <Text style={styles.accEmoji}>{cat.emoji}</Text>
                    </View>
                    <View style={styles.accInfo}>
                      <Text style={styles.accName}>{rule.name}</Text>
                      <Text style={styles.accType}>
                        {freqLabel} · {cat.label}
                      </Text>
                    </View>
                    <Text
                      style={[
                        styles.accBalance,
                        { color: rule.type === 'expense' ? COLORS.expense : COLORS.income },
                      ]}
                    >
                      {rule.type === 'expense' ? '-' : '+'}
                      {formatMoney(rule.amount)}
                    </Text>
                  </Pressable>
                  <Switch
                    value={rule.enabled}
                    onValueChange={() => handleToggleRule(rule)}
                    trackColor={{ false: COLORS.border, true: COLORS.accent }}
                    thumbColor={COLORS.white}
                    style={{ transform: [{ scale: 0.8 }] }}
                  />
                  <Pressable
                    onPress={() => handleDeleteRule(rule)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={`删除周期规则${rule.name}`}
                  >
                    <Text style={styles.accDeleteText}>✕</Text>
                  </Pressable>
                </View>
              );
            })
          )}
          <Pressable
            style={[styles.actionBtn, { backgroundColor: COLORS.accent }]}
            onPress={openAdd}
            accessibilityRole="button"
            accessibilityLabel="添加周期记账"
          >
            <Text style={styles.actionBtnText}>＋ 添加周期记账</Text>
          </Pressable>
          {currentUserId > 0 ? (
            <Text style={[styles.hint, { marginTop: SPACING.sm }]}>
              周期记账固定到成员：这里只显示我的规则，家人的规则不会在本机显示，也不会代生成流水。
            </Text>
          ) : null}
        </View>
      </ScrollView>
      <RuleModal
        visible={ruleModal}
        initialRule={editingRule}
        onClose={() => setRuleModal(false)}
        onSubmit={handleSubmit}
      />
    </View>
  );
}
