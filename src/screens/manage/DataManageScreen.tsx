import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  DeviceEventEmitter,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { COLORS, LEDGER_EVENTS, SPACING } from '../../constants';
import { getAllRecords, getTotalCount, resetPersonalLedger } from '../../database/ledgerDB';
import { exportLedgerData } from '../../utils/exportData';
import { exportCSV } from '../../utils/csvExport';
import { pickAndImportData, type ImportStrategy } from '../../utils/importData';
import { hapticError, hapticSuccess } from '../../utils/haptics';
import { useToast } from '../../hooks/useToast';
import Modal from '../../components/Modal';
import { manageStyles as styles } from './sharedStyles';

// 数据管理二级页（v0.7.0 由「数据备份」扩展；顶栏返回按钮由外层 ManageScreen 统一渲染）
export default function DataManageScreen() {
  const [totalCount, setTotalCount] = useState(0);
  const [resetModalVisible, setResetModalVisible] = useState(false);
  const [resetInput, setResetInput] = useState('');

  const { showToast } = useToast();

  const reload = useCallback(async () => {
    try {
      setTotalCount(await getTotalCount());
    } catch (e) {
      // 记录数读取失败：保留现状，并把真实原因提示出来（v0.12.3 诊断）
      const reason = e instanceof Error ? e.message : String(e);
      showToast(`数据管理加载失败：${reason}`, 'error', 8000);
    }
  }, [showToast]);

  // 挂载时加载
  useEffect(() => {
    reload();
  }, [reload]);

  // 记账/导入/同步完成均可能改变记录数，统一重载
  useEffect(() => {
    const subs = [
      DeviceEventEmitter.addListener(LEDGER_EVENTS.RECORDED, reload),
      DeviceEventEmitter.addListener(LEDGER_EVENTS.DATA_IMPORTED, reload),
      DeviceEventEmitter.addListener(LEDGER_EVENTS.SYNC_DONE, reload),
    ];
    return () => subs.forEach((s) => s.remove());
  }, [reload]);

  // ===== 备份操作 =====
  // 备份/导入都是「点了会弹系统面板」的动作：没有防重入时连点两下会叠两次分享面板
  const busyRef = useRef(false);

  const handleExport = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const result = await exportLedgerData();
      if (result.success) showToast(`已导出 ${result.count} 条记录`);
      else if (result.error) showToast(result.error, 'error');
    } finally {
      busyRef.current = false;
    }
  }, [showToast]);

  const handleExportCSV = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const records = await getAllRecords();
      const result = await exportCSV(records);
      if (result.success) showToast(`已导出 CSV（${records.length} 条）`);
      else if (result.error) showToast(result.error, 'error');
    } catch {
      showToast('导出失败', 'error');
    } finally {
      busyRef.current = false;
    }
  }, [showToast]);

  const doImport = useCallback(
    async (strategy: ImportStrategy) => {
      if (busyRef.current) return;
      busyRef.current = true;
      try {
        // pickAndImportData 内部成功后会 emit DATA_IMPORTED（含跨页刷新链）
        const result = await pickAndImportData(strategy);
        if (result.cancelled) return;
        if (result.success) {
          hapticSuccess();
          let msg = `已导入 ${result.imported} 条记录`;
          const extras: string[] = [];
          if (result.skipped > 0) extras.push(`跳过 ${result.skipped} 条无效`);
          if ((result.failed ?? 0) > 0) extras.push(`${result.failed} 项附属数据失败`);
          if (extras.length > 0) msg += `（${extras.join('，')}）`;
          showToast(msg, (result.failed ?? 0) > 0 ? 'info' : 'success');
          await reload();
        } else {
          hapticError();
          showToast(result.error ?? '导入失败', 'error');
        }
      } finally {
        busyRef.current = false;
      }
    },
    [reload, showToast],
  );

  const confirmImport = useCallback(() => {
    Alert.alert('导入数据', '选择导入方式', [
      { text: '取消', style: 'cancel' },
      { text: '合并', onPress: () => doImport('merge') },
      { text: '替换', style: 'destructive', onPress: () => doImport('replace') },
    ]);
  }, [doImport]);

  // ===== 重置个人账本 =====
  const doReset = useCallback(async () => {
    try {
      await resetPersonalLedger();
      showToast('当前账本已重置');
      DeviceEventEmitter.emit(LEDGER_EVENTS.RECORDED);
      DeviceEventEmitter.emit(LEDGER_EVENTS.CATEGORIES_CHANGED);
      DeviceEventEmitter.emit(LEDGER_EVENTS.SETTINGS_CHANGED);
      await reload();
    } catch {
      hapticError();
      showToast('重置失败', 'error');
    }
  }, [reload, showToast]);

  const confirmReset = useCallback(() => {
    if (Platform.OS === 'ios') {
      // iOS 上点「取消」回调拿到的是 undefined，直接 .trim() 会崩
      Alert.prompt('请确认', '请输入「重置」二字以确认操作', (text) => {
        if ((text ?? '').trim() === '重置') {
          doReset();
        } else {
          hapticError();
          showToast('输入错误，未执行重置', 'error');
        }
      });
    } else {
      // Android 不支持 Alert.prompt，使用带 TextInput 的底部弹窗二次确认
      setResetInput('');
      setResetModalVisible(true);
    }
  }, [doReset, showToast]);

  const handleResetModalConfirm = useCallback(() => {
    setResetModalVisible(false);
    if (resetInput.trim() === '重置') {
      doReset();
    } else {
      hapticError();
      showToast('输入错误，未执行重置', 'error');
    }
  }, [doReset, resetInput, showToast]);

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
    >
      {/* ===== 数据管理 ===== */}
      <Text style={styles.sectionTitle}>数据管理</Text>
      <View style={styles.card}>
        <View style={styles.dataRow}>
          <Text style={styles.label}>本地记录</Text>
          <Text style={styles.dataCount}>{totalCount} 条</Text>
        </View>
        <View style={styles.btnRow}>
          <Pressable
            style={[styles.actionBtn, { backgroundColor: COLORS.accent }]}
            onPress={handleExport}
            accessibilityRole="button"
          >
            <Text style={styles.actionBtnText}>导出 JSON</Text>
          </Pressable>
          <Pressable
            style={[styles.actionBtn, { backgroundColor: COLORS.income }]}
            onPress={handleExportCSV}
            accessibilityRole="button"
          >
            <Text style={styles.actionBtnText}>导出 Excel</Text>
          </Pressable>
          <Pressable
            style={[styles.actionBtn, { backgroundColor: COLORS.bgAlt }]}
            onPress={confirmImport}
            accessibilityRole="button"
          >
            <Text style={[styles.actionBtnText, { color: COLORS.text }]}>导入数据</Text>
          </Pressable>
        </View>
        <Text style={styles.hint}>JSON 完整备份（当前账本的记录 / 周期 / 报销）；Excel 供日常查看分析</Text>
      </View>

      {/* ===== 危险操作 ===== */}
      <Text style={styles.sectionTitle}>危险操作</Text>
      <View style={styles.card}>
        <View style={styles.dataRow}>
          <Text style={styles.label}>重置当前账本</Text>
        </View>
        <Text style={styles.hint}>
          清空当前账本的所有记账记录、周期规则、自定义分类，数据不可恢复；若已登录，删除会同步到你的服务器（家人端也会移除）。
        </Text>
        <Pressable
          style={[styles.actionBtn, { backgroundColor: COLORS.danger }]}
          onPress={() =>
            Alert.alert(
              '重置当前账本',
              '此操作将清空当前账本的所有记账记录、周期规则、自定义分类，数据不可恢复。确定继续吗？',
              [
                { text: '取消', style: 'cancel' },
                { text: '继续', style: 'destructive', onPress: confirmReset },
              ],
            )
          }
          accessibilityRole="button"
        >
          <Text style={styles.actionBtnText}>重置当前账本</Text>
        </Pressable>
      </View>

      {/* ===== Android 二次确认弹窗 ===== */}
      <Modal
        visible={resetModalVisible}
        title="确认重置"
        saveLabel="确认重置"
        onClose={() => setResetModalVisible(false)}
        onSave={handleResetModalConfirm}
      >
        <Text style={styles.hint}>请输入「重置」二字以确认操作</Text>
        <Text style={[styles.hint, { marginTop: SPACING.xs }]}>
          清空当前账本的所有记账记录、周期规则、自定义分类，数据不可恢复。
        </Text>
        <TextInput
          style={[styles.input, { marginTop: SPACING.md, fontSize: 18, paddingVertical: 14 }]}
          placeholder="重置"
          placeholderTextColor={COLORS.textTertiary}
          value={resetInput}
          onChangeText={setResetInput}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={handleResetModalConfirm}
        />
      </Modal>
    </ScrollView>
  );
}
