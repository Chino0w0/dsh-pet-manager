/**
 * 电脑管家子页签 1：一键电脑体检、实时硬件指标展示与独立监控开关。
 *
 * 作为设置页脚本片段拼进 IIFE，只消费 manager.ts 提供的 mgrState / mgrBadge / mgrFormat* 与 core.ts 的 make / callApi。
 * 温度不可用或开关关闭时展示清晰说明，不抛出异常。
 * @module dsh-pet/src/standalone/settings-page/script/manager-monitor
 */

/** 生成「体检与监控」子页签渲染脚本片段。 */
export function managerMonitorScript(): string {
  return `
function mgrGradeLabel(grade) {
  if (grade === 'unknown') return '数据不足';
  if (grade === 'excellent') return '状态极佳';
  if (grade === 'good') return '状态良好';
  if (grade === 'attention') return '建议优化';
  return '急需处理';
}

function mgrHealthStatusTone(status) {
  if (status === 'ok') return 'safe';
  if (status === 'warning') return 'caution';
  if (status === 'critical') return 'danger';
  return 'muted';
}

function mgrHealthStatusLabel(status) {
  if (status === 'ok') return '正常';
  if (status === 'warning') return '偏高';
  if (status === 'critical') return '告警';
  return '已跳过';
}

function mgrJumpFromHealthAction(actionId) {
  if (actionId === 'clean-junk') selectManagerTab('cleaner');
  else if (actionId === 'manage-startup' || actionId === 'manage-context-menu') selectManagerTab('startup');
  else if (actionId === 'open-processes') selectManagerTab('processes');
}

function mgrMetricTile(label, value, sub, percent) {
  const kids = [
    make('div', { class: 'mgrMetricLabel', text: label }),
    make('div', { class: 'mgrMetricValue', text: value }),
    sub ? make('div', { class: 'mgrMetricSub', text: sub }) : null,
  ];
  if (typeof percent === 'number' && Number.isFinite(percent)) {
    const bar = make('progress', { class: 'mgrProgress', max: '100', value: String(Math.min(100, Math.max(0, percent))) });
    kids.push(bar);
  }
  return make('div', { class: 'mgrMetricCard' }, kids);
}

function mgrBuildHealthCard() {
  const report = mgrState.health;
  const statusEl = make('p', { class: 'status', id: 'mgr-health-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.healthStatus.text) setStatus(statusEl, mgrState.healthStatus.text, mgrState.healthStatus.kind);
  const runBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-health-run',
    text: mgrState.loading.health ? '体检中…' : '一键电脑体检',
    disabled: mgrState.loading.health,
    onClick: () => {
      void mgrRefreshHealth(true);
    },
  });

  const scoreText = report && report.score != null ? String(report.score) : '--';
  const grade = report ? report.grade : 'good';
  const ring = make('div', { class: 'mgrScoreRing', 'data-grade': grade }, [
    make('span', { class: 'mgrScoreNum', id: 'mgr-health-score', text: scoreText }),
    make('span', { class: 'mgrScoreGrade', text: report ? mgrGradeLabel(grade) : '等待体检' }),
  ]);

  const headline = report ? report.headline : '点击「一键电脑体检」全面评估 CPU、内存、磁盘、垃圾与启动项健康度。';
  const subText = report
    ? '已观察 ' + (report.checkedCount ?? 0) + '/7 项 · 需关注 ' + report.issueCount + ' 个 · 最近体检：' + mgrFormatTime(report.checkedAtMs)
    : '体检结果只在本机计算，不上传任何隐私信息。';

  const hero = make('div', { class: 'mgrHero' }, [
    ring,
    make('div', { class: 'mgrHeroBody' }, [
      make('p', { class: 'mgrHeroHeadline', text: headline }),
      make('p', { class: 'cardHint', text: subText }),
      make('div', { class: 'mgrHeroActions' }, [runBtn, statusEl]),
    ]),
  ]);

  const itemsList = make('div', { class: 'mgrList' });
  if (report && Array.isArray(report.items)) {
    for (const item of report.items) {
      const actionBtn =
        item.suggestion && item.suggestion.actionId && item.suggestion.actionId !== 'check-cooling'
          ? make('button', {
              type: 'button',
              class: 'btn mgrBtnSm',
              text: item.suggestion.label || '去处理',
              onClick: () => mgrJumpFromHealthAction(item.suggestion.actionId),
            })
          : null;
      itemsList.append(
        make('div', { class: 'mgrListItem' }, [
          make('div', { class: 'mgrListMain' }, [
            make('div', { class: 'mgrListTitle' }, [
              make('span', { text: item.title }),
              mgrBadge(mgrHealthStatusLabel(item.status), mgrHealthStatusTone(item.status)),
              item.deduction > 0 ? mgrBadge('-' + item.deduction + ' 分', 'caution') : null,
            ]),
            make('p', { class: 'mgrListSub', text: item.summary }),
            item.suggestion && item.suggestion.detail
              ? make('p', { class: 'mgrListSub', text: '建议：' + item.suggestion.detail })
              : null,
          ]),
          actionBtn,
        ]),
      );
    }
  }
  return card('一键电脑体检', '显示本次测得的指标。未检测不等于健康，右键菜单数量不影响性能判断。', [hero, itemsList]);
}

function mgrBuildMetricsCard() {
  const snap = mgrState.monitor;
  const monCfg = (mgrState.config && mgrState.config.monitor) || {};
  const refreshBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-monitor-refresh',
    text: mgrState.loading.monitor ? '采样中…' : '立即刷新指标',
    disabled: mgrState.loading.monitor,
    onClick: () => {
      void mgrRefreshMonitor(true);
    },
  });
  const monitorStatusEl = make('p', { class: 'status', id: 'mgr-monitor-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.monitorStatus.text) setStatus(monitorStatusEl, mgrState.monitorStatus.text, mgrState.monitorStatus.kind);
  const toolbar = make('div', { class: 'mgrToolbar' }, [
    refreshBtn,
    make('span', {
      class: 'hintInline',
      text: snap && snap.timestampMs ? '最近采样：' + mgrFormatTime(snap.timestampMs) : '尚未采样',
    }),
    monitorStatusEl,
  ]);

  const grid = make('div', { class: 'mgrMetricGrid' });
  if (!snap) {
    grid.append(mgrMetricTile('监控状态', monCfg.enabled === false ? '已关闭' : '等待数据', '点击上方按钮或开启总开关采样'));
  } else {
    if (snap.cpu) {
      grid.append(
        mgrMetricTile(
          'CPU 占用',
          snap.cpu.usagePercent + '%',
          snap.cpu.cores + ' 核 · ' + (snap.cpu.model || '处理器'),
          snap.cpu.usagePercent,
        ),
      );
    } else {
      grid.append(mgrMetricTile('CPU 占用', '已关闭', 'CPU 采集开关未开启'));
    }

    if (snap.memory) {
      grid.append(
        mgrMetricTile(
          '内存占用',
          snap.memory.usedPercent + '%',
          mgrFormatBytes(snap.memory.usedBytes) + ' / ' + mgrFormatBytes(snap.memory.totalBytes),
          snap.memory.usedPercent,
        ),
      );
    } else {
      grid.append(mgrMetricTile('内存占用', '已关闭', '内存采集开关未开启'));
    }

    if (snap.disk) {
      const hottest = snap.disk.hottestMount ? '最满 ' + snap.disk.hottestMount + ' ' + snap.disk.maxUsedPercent + '%' : '';
      grid.append(
        mgrMetricTile(
          '磁盘空间',
          snap.disk.usedPercent + '%',
          mgrFormatBytes(snap.disk.freeBytes) + ' 可用' + (hottest ? ' · ' + hottest : ''),
          snap.disk.usedPercent,
        ),
      );
    } else {
      grid.append(mgrMetricTile('磁盘空间', '已关闭', '磁盘采集开关未开启'));
    }

    if (snap.network) {
      grid.append(
        mgrMetricTile(
          '实时网速',
          '↓ ' + mgrFormatSpeed(snap.network.rxBytesPerSec),
          '↑ ' + mgrFormatSpeed(snap.network.txBytesPerSec) + ' · ' + snap.network.interfaceCount + ' 网卡',
        ),
      );
    } else {
      grid.append(mgrMetricTile('实时网速', '已关闭', '网络采集开关未开启'));
    }

    if (snap.temperature) {
      if (snap.temperature.available && typeof snap.temperature.celsius === 'number') {
        grid.append(
          mgrMetricTile(
            '硬件温度',
            snap.temperature.celsius + ' °C',
            '来源：' + (snap.temperature.source || '系统传感器'),
          ),
        );
      } else {
        grid.append(
          mgrMetricTile(
            '硬件温度',
            '不可用',
            snap.temperature.reason || '当前系统未暴露可读温度传感器，不影响其他监控项。',
          ),
        );
      }
    } else {
      grid.append(mgrMetricTile('硬件温度', '已关闭', '默认关闭以降低硬件探测开销，可在下方独立开启'));
    }
  }

  const extras = [toolbar, grid];
  if (snap && snap.disk && Array.isArray(snap.disk.drives) && snap.disk.drives.length > 0) {
    const driveList = make('div', { class: 'mgrList' });
    for (const drive of snap.disk.drives) {
      driveList.append(
        make('div', { class: 'mgrListItem' }, [
          make('div', { class: 'mgrListMain' }, [
            make('div', { class: 'mgrListTitle' }, [
              make('span', { text: drive.mount + (drive.label ? ' (' + drive.label + ')' : '') }),
              mgrBadge(drive.usedPercent + '%', drive.usedPercent >= 90 ? 'danger' : drive.usedPercent >= 80 ? 'caution' : 'safe'),
            ]),
            make('p', {
              class: 'mgrListSub',
              text:
                '已用 ' +
                mgrFormatBytes(drive.usedBytes) +
                ' / 总计 ' +
                mgrFormatBytes(drive.totalBytes) +
                '（剩余 ' +
                mgrFormatBytes(drive.freeBytes) +
                '）',
            }),
            make('progress', { class: 'mgrProgress', max: '100', value: String(drive.usedPercent) }),
          ]),
        ]),
      );
    }
    extras.push(driveList);
  }

  if (snap && Array.isArray(snap.alerts) && snap.alerts.length > 0) {
    const alertBox = make('div', { class: 'mgrAlertBox' });
    alertBox.textContent = '当前告警：' + snap.alerts.map((a) => a.message).join('；');
    extras.push(alertBox);
  }

  return card('实时系统监控', '各项采集模块完全独立，关闭某项后立即跳过对应探针。', extras);
}

function mgrBuildSwitchesCard() {
  const mon = (mgrState.config && mgrState.config.monitor) || {
    enabled: true,
    cpuEnabled: true,
    memoryEnabled: true,
    diskEnabled: true,
    networkEnabled: true,
    temperatureEnabled: false,
    petLinkageEnabled: true,
  };
  const draft = {
    enabled: Boolean(mon.enabled),
    cpuEnabled: Boolean(mon.cpuEnabled),
    memoryEnabled: Boolean(mon.memoryEnabled),
    diskEnabled: Boolean(mon.diskEnabled),
    networkEnabled: Boolean(mon.networkEnabled),
    temperatureEnabled: Boolean(mon.temperatureEnabled),
    petLinkageEnabled: Boolean(mon.petLinkageEnabled),
  };
  const statusEl = make('p', { class: 'status', id: 'mgr-monitor-save-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.monitorSaveStatus.text) setStatus(statusEl, mgrState.monitorSaveStatus.text, mgrState.monitorSaveStatus.kind);

  function makeSwitch(id, title, hint, key) {
    const box = make('input', { type: 'checkbox', id: id, checked: draft[key] });
    box.addEventListener('change', () => {
      draft[key] = box.checked;
    });
    return make('label', { class: 'rowCheck' }, [
      box,
      make('span', { class: 'rowCheckText' }, [
        make('span', { class: 'rowCheckTitle', text: title }),
        make('span', { class: 'rowCheckHint', text: hint }),
      ]),
    ]);
  }

  const grid = make('div', { class: 'mgrSwitchGrid' }, [
    makeSwitch('mgr-sw-enabled', '系统监控总开关', '关闭后停止后台周期采样', 'enabled'),
    makeSwitch('mgr-sw-pet', '桌宠异常联动提醒', '资源持续过载时由桌宠气泡与动作提醒', 'petLinkageEnabled'),
    makeSwitch('mgr-sw-cpu', 'CPU 占用监控', '纯内存差值采样，近零开销', 'cpuEnabled'),
    makeSwitch('mgr-sw-memory', '内存占用监控', '实时读取系统物理内存使用率', 'memoryEnabled'),
    makeSwitch('mgr-sw-disk', '磁盘空间监控', '分区容量与高占用告警', 'diskEnabled'),
    makeSwitch('mgr-sw-network', '实时网速监控', '统计活跃网卡上下行吞吐速率', 'networkEnabled'),
    makeSwitch('mgr-sw-temp', '硬件温度检测开关', '可选开启；若无传感器支持会自动降级说明', 'temperatureEnabled'),
  ]);

  const saveBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-monitor-save',
    text: '保存监控开关',
    onClick: async () => {
      saveBtn.disabled = true;
      mgrState.monitorSaveStatus = { text: '正在保存监控配置…', kind: '' };
      setStatus(statusEl, mgrState.monitorSaveStatus.text);
      try {
        const res = await callApi('PUT', '/manager/config', { monitor: draft });
        if (res && res.config) mgrState.config = res.config;
        mgrState.monitorSaveStatus = { text: '监控开关已保存并生效。', kind: 'ok' };
        setStatus(statusEl, mgrState.monitorSaveStatus.text, 'ok');
        await mgrRefreshMonitor(true);
      } catch (error) {
        mgrState.monitorSaveStatus = { text: (error && error.message) || String(error), kind: 'error' };
        setStatus(statusEl, mgrState.monitorSaveStatus.text, 'error');
      } finally {
        saveBtn.disabled = false;
      }
    },
  });

  return card('独立功能开关', '每一项监控指标均可自由开关，配置保存在本机用户目录。', [
    grid,
    make('div', { class: 'footer' }, [statusEl, saveBtn]),
  ]);
}

function renderManagerMonitorTab(container) {
  container.append(mgrBuildHealthCard(), mgrBuildMetricsCard(), mgrBuildSwitchesCard());
}
`;
}
