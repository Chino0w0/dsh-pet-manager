/**
 * 电脑管家子页签 5：进程管理、日常快捷控制与专注/久坐提醒器。
 *
 * 受保护的系统核心进程与自身进程禁止结束（按钮置灰），普通进程结束前必须经确认弹窗；
 * 定时关机严格限制 60–86400 秒范围，快捷工具与专注提醒均走 `/manager/*` 接口。
 * @module dsh-pet/src/standalone/settings-page/script/manager-processes
 */

/** 生成「进程与快捷工具」子页签渲染脚本片段。 */
export function managerProcessesScript(): string {
  return `
function mgrBuildProcessesCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-proc-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.procStatus.text) setStatus(statusEl, mgrState.procStatus.text, mgrState.procStatus.kind);

  const searchInput = make('input', {
    type: 'text',
    id: 'mgr-proc-search',
    class: 'mgrGrow',
    value: mgrState.procSearch,
    placeholder: '按进程名、路径、窗口标题或 PID 过滤',
    onInput: () => {
      mgrState.procSearch = searchInput.value;
    },
  });
  const sortSelect = createSelect(
    [
      { value: 'memory', label: '按内存降序' },
      { value: 'cpu', label: '按累计 CPU 时间降序' },
      { value: 'name', label: '按名称排序' },
      { value: 'pid', label: '按 PID 排序' },
    ],
    mgrState.procSortBy,
    (picked) => {
      mgrState.procSortBy = picked;
      void mgrRefreshProcesses();
    },
  );
  sortSelect.root.id = 'mgr-proc-sort';

  const refreshBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-proc-refresh',
    text: mgrState.loading.processes ? '刷新中…' : '刷新进程',
    disabled: mgrState.loading.processes,
    onClick: () => {
      void mgrRefreshProcesses();
    },
  });

  const kids = [make('div', { class: 'mgrToolbar' }, [searchInput, sortSelect.root, refreshBtn]), statusEl];
  if (mgrState.processes.length === 0) {
    kids.push(make('p', { class: 'empty', text: '暂无匹配的运行中进程。' }));
  } else {
    const tbody = make('tbody');
    for (const proc of mgrState.processes) {
      const isProtected = proc.protected === true;
      const locateBtn = make('button', {
        type: 'button',
        class: 'btn mgrBtnSm',
        text: '定位',
        disabled: !proc.exePath,
        onClick: async () => {
          try {
            const res = await callApi('POST', '/manager/processes/locate', { exePath: proc.exePath });
            mgrState.procStatus = {
              text: (res && res.message) || '已在资源管理器中打开文件位置',
              kind: res && res.ok === false ? 'error' : 'ok',
            };
            renderManagerPanel();
          } catch (error) {
            mgrState.procStatus = { text: (error && error.message) || String(error), kind: 'error' };
            renderManagerPanel();
          }
        },
      });
      const killBtn = make('button', {
        type: 'button',
        class: isProtected ? 'btn ghost mgrBtnSm' : 'btn danger mgrBtnSm',
        text: isProtected ? '系统保护' : '结束',
        disabled: isProtected,
        onClick: async () => {
          if (isProtected) return;
          const ok = await confirmDialog({
            title: '确认结束进程',
            text: '确定要强制结束进程「' + proc.name + '」（PID ' + proc.pid + '）及其子进程吗？未保存的数据将会丢失。',
            confirmLabel: '结束进程',
            danger: true,
          });
          if (!ok) return;
          try {
            const res = await callApi('POST', '/manager/processes/terminate', { pid: proc.pid });
            if (res && res.ok === false) {
              mgrState.procStatus = { text: mgrFormatControlFailure(res, '结束进程失败'), kind: 'error' };
              renderManagerPanel();
              return;
            }
            mgrState.procStatus = { text: (res && res.message) || '已结束进程', kind: 'ok' };
            await mgrRefreshProcesses();
          } catch (error) {
            mgrState.procStatus = { text: (error && error.message) || String(error), kind: 'error' };
            renderManagerPanel();
          }
        },
      });
      tbody.append(
        make('tr', { class: isProtected ? 'mgrProtectedRow' : '' }, [
          make('td', { class: 'mgrMono', text: String(proc.pid) }),
          make('td', null, [
            make('div', { text: proc.name }),
            proc.windowTitle ? make('div', { class: 'hintInline', text: proc.windowTitle }) : null,
          ]),
          make('td', { text: (proc.memoryMb || 0) + ' MB' }),
          make('td', { text: (proc.cpuSeconds || 0) + ' s' }),
          make('td', null, [
            isProtected ? mgrBadge('系统保护', 'protected') : mgrBadge('普通进程', 'safe'),
          ]),
          make('td', null, [make('div', { class: 'mgrCellActions' }, [locateBtn, killBtn])]),
        ]),
      );
    }
    kids.push(
      make('div', { class: 'mgrTableWrap' }, [
        make('table', { class: 'mgrTable', id: 'mgr-proc-table' }, [
          make('thead', null, [
            make('tr', null, [
              make('th', { text: 'PID' }),
              make('th', { text: '进程名称' }),
              make('th', { text: '内存' }),
              make('th', { text: '累计 CPU 时间' }),
              make('th', { text: '状态' }),
              make('th', { text: '操作' }),
            ]),
          ]),
          tbody,
        ]),
      ]),
    );
  }
  return card('实时进程管理', '自动识别并保护系统核心进程及桌宠自身，防止误杀导致异常。', kids);
}

function mgrBuildQuickActionsCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-quick-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.quickStatus.text) setStatus(statusEl, mgrState.quickStatus.text, mgrState.quickStatus.kind);

  async function fireQuick(action, extra) {
    try {
      const payload = Object.assign({ action: action }, extra || {});
      const res = await callApi('POST', '/manager/quick-action', payload);
      mgrState.quickStatus = {
        text: (res && res.message) || '操作已执行',
        kind: res && res.ok === false ? 'error' : 'ok',
      };
    } catch (error) {
      mgrState.quickStatus = { text: (error && error.message) || String(error), kind: 'error' };
    }
    renderManagerPanel();
  }

  function quickTile(id, title, hint, onClick) {
    return make('button', { type: 'button', class: 'mgrQuickBtn', id: id, onClick: onClick }, [
      make('span', { class: 'mgrQuickTitle', text: title }),
      make('span', { class: 'mgrQuickHint', text: hint }),
    ]);
  }

  const grid = make('div', { class: 'mgrQuickGrid' }, [
    quickTile('mgr-qa-lock', '一键锁屏', '立刻锁定当前桌面会话', () => {
      void fireQuick('lock-screen');
    }),
    quickTile('mgr-qa-taskmgr', '任务管理器', '拉起系统任务管理器', () => {
      void fireQuick('open-taskmgr');
    }),
    quickTile('mgr-qa-clip', '清空剪贴板', '立刻清除剪贴板残留内容', () => {
      void fireQuick('clear-clipboard');
    }),
    quickTile('mgr-qa-cancel-sd', '取消定时关机', '撤销尚未触发的关机倒计时', () => {
      void fireQuick('cancel-shutdown');
    }),
  ]);

  const delayInput = make('input', {
    type: 'number',
    id: 'mgr-qa-delay',
    class: 'mgrCompactNum',
    min: '60',
    max: '86400',
    value: String(mgrState.shutdownDelaySeconds),
    onInput: () => {
      mgrState.shutdownDelaySeconds = Number(delayInput.value);
    },
  });

  const scheduleBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-qa-schedule-sd',
    text: '设置定时关机',
    onClick: async () => {
      const sec = Math.trunc(Number(mgrState.shutdownDelaySeconds));
      if (!Number.isFinite(sec) || sec < 60 || sec > 86400) {
        mgrState.quickStatus = { text: '定时关机秒数必须在 60 到 86400 之间。', kind: 'error' };
        renderManagerPanel();
        return;
      }
      const ok = await confirmDialog({
        title: '确认设置定时关机',
        text: '系统将在 ' + sec + ' 秒后自动关机（可随时点「取消定时关机」撤销）。是否继续？',
        confirmLabel: '设置定时关机',
        danger: true,
      });
      if (!ok) return;
      await fireQuick('schedule-shutdown', { delaySeconds: sec });
    },
  });

  return card('日常快捷工具', '一键执行高频系统操作，所有命令均使用参数数组安全调用。', [
    grid,
    make('div', { class: 'mgrInlineRow' }, [
      make('label', { for: 'mgr-qa-delay', text: '定时关机倒计时（秒，60–86400）：' }),
      delayInput,
      scheduleBtn,
    ]),
    statusEl,
  ]);
}

function mgrBuildFocusCard() {
  const focus = mgrState.focus || {
    enabled: false,
    intervalMinutes: 45,
    breakMinutes: 5,
    message: '已经专注很久啦，起来伸个懒腰、远眺放松一下眼睛吧~',
  };
  const draft = {
    enabled: Boolean(focus.enabled),
    intervalMinutes: Number(focus.intervalMinutes) || 45,
    breakMinutes: Number(focus.breakMinutes) || 5,
    message: focus.message || '已经专注很久啦，起来伸个懒腰、远眺放松一下眼睛吧~',
  };
  const statusEl = make('p', { class: 'status', id: 'mgr-focus-status', role: 'status', 'aria-live': 'polite' });

  const enableBox = make('input', { type: 'checkbox', id: 'mgr-focus-enabled', checked: draft.enabled });
  enableBox.addEventListener('change', () => {
    draft.enabled = enableBox.checked;
  });

  const intervalInput = make('input', {
    type: 'number',
    id: 'mgr-focus-interval',
    min: '1',
    max: '480',
    value: String(draft.intervalMinutes),
    onInput: () => {
      draft.intervalMinutes = clampNumber(intervalInput.value, 1, 480, 45);
    },
  });
  const breakInput = make('input', {
    type: 'number',
    id: 'mgr-focus-break',
    min: '1',
    max: '60',
    value: String(draft.breakMinutes),
    onInput: () => {
      draft.breakMinutes = clampNumber(breakInput.value, 1, 60, 5);
    },
  });
  const msgInput = make('input', {
    type: 'text',
    id: 'mgr-focus-message',
    maxLength: '200',
    value: draft.message,
    onInput: () => {
      draft.message = msgInput.value;
    },
  });

  const saveBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-focus-save',
    text: '保存专注提醒',
    onClick: async () => {
      saveBtn.disabled = true;
      setStatus(statusEl, '正在保存专注提醒配置…');
      try {
        const res = await callApi('PUT', '/manager/focus', {
          enabled: draft.enabled,
          intervalMinutes: Math.trunc(clampNumber(draft.intervalMinutes, 1, 480, 45)),
          breakMinutes: Math.trunc(clampNumber(draft.breakMinutes, 1, 60, 5)),
          message: draft.message.trim() || '起来伸个懒腰休息一下吧~',
        });
        if (res && res.config) mgrState.focus = res.config;
        setStatus(statusEl, '专注/久坐提醒设置已保存。', 'ok');
      } catch (error) {
        setStatus(statusEl, (error && error.message) || String(error), 'error');
      } finally {
        saveBtn.disabled = false;
      }
    },
  });

  return card('专注 / 久坐护眼提醒', '定时由桌宠伸懒腰并弹气泡提醒你起身放松眼睛。', [
    make('label', { class: 'rowCheck' }, [
      enableBox,
      make('span', { class: 'rowCheckText' }, [
        make('span', { class: 'rowCheckTitle', text: '开启专注与久坐提醒' }),
        make('span', { class: 'rowCheckHint', text: '开启后按设定分钟数周期触发桌宠休息提醒' }),
      ]),
    ]),
    make('div', { class: 'grid2' }, [
      fieldRow('mgr-focus-interval', '专注间隔（分钟，1–480）', intervalInput),
      fieldRow('mgr-focus-break', '建议休息时长（分钟，1–60）', breakInput),
    ]),
    fieldRow('mgr-focus-message', '桌宠提醒文案', msgInput),
    make('div', { class: 'footer' }, [statusEl, saveBtn]),
  ]);
}

function renderManagerProcessesTab(container) {
  container.append(mgrBuildProcessesCard(), mgrBuildQuickActionsCard(), mgrBuildFocusCard());
}
`;
}
