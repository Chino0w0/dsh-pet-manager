/**
 * 电脑管家子页签 3：Everything 文件检索与 AI 文件整理（Dry-Run 预览 + 撤销回滚）。
 *
 * 严格遵循「先生成 Dry-Run 方案 → 展示冲突与操作明细 → 用户确认执行 → 写入撤销日志支持一键回滚」流程。
 * @module dsh-pet/src/standalone/settings-page/script/manager-organizer
 */

/** 生成「文件检索与 AI 整理」子页签渲染脚本片段。 */
export function managerOrganizerScript(): string {
  return `
function mgrConflictMeta(conflict) {
  if (!conflict || conflict === 'none') return { label: '无冲突', tone: 'safe' };
  if (conflict === 'target-exists') return { label: '目标已存在', tone: 'danger' };
  if (conflict === 'duplicate-target') return { label: '目标重名', tone: 'danger' };
  return { label: '源文件缺失', tone: 'caution' };
}

function mgrUndoStatusMeta(status) {
  if (status === 'applied') return { label: '可撤销', tone: 'info' };
  if (status === 'rolled-back') return { label: '已撤销', tone: 'safe' };
  return { label: '部分撤销', tone: 'caution' };
}

function mgrBuildEverythingCard() {
  const evCfg = (mgrState.config && mgrState.config.everything) || {
    enabled: true,
    mode: 'auto',
    cliPath: '',
    httpUrl: '',
    timeoutMs: 8000,
  };
  const draft = {
    enabled: Boolean(evCfg.enabled),
    mode: evCfg.mode || 'auto',
    cliPath: evCfg.cliPath || '',
    httpUrl: evCfg.httpUrl || '',
  };
  const statusObj = mgrState.everythingStatus;
  const statusEl = make('p', { class: 'status', id: 'mgr-ev-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.evStatus.text) setStatus(statusEl, mgrState.evStatus.text, mgrState.evStatus.kind);

  const connBar = make('div', { class: 'mgrSummaryBar' }, [
    make('span', null, [
      make('span', { text: '检索引擎状态：' }),
      statusObj
        ? mgrBadge(
            statusObj.available ? '已接入 ' + statusObj.backend : '自动回退 ' + statusObj.backend,
            statusObj.available ? 'safe' : 'caution',
          )
        : mgrBadge('未探测', 'muted'),
      make('span', { class: 'hintInline', text: statusObj && statusObj.message ? ' · ' + statusObj.message : '' }),
    ]),
    make('button', {
      type: 'button',
      class: 'btn mgrBtnSm',
      id: 'mgr-ev-probe',
      text: '重新探测',
      onClick: () => {
        const dir=(mgrState.searchDir||mgrState.orgRootDir||'').trim();
        if(!dir){setStatus(statusEl,'请先填写本机受管目录，再重新探测。','error');return}
        void callApi('GET','/manager/files/everything-status?'+new URLSearchParams({dir:dir}).toString()).then(res=>{mgrState.everythingStatus=res.status;renderManagerPanel()},error=>setStatus(statusEl,String(error),'error'));
      },
    }),
  ]);

  const enableBox = make('input', { type: 'checkbox', id: 'mgr-ev-enabled', checked: draft.enabled });
  enableBox.addEventListener('change', () => {
    draft.enabled = enableBox.checked;
  });

  const modeSelect = createSelect(
    [
      { value: 'auto', label: '自动探测（本机 CLI → 有界遍历）' },
      { value: 'http', label: 'Everything HTTP（仅显式回环）' },
      { value: 'cli', label: 'Everything CLI（es.exe）' },
      { value: 'native', label: '仅本地目录遍历' },
    ],
    draft.mode,
    (picked) => {
      draft.mode = picked;
    },
  );
  modeSelect.root.id = 'mgr-ev-mode';

  const cliInput = make('input', {
    type: 'text',
    id: 'mgr-ev-cli',
    value: draft.cliPath,
    placeholder: '可选：自定义 es.exe 绝对路径，留空自动查找',
    onInput: () => {
      draft.cliPath = cliInput.value.trim();
    },
  });
  const httpInput = make('input', {
    type: 'url',
    id: 'mgr-ev-http',
    value: draft.httpUrl,
    placeholder: '例如 http://127.0.0.1:8080',
    onInput: () => {
      draft.httpUrl = httpInput.value.trim();
    },
  });

  const saveBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-ev-save',
    text: '保存检索配置',
    onClick: async () => {
      saveBtn.disabled = true;
      mgrState.evStatus = { text: '正在保存 Everything 检索配置…', kind: '' };
      setStatus(statusEl, mgrState.evStatus.text);
      try {
        const res = await callApi('PUT', '/manager/config', { everything: draft });
        if (res && res.config) mgrState.config = res.config;
        mgrState.evStatus = { text: '检索配置已保存。', kind: 'ok' };
        setStatus(statusEl, mgrState.evStatus.text, 'ok');
        await mgrRefreshEverythingStatus();
      } catch (error) {
        mgrState.evStatus = { text: (error && error.message) || String(error), kind: 'error' };
        setStatus(statusEl, mgrState.evStatus.text, 'error');
      } finally {
        saveBtn.disabled = false;
      }
    },
  });

  return card('Everything 文件检索连接', '未安装 Everything 时自动无缝降级为纯 Node 本地检索。', [
    connBar,
    make('label', { class: 'rowCheck' }, [
      enableBox,
      make('span', { class: 'rowCheckText' }, [
        make('span', { class: 'rowCheckTitle', text: '启用 Everything 加速检索' }),
        make('span', { class: 'rowCheckHint', text: '关闭后始终走本地目录遍历' }),
      ]),
    ]),
    make('div', { class: 'grid2' }, [
      make('div', { class: 'field' }, [make('span', { class: 'fieldLabel', text: '检索通道模式' }), modeSelect.root]),
      fieldRow('mgr-ev-http', 'HTTP Server 地址', httpInput),
    ]),
    fieldRow('mgr-ev-cli', 'es.exe 路径', cliInput),
    make('div', { class: 'footer' }, [statusEl, saveBtn]),
  ]);
}

function mgrBuildSearchCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-search-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.searchStatus.text) setStatus(statusEl, mgrState.searchStatus.text, mgrState.searchStatus.kind);

  const queryInput = make('input', {
    type: 'text',
    id: 'mgr-file-query',
    class: 'mgrGrow',
    value: mgrState.searchQuery,
    placeholder: '输入文件名关键字（如 周报、.pdf、.lnk）',
    onInput: () => {
      mgrState.searchQuery = queryInput.value;
    },
  });
  const dirInput = make('input', {
    type: 'text',
    id: 'mgr-file-dir',
    class: 'mgrGrow',
    value: mgrState.searchDir,
    placeholder: '必填：受管根目录（如 C:\\Users\\Me\\Desktop）',
    onInput: () => {
      mgrState.searchDir = dirInput.value;
    },
  });
  const searchBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-file-search-btn',
    text: mgrState.loading.fileSearch ? '检索中…' : '立即检索',
    disabled: mgrState.loading.fileSearch,
    onClick: async () => {
      const q = mgrState.searchQuery.trim();
      if (!q || !mgrState.searchDir.trim()) {
        mgrState.searchStatus = { text: '请输入文件关键词和允许检索的本机绝对目录。', kind: 'error' };
        renderManagerPanel();
        return;
      }
      mgrState.loading.fileSearch = true;
      mgrState.searchStatus = { text: '正在检索文件…', kind: '' };
      renderManagerPanel();
      try {
        const params = new URLSearchParams({ q: q, limit: '50' });
        params.set('dir', mgrState.searchDir.trim());
        const res = await callApi('GET', '/manager/files/search?' + params.toString());
        mgrState.searchItems = (res && Array.isArray(res.items) && res.items) || [];
        mgrState.searchMode = (res && res.mode) || '';
        mgrState.searchStatus = {
          text: '找到 ' + mgrState.searchItems.length + ' 条结果' + (mgrState.searchMode ? '（通道：' + mgrState.searchMode + '）' : '') + (res && res.coverage && res.coverage.truncated ? '；仅部分覆盖：' + res.coverage.reasons.join(', ') : ''),
          kind: 'ok',
        };
      } catch (error) {
        mgrState.searchStatus = { text: (error && error.message) || String(error), kind: 'error' };
      } finally {
        mgrState.loading.fileSearch = false;
        renderManagerPanel();
      }
    },
  });

  const largeRows=make('div',{id:'mgr-large-files-result','aria-live':'polite'});
  let generation=0;dirInput.addEventListener('input',()=>{generation++;largeRows.replaceChildren()});
  const largeBtn=make('button',{type:'button',class:'btn',id:'mgr-large-files-btn',text:'查此目录的大文件',onClick:async()=>{
    const rootDir=dirInput.value.trim();largeRows.replaceChildren();if(!rootDir){setStatus(statusEl,'请先输入本机受管目录。','error');return}
    const issued=++generation;largeBtn.disabled=true;setStatus(statusEl,'正在核实大文件候选（只读）…','');
    try{const res=await callApi('POST','/manager/files/large',{rootDir:rootDir});if(issued!==generation)return;
      const items=Array.isArray(res.items)?res.items:[];setStatus(statusEl,'大文件候选 '+items.length+' 项 · '+res.backend+' · '+res.explanation,'ok');
      largeRows.replaceChildren(...items.map(item=>make('p',{class:'mgrPathCell',text:item.relativePath+' · '+mgrFormatBytes(item.sizeBytes)})));
    }catch(error){if(issued===generation)setStatus(statusEl,(error&&error.message)||String(error),'error')}finally{largeBtn.disabled=false}
  }});
  const kids = [make('div', { class: 'mgrToolbar' }, [queryInput, dirInput, searchBtn,largeBtn]), statusEl,largeRows];
  if (mgrState.searchItems.length > 0) {
    const tbody = make('tbody');
    for (const item of mgrState.searchItems) {
      tbody.append(
        make('tr', null, [
          make('td', { text: item.name || '' }),
          make('td', { text: item.isDirectory ? '文件夹' : item.extension || '文件' }),
          make('td', { text: item.isDirectory ? '-' : mgrFormatBytes(item.sizeBytes || 0) }),
          make('td', { class: 'mgrPathCell', text: item.path || '' }),
        ]),
      );
    }
    kids.push(
      make('div', { class: 'mgrTableWrap' }, [
        make('table', { class: 'mgrTable' }, [
          make('thead', null, [
            make('tr', null, [
              make('th', { text: '文件名' }),
              make('th', { text: '类型' }),
              make('th', { text: '大小' }),
              make('th', { text: '完整路径' }),
            ]),
          ]),
          tbody,
        ]),
      ]),
    );
  }
  return card('实时文件搜索', '快速定位散落在桌面、下载或项目目录中的文档与大文件。', kids);
}

function mgrBuildOrganizerPlanCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-org-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.orgStatus.text) setStatus(statusEl, mgrState.orgStatus.text, mgrState.orgStatus.kind);

  const rootInput = make('input', {
    type: 'text',
    id: 'mgr-org-root',
    value: mgrState.orgRootDir,
    placeholder: '输入待整理沙箱目录（例如 C:\\Users\\Me\\Desktop）',
    onInput: () => {
      mgrState.orgRootDir = rootInput.value;
    },
  });
  const instrInput = make('input', {
    type: 'text',
    id: 'mgr-org-instruction',
    value: mgrState.orgInstruction,
    placeholder: '可选：归类要求（如“按工作文档、报表、软件快捷方式、安装包分类”）',
    onInput: () => {
      mgrState.orgInstruction = instrInput.value;
    },
  });
  const inspectBox = make('input', { type: 'checkbox', id: 'mgr-org-inspect', checked: mgrState.orgInspectDocs });
  inspectBox.addEventListener('change', () => {
    mgrState.orgInspectDocs = inspectBox.checked;
  });

  const previewBtn=make('button',{type:'button',class:'btn',id:'mgr-org-local-preview',text:'仅在本机预览',onClick:async()=>{
    const rootDir=mgrState.orgRootDir.trim();if(!rootDir){setStatus(statusEl,'请输入受管目录。','error');return}
    previewBtn.disabled=true;
    try{const res=await callApi('POST','/manager/organizer/scan',{rootDir:rootDir,inspectDocs:false,maxFiles:200});
      const summary=res.summary;const sample=summary.representativeFiles.slice(0,5).map(entry=>entry.name).join('、');
      setStatus(statusEl,'本机预览（未调用模型、未摘录正文）：'+summary.totalFiles+' 个文件，'+summary.totalBytes+' 字节。'+(sample?'样本：'+sample+'。':'')+(summary.truncated?'仅部分覆盖。':''),'ok');
    }catch(error){setStatus(statusEl,(error&&error.message)||String(error),'error')}finally{previewBtn.disabled=false}
  }});
  const disclosureArea = make('div', {id:'mgr-org-disclosure'});
  let ticket=0;
  const dismiss=()=>{ticket++;disclosureArea.replaceChildren()};
  rootInput.addEventListener('input',dismiss);instrInput.addEventListener('input',dismiss);inspectBox.addEventListener('change',dismiss);
  const planBtn = make('button', {type:'button',class:'btn primary',id:'mgr-org-plan-btn',text:'预览将发送的内容',onClick:async()=>{
    dismiss();const generation=ticket;const rootDir=mgrState.orgRootDir.trim();if(!rootDir){setStatus(statusEl,'请先输入目标整理目录路径。','error');return}
    const body={rootDir:rootDir,inspectDocs:mgrState.orgInspectDocs};if(mgrState.orgInstruction.trim())body.instruction=mgrState.orgInstruction.trim();
    planBtn.disabled=true;setStatus(statusEl,'仅在本机准备内容，尚未调用模型。','');
    try{const response=await callApi('POST','/manager/organizer/disclosure',body);const d=response&&response.disclosure;
      if(generation!==ticket)return;if(!d||!d.disclosureId||typeof d.preview!=='string'||!d.preview||typeof d.recipient!=='string'||!d.recipient||!Number.isFinite(d.expiresAtMs))throw new Error('缺少有效外发预览，未调用模型');
      const content=make('pre',{id:'mgr-org-disclosure-preview',text:d.preview,tabindex:'0'});
      const send=make('button',{type:'button',class:'btn primary',id:'mgr-org-disclosure-send',text:'仅同意发送以上内容',onClick:async()=>{
        if(generation!==ticket)return;dismiss();if(Date.now()>=d.expiresAtMs){setStatus(statusEl,'预览已过期，请重新预览。','error');return}
        planBtn.disabled=true;setStatus(statusEl,'正在生成 Dry-Run 方案…','');
        try{const res=await callApi('POST','/manager/organizer/ai-plan',{disclosureId:d.disclosureId,consentToModel:true});mgrState.orgPlan=res.plan;mgrState.orgStatus={text:'方案已生成，未移动任何文件。',kind:'ok'};renderManagerPanel()}
        catch(error){setStatus(statusEl,(error&&error.message)||String(error),'error')}finally{planBtn.disabled=false}
      }});
      const cancel=make('button',{type:'button',class:'btn',id:'mgr-org-disclosure-cancel',text:'取消发送',onClick:()=>{dismiss();setStatus(statusEl,'已取消，未调用模型。','')}});
      disclosureArea.replaceChildren(make('details',{open:true},[make('summary',{text:'完整外发预览 · 接收方：'+d.recipient}),content,cancel,send]));
      setStatus(statusEl,'尚未发送。请核对接收方与完整内容。','');
    }catch(error){setStatus(statusEl,(error&&error.message)||String(error),'error')}finally{planBtn.disabled=false}
  }});

  const plan = mgrState.orgPlan;
  const execBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-org-exec-btn',
    text: mgrState.loading.orgExec ? '执行中…' : '确认执行整理',
    disabled: mgrState.loading.orgExec || !plan || !Array.isArray(plan.operations) || plan.operations.length === 0,
    onClick: async () => {
      const ok = await confirmDialog({
        title: '确认执行文件整理',
        text:
          '将在沙箱目录「' +
          plan.rootDir +
          '」内执行 ' +
          plan.operations.length +
          ' 项归类操作（不删除任何文件，全部写入撤销日志可一键回滚）。是否继续？',
        confirmLabel: '开始整理',
      });
      if (!ok) return;
      mgrState.loading.orgExec = true;
      mgrState.orgStatus = { text: '正在安全执行整理并记录撤销日志…', kind: '' };
      renderManagerPanel();
      try {
        const res = await callApi('POST', '/manager/organizer/execute', {
          rootDir: plan.rootDir,
          plan: plan,
          dryRun: false,
        });
        const batchNote = res && res.batchId ? '（撤销批次：' + res.batchId + '）' : '';
        mgrState.orgStatus = { text: '文件整理已完成' + batchNote + '，可在下方随时一键回滚。', kind: 'ok' };
        mgrState.orgPlan = null;
        await mgrRefreshUndoLogs();
      } catch (error) {
        mgrState.orgStatus = { text: (error && error.message) || String(error), kind: 'error' };
      } finally {
        mgrState.loading.orgExec = false;
        renderManagerPanel();
      }
    },
  });

  const kids = [
    fieldRow('mgr-org-root', '目标沙箱目录', rootInput, '所有操作严格限制在该目录内部，严禁越界或删除文件。'),
    fieldRow('mgr-org-instruction', '整理偏好指令（可选）', instrInput),
    make('label', { class: 'rowCheck' }, [
      inspectBox,
      make('span', { class: 'rowCheckText' }, [
        make('span', { class: 'rowCheckTitle', text: '读取轻量文档摘要辅助分类' }),
        make('span', { class: 'rowCheckHint', text: '默认关闭。开启后在本机读取摘要；仅在另行确认外发后才发送给模型。' }),
      ]),
    ]),
    make('div', { class: 'mgrToolbar' }, [previewBtn, planBtn, execBtn]),
    disclosureArea,
    statusEl,
  ];

  if (plan) {
    kids.push(
      make('div', { class: 'mgrSummaryBar' }, [
        make('span', { text: '方案概述：' + (plan.summary || '共 ' + (plan.operations || []).length + ' 项操作') }),
        plan.conflictCount > 0 ? mgrBadge('冲突 ' + plan.conflictCount + ' 处', 'danger') : mgrBadge('无冲突', 'safe'),
      ]),
    );
    const list = make('div', { class: 'mgrList', id: 'mgr-org-preview-list' });
    for (const op of plan.operations || []) {
      const cMeta = mgrConflictMeta(op.conflict);
      list.append(
        make('div', { class: 'mgrListItem' }, [
          make('div', { class: 'mgrListMain' }, [
            make('div', { class: 'mgrListTitle' }, [
              mgrBadge(op.op, 'info'),
              mgrBadge(op.category || '未分类', 'muted'),
              mgrBadge(cMeta.label, cMeta.tone),
            ]),
            make('p', {
              class: 'mgrListSub mgrMono',
              text: op.from ? op.from + ' → ' + op.to : op.to,
            }),
            make('p', {
              class: 'mgrListSub',
              text: (op.reason || '') + (op.conflictDetail ? '（冲突详情：' + op.conflictDetail + '）' : ''),
            }),
          ]),
        ]),
      );
    }
    kids.push(list);
  }

  return card('AI 文件智能整理（Dry-Run 预览）', '先预演后执行，每一步均可逆撤销。', kids);
}

function mgrBuildUndoCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-undo-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.undoStatus.text) setStatus(statusEl, mgrState.undoStatus.text, mgrState.undoStatus.kind);

  const refreshBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-undo-refresh',
    text: '刷新撤销历史',
    onClick: () => {
      void mgrRefreshUndoLogs();
    },
  });

  const list = make('div', { class: 'mgrList', id: 'mgr-undo-list' });
  if (mgrState.undoBatches.length === 0) {
    list.append(make('p', { class: 'empty', text: '暂无文件整理历史批次。' }));
  } else {
    for (const batch of mgrState.undoBatches) {
      const meta = mgrUndoStatusMeta(batch.status);
      const disabled = batch.status === 'rolled-back';
      const rollbackBtn = make('button', {
        type: 'button',
        class: 'btn mgrBtnSm',
        text: disabled ? '已回滚' : '一键撤销回滚',
        disabled: disabled,
        onClick: async () => {
          const ok = await confirmDialog({
            title: '确认逆序回滚整理批次',
            text: '将按逆序还原批次「' + batch.id + '」中的 ' + (batch.actions ? batch.actions.length : 0) + ' 项操作，目标冲突时拒绝覆盖。',
            confirmLabel: '执行回滚',
          });
          if (!ok) return;
          try {
            const res = await callApi('POST', '/manager/organizer/rollback', { batchId: batch.id, dryRun: false });
            const r = (res && res.result) || {};
            const restored = Number(r.restoredCount) || 0;
            const skipped = Number(r.skippedCount) || 0;
            const failed = Number(r.failedCount) || 0;
            const hasIssue = r.ok === false || failed > 0 || r.status === 'partial-rollback';
            const detail = '已还原 ' + restored + ' 项，跳过 ' + skipped + ' 项，失败 ' + failed + ' 项';
            mgrState.undoStatus = {
              text: r.message ? r.message + '（' + detail + '）' : (hasIssue ? '回滚未全部完成：' : '回滚完成：') + detail,
              kind: hasIssue ? 'error' : 'ok',
            };
            await mgrRefreshUndoLogs();
          } catch (error) {
            mgrState.undoStatus = { text: (error && error.message) || String(error), kind: 'error' };
            renderManagerPanel();
          }
        },
      });
      list.append(
        make('div', { class: 'mgrListItem' }, [
          make('div', { class: 'mgrListMain' }, [
            make('div', { class: 'mgrListTitle' }, [
              make('span', { class: 'mgrMono', text: batch.id }),
              mgrBadge(meta.label, meta.tone),
              mgrBadge((batch.actions ? batch.actions.length : 0) + ' 步操作', 'muted'),
            ]),
            make('p', { class: 'mgrListSub', text: (batch.summary || '文件整理批次') + ' · ' + (batch.rootDir || '') }),
            make('p', { class: 'mgrListSub', text: '时间：' + (batch.createdAt || '') }),
          ]),
          rollbackBtn,
        ]),
      );
    }
  }
  return card('历史批次与一键撤销', '所有非预演整理均自动落盘 undo-log，支持逆序安全还原。', [
    make('div', { class: 'mgrToolbar' }, [refreshBtn]),
    statusEl,
    list,
  ]);
}

function renderManagerOrganizerTab(container) {
  container.append(mgrBuildEverythingCard(), mgrBuildSearchCard(), mgrBuildOrganizerPlanCard(), mgrBuildUndoCard());
}
`;
}
