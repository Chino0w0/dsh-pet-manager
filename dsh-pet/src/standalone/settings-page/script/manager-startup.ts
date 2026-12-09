/** 登录启动项和经典菜单的具体条目预览、确认与反馈。 */
/** 生成「启动项与右键菜单」子页签渲染脚本片段。 */
export function managerStartupScript(): string {
  return `
const MGR_STARTUP_SOURCE_LABELS = {
  'registry-hkcu': '当前用户注册表',
  'registry-hklm': '系统级注册表 (HKLM)',
  'folder-user': '用户启动文件夹',
  'folder-common': '公共启动文件夹',
};

const MGR_CTX_CATEGORIES = [
  { id: 'all', label: '全部' },
  { id: 'file', label: '文件右键' },
  { id: 'folder', label: '文件夹右键' },
  { id: 'desktop', label: '目录空白处' },
  { id: 'shellex', label: 'Shell 扩展' },
];

function mgrCtxCategoryLabel(cat) {
  for (let i = 0; i < MGR_CTX_CATEGORIES.length; i++) {
    if (MGR_CTX_CATEGORIES[i].id === cat) return MGR_CTX_CATEGORIES[i].label;
  }
  return cat || '';
}

function mgrFormatControlFailure(res, fallback) {
  const msg = (res && res.message) || fallback;
  if (res && res.requiresAdmin) return '需要管理员权限：' + msg + '（请以管理员身份重新启动桌宠）';
  return msg;
}

async function mgrConfirmControlItem(item, isMenu) {
  if (item.protected || item.readOnlyReason || !item.revision) return false;
  const action = item.enabled ? '禁用' : '撤销禁用';
  const effect = isMenu ? '只影响资源管理器经典菜单（Windows 11 的“显示更多选项”）。' : '只影响下一次登录，不会停止已运行程序。';
  return confirmDialog({ title: action + '「' + (item.label || item.name) + '」？',
    text: [(isMenu ? (item.owner || '未核实') + ' / ' + item.hive : MGR_STARTUP_SOURCE_LABELS[item.source]), item.registryPath || item.location,
      item.command, effect, item.enabled ? '先记录原状态；若检测到外部变更则不会覆盖。' : '只撤销本工具的记录。'].filter(Boolean).join(' · '),
    confirmLabel: '确认' + action, danger: item.enabled });
}

function mgrBuildStartupCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-startup-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.startupStatus.text) setStatus(statusEl, mgrState.startupStatus.text, mgrState.startupStatus.kind);

  const refreshBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-startup-refresh',
    text: mgrState.loading.startup ? '扫描中…' : '刷新启动项',
    disabled: mgrState.loading.startup,
    onClick: () => {
      mgrState.startupStatus = {text:'',kind:''}; void mgrRefreshStartup();
    },
  });

  const kids = [make('div', { class: 'mgrToolbar' }, [refreshBtn]), statusEl];
  if (mgrState.startupItems.length === 0) {
    kids.push(make('p', { class: 'empty', text: mgrState.loading.startup ? '正在读取…' : mgrState.startupStatus.kind === 'error' ? '读取或核对未完成，请刷新。' : '已扫描的登录启动来源中没有条目。' }));
  } else {
    const tbody = make('tbody');
    for (const item of mgrState.startupItems) {
      const nextEnabled = !item.enabled;
      const toggleBtn = make('button', {
        'data-startup-id': item.id,
        type: 'button',
        class: item.enabled ? 'btn mgrBtnSm' : 'btn primary mgrBtnSm',
        text: item.readOnlyReason || !item.revision ? '只读' : item.enabled ? '预览禁用' : '预览撤销',
        disabled: !!item.readOnlyReason || !item.revision || mgrState.loading.startup || mgrState.startupStatus.kind === 'error',
        onClick: async () => {
          if (toggleBtn.disabled || !(await mgrConfirmControlItem(item, false))) return;
          toggleBtn.disabled = true;
          try {
            const res = await callApi('POST', '/manager/startup/toggle', { id: item.id, enabled: nextEnabled, confirmed: true, revision: item.revision });
            if (res && res.ok === false) {
              mgrState.startupStatus = { text: (res.requiresAdmin ? '需要管理员权限；此界面不提升权限。' : '') + (res.message || '操作失败，请刷新。'), kind: 'error' };
              renderManagerPanel();
              return;
            }
            mgrState.startupStatus = {
              text: (res && res.message) || (nextEnabled ? '已恢复启动项' : '已禁用启动项'),
              kind: 'ok',
            };
            await mgrRefreshStartup();
          } catch (error) {
            mgrState.startupStatus = { text: (error && error.message) || String(error), kind: 'error' };
            renderManagerPanel();
          }
        },
      });
      tbody.append(
        make('tr', { class: item.enabled ? '' : 'mgrDisabledRow' }, [
          make('td', { text: item.name }),
          make('td', { text: MGR_STARTUP_SOURCE_LABELS[item.source] || item.source }),
          make('td', { class: 'mgrPathCell', text: [item.command, item.location !== item.command ? item.location : ''].filter(Boolean).join(' · ') }),
          make('td', null, [
            mgrBadge(item.enabled ? '已启用' : '已禁用', item.enabled ? 'safe' : 'muted'),
            item.readOnlyReason ? make('div', {class:'hintInline', text:item.readOnlyReason}) : null,
            item.requiresAdmin ? make('span', { class: 'hintInline', text: ' 机器级，只读' }) : null,
          ]),
          make('td', null, [toggleBtn]),
        ]),
      );
    }
    kids.push(
      make('div', { class: 'mgrTableWrap' }, [
        make('table', { class: 'mgrTable', id: 'mgr-startup-table' }, [
          make('thead', null, [
            make('tr', null, [
              make('th', { text: '启动项名称' }),
              make('th', { text: '来源' }),
              make('th', { text: '启动命令 / 路径' }),
              make('th', { text: '状态' }),
              make('th', { text: '操作' }),
            ]),
          ]),
          tbody,
        ]),
      ]),
    );
  }
  return card('登录启动项管理', '覆盖当前用户与所有用户的 Run 键、启动文件夹；不包括计划任务和服务。只可撤销本工具有记录且状态未变化的项。', kids);
}

function mgrBuildContextMenuCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-ctx-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.ctxStatus.text) setStatus(statusEl, mgrState.ctxStatus.text, mgrState.ctxStatus.kind);

  const filterBar = make('div', { class: 'tabs', role: 'tablist', 'aria-label': '右键菜单分类筛选' });
  for (const cat of MGR_CTX_CATEGORIES) {
    filterBar.append(
      tabButton(cat.label, mgrState.ctxCategory === cat.id, () => {
        mgrState.ctxCategory = cat.id;
        renderManagerPanel();
      }),
    );
  }

  const refreshBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-ctx-refresh',
    text: mgrState.loading.contextMenu ? '扫描中…' : '刷新右键菜单',
    disabled: mgrState.loading.contextMenu,
    onClick: () => {
      mgrState.ctxStatus = {text:'',kind:''}; void mgrRefreshContextMenu();
    },
  });

  const filtered = mgrState.ctxItems.filter(
    (item) => mgrState.ctxCategory === 'all' || item.category === mgrState.ctxCategory || item.scene === (mgrState.ctxCategory === 'desktop' ? 'background' : mgrState.ctxCategory),
  );

  const kids = [make('div', { class: 'mgrToolbar' }, [filterBar, refreshBtn]), statusEl];
  if (filtered.length === 0) {
    kids.push(make('p', { class: 'empty', text: mgrState.loading.contextMenu ? '正在读取…' : mgrState.ctxStatus.kind === 'error' ? '读取或核对未完成，请刷新。' : '已扫描的经典菜单位置中没有该分类的条目。' }));
  } else {
    const tbody = make('tbody');
    for (const item of filtered) {
      const isProtected = item.protected === true;
      const nextEnabled = !item.enabled;
      const actionBtn = make('button', {
        type: 'button',
        class: isProtected ? 'btn ghost mgrBtnSm' : item.enabled ? 'btn mgrBtnSm' : 'btn primary mgrBtnSm',
        text: isProtected ? '系统保护' : item.readOnlyReason || !item.revision ? '只读' : item.enabled ? '预览禁用' : '预览撤销',
        disabled: isProtected || !!item.readOnlyReason || !item.revision || mgrState.loading.contextMenu || mgrState.ctxStatus.kind === 'error',
        'data-ctx-id': item.id,
        'data-protected': isProtected ? 'true' : 'false',
        onClick: async () => {
          if (actionBtn.disabled || !(await mgrConfirmControlItem(item, true))) return;
          actionBtn.disabled = true;
          try {
            const res = await callApi('POST', '/manager/context-menu/toggle', { id: item.id, enabled: nextEnabled, confirmed: true, revision: item.revision });
            if (res && res.ok === false) {
              mgrState.ctxStatus = { text: mgrFormatControlFailure(res, '操作失败'), kind: 'error' };
              renderManagerPanel();
              return;
            }
            mgrState.ctxStatus = {
              text: (res && res.message) || (nextEnabled ? '已恢复右键项' : '已安全禁用右键项'),
              kind: 'ok',
            };
            await mgrRefreshContextMenu();
          } catch (error) {
            mgrState.ctxStatus = { text: (error && error.message) || String(error), kind: 'error' };
            renderManagerPanel();
          }
        },
      });

      const rowClass = isProtected ? 'mgrProtectedRow' : item.enabled ? '' : 'mgrDisabledRow';
      tbody.append(
        make('tr', { class: rowClass }, [
          make('td', null, [
            make('div', { text: item.label || item.keyName }),
            make('div', { class: 'hintInline', text: [item.owner || '归属未核实',item.keyName,item.handlerKind].join(' · ') }),
          ]),
          make('td', null, [mgrBadge(mgrCtxCategoryLabel(item.scene === 'background' ? 'desktop' : item.scene || item.category), 'info')]),
          make('td', { class: 'mgrPathCell', text: [item.registryPath,item.command].filter(Boolean).join(' · ') }),
          make('td', null, [
            isProtected
              ? mgrBadge('系统保护', 'protected')
              : mgrBadge(item.enabled ? '已启用' : '已禁用', item.enabled ? 'safe' : 'muted'),
          ]),
          make('td', null, [actionBtn, item.readOnlyReason ? make('div', {class:'hintInline',text:item.readOnlyReason}) : null]),
        ]),
      );
    }
    kids.push(
      make('div', { class: 'mgrTableWrap' }, [
        make('table', { class: 'mgrTable', id: 'mgr-ctx-table' }, [
          make('thead', null, [
            make('tr', null, [
              make('th', { text: '菜单项' }),
              make('th', { text: '分类' }),
              make('th', { text: '注册表路径' }),
              make('th', { text: '状态' }),
              make('th', { text: '操作' }),
            ]),
          ]),
          tbody,
        ]),
      ]),
    );
  }
  return card('Windows 右键菜单管理', '仅覆盖文件、文件夹和目录空白处的经典菜单（Windows 11「显示更多选项」）；现代菜单和特定文件类型不在范围内。仅支持已识别的当前用户静态命令；动态扩展、系统及机器来源只读，不会请求提权。', kids);
}

function renderManagerStartupTab(container) {
  container.append(mgrBuildStartupCard(), mgrBuildContextMenuCard());
}
`;
}
