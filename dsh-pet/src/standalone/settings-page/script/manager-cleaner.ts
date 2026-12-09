/**
 * 电脑管家子页签 2：AI 垃圾分步审查清理与外接 API Key / 模型接入配置。
 *
 * 严格遵循「先只读扫描（服务端缓存并聚类热点目录）→ AI 分步下钻审查（目录桶 + 重点单文件三级分级）→ 预演后单独确认回收或可恢复隔离」安全链路；
 * 绝不把全量扫描清单塞回 POST 请求体，彻底避免请求正文过大与模型上下文浪费；
 * 外接 API Key 只写不回显，仅展示脱敏状态 hasApiKey；do-not-delete 条目与目录桶强制禁用勾选。
 * @module dsh-pet/src/standalone/settings-page/script/manager-cleaner
 */

/** 生成「AI 垃圾清理」子页签渲染脚本片段。 */
export function managerCleanerScript(): string {
  return `
/** 原始清单只抽样展示，不自动勾选。 */
const MGR_CLEANER_VISIBLE_LIMIT = 50;

const MGR_JUNK_CATEGORIES = [
  { id: 'temp', label: '系统与用户临时文件' },
  { id: 'browser-cache', label: '浏览器安全缓存' },
  { id: 'dev-cache', label: '开发缓存（只审阅）' },
  { id: 'logs', label: '崩溃转储（只审阅）' },
  { id: 'large-files', label: '大文件扫描' },
  { id: 'duplicates', label: '重复文件检测' },
];

function mgrRiskMeta(risk) {
  if (risk === 'safe') return { label: '安全清理 (safe)', tone: 'safe' };
  if (risk === 'caution') return { label: '谨慎确认 (caution)', tone: 'caution' };
  return { label: '禁止删除 (do-not-delete)', tone: 'danger' };
}

function mgrAgeFilterLabel(ageFilter) {
  if (ageFilter === 'older-than-24h') return '仅清 24 小时前（保留活跃文件）';
  if (ageFilter === 'older-than-7d') return '仅清 7 天前';
  if (ageFilter === 'older-than-30d') return '仅清 30 天前';
  return '全量目录缓存';
}

function mgrAgentPhaseMeta(phase) {
  if (phase === 'cluster') return { label: '热点聚类', tone: 'info' };
  if (phase === 'investigate') return { label: '下钻审查', tone: 'caution' };
  if (phase === 'done') return { label: '审查完成', tone: 'safe' };
  if (phase === 'error') return { label: '审查异常', tone: 'danger' };
  return { label: '分析中', tone: 'info' };
}

function mgrApplyCleanupPlan(plan) {
  mgrState.cleanerPlan = plan || null;
  mgrState.cleanerSelected = {};
  mgrState.cleanerSelectedBuckets = {};
  if (plan && Array.isArray(plan.steps) && plan.steps.length > 0) {
    mgrState.cleanerAgentSteps = plan.steps.slice();
  }
  if (plan && Array.isArray(plan.buckets)) {
    for (const bucket of plan.buckets) {
      if (bucket.recommended && bucket.risk === 'safe' && (bucket.matchedItemCount || 0) > 0) {
        mgrState.cleanerSelectedBuckets[bucket.bucketId] = true;
      }
    }
  }
  if (plan && Array.isArray(plan.items)) {
    for (const advice of plan.items) {
      if (advice.recommended && advice.risk === 'safe') {
        mgrState.cleanerSelected[advice.path] = true;
      }
    }
  }
}

async function mgrInspectBucket(bucketId) {
  if (mgrState.cleanerInspectBucketId === bucketId && mgrState.cleanerInspectResult) {
    mgrState.cleanerInspectBucketId = '';
    mgrState.cleanerInspectResult = null;
    renderManagerPanel();
    return;
  }
  mgrState.cleanerInspectBucketId = bucketId;
  mgrState.cleanerInspectResult = null;
  renderManagerPanel();
  try {
    const res = await callApi('POST', '/manager/cleaner/inspect', {
      bucketId: bucketId,
      sortBy: 'size',
      limit: 15,
      offset: 0,
    });
    if (res && res.ok) {
      mgrState.cleanerInspectResult = res;
    } else {
      mgrState.cleanerStatus = { text: (res && res.message) || '目录明细读取失败', kind: 'error' };
      mgrState.cleanerInspectBucketId = '';
    }
  } catch (error) {
    mgrState.cleanerStatus = { text: (error && error.message) || String(error), kind: 'error' };
    mgrState.cleanerInspectBucketId = '';
  }
  renderManagerPanel();
}

function mgrBuildAiConfigCard() {
  const ai = (mgrState.config && mgrState.config.ai) || {
    mode: 'inherit',
    protocol: 'openai-compatible',
    baseUrl: '',
    model: '',
    hasApiKey: false,
  };
  const draft = {
    mode: ai.mode === 'custom' ? 'custom' : 'inherit',
    protocol: ai.protocol === 'anthropic' ? 'anthropic' : 'openai-compatible',
    baseUrl: ai.baseUrl || '',
    model: ai.model || '',
    apiKey: '',
  };
  const statusEl = make('p', { class: 'status', id: 'mgr-ai-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.aiStatus.text) setStatus(statusEl, mgrState.aiStatus.text, mgrState.aiStatus.kind);
  const customBox = make('div', { id: 'mgr-ai-custom-box', hidden: draft.mode !== 'custom' });

  const modeSelect = createSelect(
    [
      { value: 'inherit', label: '复用宿主 / DSH Agent 模型（推荐）' },
      { value: 'custom', label: '独立外接 API Key（DeepSeek / OpenAI 兼容 / Anthropic）' },
    ],
    draft.mode,
    (picked) => {
      draft.mode = picked;
      customBox.hidden = picked !== 'custom';
    },
  );
  modeSelect.root.id = 'mgr-ai-mode';

  const protoSelect = createSelect(
    [
      { value: 'openai-compatible', label: 'OpenAI 兼容接口（DeepSeek 选此项）' },
      { value: 'anthropic', label: 'Anthropic 接口' },
    ],
    draft.protocol,
    (picked) => {
      draft.protocol = picked;
    },
  );
  protoSelect.root.id = 'mgr-ai-protocol';

  const baseUrlInput = make('input', {
    type: 'url',
    id: 'mgr-ai-base-url',
    value: draft.baseUrl,
    placeholder: 'https://api.deepseek.com/v1',
    onInput: () => {
      draft.baseUrl = baseUrlInput.value.trim();
    },
  });
  const modelInput = make('input', {
    type: 'text',
    id: 'mgr-ai-model',
    value: draft.model,
    placeholder: '例如 deepseek-chat / deepseek-reasoner',
    onInput: () => {
      draft.model = modelInput.value.trim();
    },
  });
  const apiKeyInput = make('input', {
    type: 'password',
    id: 'mgr-ai-apikey',
    value: '',
    autocomplete: 'new-password',
    placeholder: ai.hasApiKey ? '已保存 · 留空则保留现有密钥' : '输入独立 API Key（只落本机，不回显）',
    onInput: () => {
      draft.apiKey = apiKeyInput.value.trim();
    },
  });

  const keyState = make('span', {
    class: 'hintInline',
    id: 'mgr-ai-key-state',
    text: ai.hasApiKey ? '已保存 · 不回显' : '尚未设置',
  });

  const clearKeyBtn = make('button', {
    type: 'button',
    class: 'btn ghost mgrBtnSm',
    id: 'mgr-ai-clear-key',
    text: '清除已保存密钥',
    hidden: !ai.hasApiKey,
    onClick: async () => {
      const ok = await confirmDialog({
        title: '清除管家独立 API Key',
        text: '清除后外接模型模式需重新填写密钥，是否继续？',
        confirmLabel: '确认清除',
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await callApi('PUT', '/manager/config', { ai: { clearApiKey: true } });
        if (res && res.config) mgrState.config = res.config;
        mgrState.aiStatus = { text: '已清除保存的独立 API Key。', kind: 'ok' };
        renderManagerPanel();
      } catch (error) {
        mgrState.aiStatus = { text: (error && error.message) || String(error), kind: 'error' };
        setStatus(statusEl, mgrState.aiStatus.text, 'error');
      }
    },
  });

  customBox.append(
    make('div', { class: 'grid2' }, [
      make('div', { class: 'field' }, [make('span', { class: 'fieldLabel', text: '接口协议' }), protoSelect.root]),
      fieldRow('mgr-ai-model', '模型名称', modelInput),
    ]),
    fieldRow('mgr-ai-base-url', '接口地址（Base URL）', baseUrlInput, '仅支持干净的 HTTP/HTTPS 端点地址，不要把密钥拼进 URL。'),
    make('div', { class: 'field' }, [
      make('label', { for: 'mgr-ai-apikey' }, [make('span', { text: '独立 API Key ' }), keyState]),
      apiKeyInput,
      make('div', { class: 'keyActions' }, [clearKeyBtn]),
    ]),
  );

  const saveBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-ai-save',
    text: '保存模型接入配置',
    onClick: async () => {
      saveBtn.disabled = true;
      mgrState.aiStatus = { text: '正在保存模型配置…', kind: '' };
      setStatus(statusEl, mgrState.aiStatus.text);
      try {
        const patch = {
          mode: draft.mode,
          protocol: draft.protocol,
          baseUrl: draft.baseUrl,
          model: draft.model,
        };
        if (draft.apiKey) patch.apiKey = draft.apiKey;
        const res = await callApi('PUT', '/manager/config', { ai: patch });
        if (res && res.config) mgrState.config = res.config;
        apiKeyInput.value = '';
        draft.apiKey = '';
        mgrState.aiStatus = { text: '管家 AI 模型配置已保存（密钥不回显）。', kind: 'ok' };
        renderManagerPanel();
      } catch (error) {
        mgrState.aiStatus = { text: (error && error.message) || String(error), kind: 'error' };
        setStatus(statusEl, mgrState.aiStatus.text, 'error');
      } finally {
        saveBtn.disabled = false;
      }
    },
  });

  return card('AI 模型接入（支持 DSH 宿主继承或外接 DeepSeek / API Key）', '供「AI 分步垃圾清理」与「AI 文件整理」调用内置 pc-cleanup / pc-file-organizer Skill 使用。', [
    make('div', { class: 'field' }, [make('span', { class: 'fieldLabel', text: '模型来源模式' }), modeSelect.root]),
    customBox,
    make('div', { class: 'footer' }, [statusEl, saveBtn]),
  ]);
}

function mgrBuildAgentStepsCard() {
  const steps = mgrState.cleanerAgentSteps || [];
  if (steps.length === 0) return null;
  const list = make('div', { class: 'mgrStepList', id: 'mgr-cleaner-agent-steps' });
  for (const step of steps) {
    const meta = mgrAgentPhaseMeta(step.phase);
    const traceNodes = [];
    if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
      for (const tc of step.toolCalls) {
        traceNodes.push(make('div', { class: 'mgrStepTool', text: '↳ ' + (tc.summary || tc.tool) }));
      }
    }
    list.append(
      make('div', { class: 'mgrStepItem' }, [
        make('div', { class: 'mgrStepHead' }, [
          mgrBadge('步骤 ' + step.stepIndex + ' · ' + meta.label, meta.tone),
          make('span', { class: 'mgrStepTitle', text: step.title || '' }),
        ]),
        step.thought ? make('p', { class: 'mgrStepThought', text: step.thought }) : null,
        traceNodes.length > 0 ? make('div', { class: 'mgrStepTools' }, traceNodes) : null,
      ]),
    );
  }
  return make('div', { class: 'mgrStepPanel' }, [
    make('div', { class: 'mgrStepPanelTitle', text: 'DeepSeek 分步审查轨迹（只读下钻，不触碰磁盘）' }),
    list,
  ]);
}

function mgrBuildInspectDrawer() {
  if (!mgrState.cleanerInspectBucketId) return null;
  const data = mgrState.cleanerInspectResult;
  const closeBtn = make('button', {
    type: 'button',
    class: 'btn ghost mgrBtnSm',
    text: '收起明细',
    onClick: () => {
      mgrState.cleanerInspectBucketId = '';
      mgrState.cleanerInspectResult = null;
      renderManagerPanel();
    },
  });
  if (!data) {
    return make('div', { class: 'mgrInspectBox', id: 'mgr-cleaner-inspect-box' }, [
      make('div', { class: 'mgrSummaryBar' }, [
        make('span', { text: '正在只读读取目录桶 ' + mgrState.cleanerInspectBucketId + ' 的 Top 15 大文件样本…' }),
        closeBtn,
      ]),
    ]);
  }
  const title = data.bucket
    ? '目录桶明细：' + data.bucket.label + '（共 ' + data.totalMatched + ' 项 · ' + mgrFormatBytes(data.totalMatchedBytes) + '，展示最大前 ' + data.returnedCount + ' 项）'
    : '目录明细（共 ' + data.totalMatched + ' 项）';
  const tbody = make('tbody');
  for (const item of data.items || []) {
    tbody.append(
      make('tr', null, [
        make('td', { class: 'mgrPathCell', text: item.path }),
        make('td', { text: mgrFormatBytes(item.sizeBytes) }),
        make('td', { text: item.modifiedAt ? String(item.modifiedAt).slice(0, 19).replace('T', ' ') : '-' }),
      ]),
    );
  }
  return make('div', { class: 'mgrInspectBox', id: 'mgr-cleaner-inspect-box' }, [
    make('div', { class: 'mgrSummaryBar' }, [make('span', { text: title }), closeBtn]),
    make('div', { class: 'mgrTableWrap' }, [
      make('table', { class: 'mgrTable' }, [
        make('thead', null, [
          make('tr', null, [make('th', { text: '文件路径' }), make('th', { text: '大小' }), make('th', { text: '修改时间' })]),
        ]),
        tbody,
      ]),
    ]),
  ]);
}

async function mgrLoadReceipts(){
  try{const res=await callApi('GET','/manager/cleaner/quarantine');if(!res?.ok)throw new Error(res?.message||'回执读取失败');mgrState.cleanerReceipts=res.receipts;}
  catch(error){mgrState.cleanerStatus={text:error.message,kind:'error'};}renderManagerPanel();
}

function mgrBuildCleanerWorkCard() {
  const statusEl = make('p', { class: 'status', id: 'mgr-cleaner-status', role: 'status', 'aria-live': 'polite' });
  if (mgrState.cleanerStatus.text) setStatus(statusEl, mgrState.cleanerStatus.text, mgrState.cleanerStatus.kind);

  const catRow = make('div', { class: 'mgrChipRow' });
  for (const cat of MGR_JUNK_CATEGORIES) {
    const checked = mgrState.cleanerCategories.indexOf(cat.id) >= 0;
    const box = make('input', { type: 'checkbox', id: 'mgr-cat-' + cat.id, checked: checked });
    box.addEventListener('change', () => {
      const idx = mgrState.cleanerCategories.indexOf(cat.id);
      if (box.checked && idx < 0) mgrState.cleanerCategories.push(cat.id);
      else if (!box.checked && idx >= 0) mgrState.cleanerCategories.splice(idx, 1);
    });
    catRow.append(make('label', { class: 'mgrCheckChip' }, [box, make('span', { text: cat.label })]));
  }

  const rootInput = make('input', {
    type: 'text',
    id: 'mgr-cleaner-root',
    class: 'mgrGrow',
    value: mgrState.cleanerRootDir,
    placeholder: '可选：大文件/重复文件扫描目录（如 D:\\\\Downloads）',
    onInput: () => {
      mgrState.cleanerRootDir = rootInput.value;
    },
  });

  const scanBtn = make('button', {
    type: 'button',
    class: 'btn primary',
    id: 'mgr-cleaner-scan',
    text: mgrState.loading.cleanerScan ? '扫描中…' : '一键扫描垃圾',
    disabled: mgrState.loading.cleanerScan || mgrState.loading.cleanerAi || mgrState.loading.cleanerExec,
    onClick: async () => {
      mgrState.loading.cleanerScan = true;
      mgrState.cleanerScanId = ''; mgrState.cleanerPreview = null;
      mgrState.cleanerStatus = { text: '正在只读扫描选中分类并按目录聚类热点…', kind: '' };
      renderManagerPanel();
      try {
        const body = { categories: mgrState.cleanerCategories.slice() };
        if (mgrState.cleanerRootDir.trim()) body.rootDir = mgrState.cleanerRootDir.trim();
        const res = await callApi('POST', '/manager/cleaner/scan', body);
        mgrState.cleanerScanId = res && res.scanId;
        mgrState.cleanerReport = (res && res.report) || null;
        mgrState.cleanerHotspots = (res && res.hotspots) || null;
        mgrState.cleanerPlan = null;
        mgrState.cleanerSelected = {};
        mgrState.cleanerSelectedBuckets = {};
        mgrState.cleanerAgentSteps = [];
        mgrState.cleanerAgentJobId = '';
        mgrState.cleanerInspectBucketId = '';
        mgrState.cleanerInspectResult = null;
        const total = mgrState.cleanerReport ? mgrFormatBytes(mgrState.cleanerReport.totalBytes) : '0 B';
        const count = mgrState.cleanerReport ? mgrState.cleanerReport.items.length : 0;
        const bucketCount = mgrState.cleanerHotspots ? mgrState.cleanerHotspots.bucketCount : 0;
        mgrState.cleanerStatus = {
          text:
            bucketCount > 0
              ? '扫描完成：发现 ' + count + ' 项（' + total + '），已聚类为 ' + bucketCount + ' 个热点目录（纯只读，可点 AI 分步审查）。'
              : '扫描完成：发现 ' + count + ' 个条目，共 ' + total + '（纯只读，尚未删除）。',
          kind: 'ok',
        };
      } catch (error) {
        mgrState.cleanerStatus = { text: (error && error.message) || String(error), kind: 'error' };
      } finally {
        mgrState.loading.cleanerScan = false;
        renderManagerPanel();
      }
    },
  });

  const instrInput = make('input', {
    type: 'text',
    id: 'mgr-cleaner-instruction',
    class: 'mgrGrow',
    value: mgrState.cleanerInstruction,
    placeholder: '可选：给 DeepSeek 的审查偏好（如“保留最近 7 天日志与 pnpm/npm 开发缓存”）',
    onInput: () => {
      mgrState.cleanerInstruction = instrInput.value;
    },
  });

  const aiBtn = make('button', {
    type: 'button',
    class: 'btn',
    id: 'mgr-cleaner-ai-plan',
    text: mgrState.loading.cleanerAi ? 'DeepSeek 分步审查中…' : 'AI 分步审查（pc-cleanup）',
    disabled: mgrState.loading.cleanerAi || mgrState.loading.cleanerExec || !mgrState.cleanerScanId,
    onClick: async () => {
      const requestedInstruction=mgrState.cleanerInstruction.trim();const requestedScan=mgrState.cleanerScanId;
      const modelConfig=mgrState.config?.ai;const recipient=modelConfig?.mode==='custom'?((modelConfig.model||'外接模型')+' @ '+(modelConfig.baseUrl||'未配置端点')):'当前 DSH 宿主模型';
      const consent = await confirmDialog({title:'向配置的模型发送哪些信息？',text:'接收方：'+recipient+'。仅发送本次扫描的匿名目录桶/文件编号、分类、数量、大小、年龄统计。不发送路径、文件名或文件正文；不检索扫描范围以外的文件。附加偏好将原样发送：'+(requestedInstruction || '（无）'),confirmLabel:'同意本次发送'});
      if (!consent || requestedScan!==mgrState.cleanerScanId) return;
      mgrState.cleanerPreview = null;
      mgrState.loading.cleanerAi = true;
      mgrState.cleanerPlan = null;
      mgrState.cleanerAgentSteps = [];
      mgrState.cleanerSelected = {};
      mgrState.cleanerSelectedBuckets = {};
      mgrState.cleanerStatus = { text: '正在启动 DeepSeek 分步审查 Agent（自动复用服务端热点聚类，无需上传扫描清单）…', kind: '' };
      renderManagerPanel();
      try {
        // 绝不把 5000 条扫描结果塞回 POST 正文：服务端已缓存并聚类热点目录桶。
        const body = {consentToModel:true};
        if (requestedInstruction) body.userInstruction = requestedInstruction;
        const startRes = await callApi('POST', '/manager/cleaner/agent/start', body);
        if (startRes && startRes.ok === false) {
          throw new Error(startRes.message || '无法启动 AI 分步审查');
        }
        if (startRes && startRes.job && startRes.job.jobId) {
          let job = startRes.job;
          mgrState.cleanerAgentJobId = job.jobId;
          mgrState.cleanerAgentSteps = Array.isArray(job.steps) ? job.steps.slice() : [];
          renderManagerPanel();

          let pollCount = 0;
          const maxPolls = 480;
          while (job.status === 'running' && pollCount < maxPolls) {
            const waitMs = pollCount === 0 ? 150 : 450;
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            pollCount += 1;
            const statusRes = await callApi(
              'GET',
              '/manager/cleaner/agent/status?jobId=' + encodeURIComponent(job.jobId),
            );
            if (!statusRes || statusRes.ok === false || !statusRes.job) {
              throw new Error((statusRes && statusRes.message) || '查询 AI 分步审查进度失败');
            }
            job = statusRes.job;
            mgrState.cleanerAgentSteps = Array.isArray(job.steps) ? job.steps.slice() : [];
            const lastStep = mgrState.cleanerAgentSteps[mgrState.cleanerAgentSteps.length - 1];
            if (job.status === 'running' && lastStep) {
              mgrState.cleanerStatus = { text: '正在分步审查：' + lastStep.title + '…', kind: '' };
            }
            renderManagerPanel();
          }

          if (job.status === 'failed') {
            throw new Error(job.error || 'AI 分步审查执行失败');
          }
          if (job.status !== 'completed' || !job.plan) {
            throw new Error('AI 分步审查等待超时，请稍后重试');
          }
          mgrApplyCleanupPlan(job.plan);
          mgrState.cleanerStatus = { text: 'DeepSeek 分步审查完成，请核对目录桶与重点文件后做只读预演。', kind: 'ok' };
        } else {
          throw new Error('服务端未返回审查任务；请核对模型同意后重试。');
        }
      } catch (error) {
        mgrState.cleanerStatus = { text: (error && error.message) || String(error), kind: 'error' };
      } finally {
        mgrState.loading.cleanerAi = false;
        renderManagerPanel();
      }
    },
  });

  const selectedBucketIds = Object.keys(mgrState.cleanerSelectedBuckets).filter(
    (id) => mgrState.cleanerSelectedBuckets[id],
  );
  const selectedPaths = Object.keys(mgrState.cleanerSelected).filter((p) => mgrState.cleanerSelected[p]);
  const totalSelections = selectedBucketIds.length + selectedPaths.length;
  const execCountLabel =
    selectedBucketIds.length > 0 && selectedPaths.length > 0
      ? selectedBucketIds.length + ' 桶 + ' + selectedPaths.length + ' 文件'
      : selectedBucketIds.length > 0
        ? selectedBucketIds.length + ' 个目录桶'
        : String(selectedPaths.length);

  const execBtn = make('button', {
    type:'button',class:'btn',id:'mgr-cleaner-execute',text:'只读预演（'+execCountLabel+'）',
    disabled:mgrState.loading.cleanerExec || mgrState.loading.cleanerAi || !mgrState.cleanerScanId || !totalSelections,
    onClick:async()=>{
      mgrState.cleanerPreview=null; mgrState.loading.cleanerExec=true; renderManagerPanel();
      try {
        const res=await callApi('POST','/manager/cleaner/preview',{scanId:mgrState.cleanerScanId,paths:selectedPaths,bucketIds:selectedBucketIds});
        if(!res || !res.ok || !res.plan || res.plan.scanId!==mgrState.cleanerScanId) throw new Error((res&&res.message)||'预演无效，请重扫');
        mgrState.cleanerPreview=res.plan;
        mgrState.cleanerStatus={text:'预演完成，只有下列文件入选，尚未更改磁盘。',kind:'ok'};
      } catch(error){mgrState.cleanerStatus={text:error.message,kind:'error'};}
      finally{mgrState.loading.cleanerExec=false;renderManagerPanel();}
    }
  });
  const kids=[catRow,make('div',{class:'mgrToolbar'},[rootInput,scanBtn]),make('div',{class:'mgrToolbar'},[instrInput,aiBtn,execBtn]),statusEl];
  const preview=mgrState.cleanerPreview;
  if(preview){
    const quarantine=preview.action==='quarantine';
    const label=quarantine?'同卷可恢复隔离':'移入系统回收站';
    const size=mgrFormatBytes(preview.candidateBytes);
    kids.push(make('h4',{text:'本批实际候选：'+preview.candidates.length+' 项 / '+size}),make('p',{text:'跳过 '+preview.skippedCount+' 项，超过上限 '+preview.truncatedRemainingCount+' 项。'+(quarantine?'隔离不腾出容量，不是回收站。':'回收字节不等于实际释放空间。')}));
    for(const file of preview.candidates) kids.push(make('p',{text:file.path+' · '+mgrFormatBytes(file.sizeBytes)}));
    kids.push(make('button',{class:'btn danger',id:'mgr-cleaner-confirm',text:'确认'+label,disabled:mgrState.loading.cleanerExec||!preview.candidates.length,onClick:async()=>{
      if(!await confirmDialog({title:'确认'+label,text:'只处理刚才预演的 '+preview.candidates.length+' 项（'+size+'）。'+(quarantine?'将在原目录按文件身份改名，可用回执恢复，不释放磁盘空间。':'此操作不代表磁盘可用空间增加。'),confirmLabel:label,danger:true})) return;
      if(mgrState.cleanerPreview!==preview)return;
      mgrState.cleanerPreview=null;mgrState.loading.cleanerExec=true;renderManagerPanel();
      try{
        const res=await callApi('POST','/manager/cleaner/execute',{scanId:preview.scanId,planId:preview.planId,confirmed:true,action:preview.action});
        if(!res||!res.ok)throw new Error((res&&res.message)||'执行失败，请重新预演');
        const result=res.result;mgrState.cleanerSelected={};mgrState.cleanerSelectedBuckets={};
        mgrState.cleanerStatus={text:label+' '+result.succeededCount+' 项 / '+mgrFormatBytes(quarantine?result.quarantinedBytes:result.recycledBytes)+'，跳过 '+result.skippedCount+'，失败 '+result.failedCount+'。'+(quarantine?'隔离不腾出容量。':'未测量实际释放空间。')+(result.errors?.[0]?.message||''),kind:result.failedCount?'error':'ok'};
        if(quarantine)await mgrLoadReceipts();
      }catch(error){mgrState.cleanerStatus={text:error.message,kind:'error'};}finally{mgrState.loading.cleanerExec=false;renderManagerPanel();}
    }}));
  }
  kids.push(make('button',{class:'btn',id:'mgr-cleaner-receipts',text:'查看隔离回执和恢复位置',onClick:mgrLoadReceipts}));
  for(const receipt of mgrState.cleanerReceipts || []){
    kids.push(make('button',{class:'btn',text:'在资源管理器中定位隔离文件',onClick:async()=>{
      try{const res=await callApi('POST','/manager/cleaner/reveal',{receiptId:receipt.receiptId});if(!res?.ok)throw new Error(res?.message||'定位失败');}
      catch(error){mgrState.cleanerStatus={text:error.message,kind:'error'};renderManagerPanel();}
    }}));
    kids.push(make('p',{text:(receipt.available===false?'隔离状态未核实，先核对原位置与目标，不可自动恢复。':'')+'原路径：'+receipt.originalPath+'；隔离位置：'+receipt.quarantinePath+'。可复制路径，在资源管理器定位后自行选择移入回收站；请勿使用 Shift+Delete。'}),make('button',{class:'btn',text:'恢复 '+receipt.originalPath,disabled:receipt.available===false,onClick:async()=>{
      if(!await confirmDialog({title:'还原隔离文件',text:'恢复至 '+receipt.originalPath+'；不会覆盖现有文件。'}))return;
      try{const res=await callApi('POST','/manager/cleaner/restore',{receiptId:receipt.receiptId,confirmed:true});if(!res?.ok)throw new Error(res?.message||'恢复失败');mgrState.cleanerStatus={text:'已恢复到原位置。',kind:'ok'};await mgrLoadReceipts();}
      catch(error){mgrState.cleanerStatus={text:error.message,kind:'error'};renderManagerPanel();}
    }}));
  }

  const stepsPanel = mgrBuildAgentStepsCard();
  if (stepsPanel) kids.push(stepsPanel);

  const plan = mgrState.cleanerPlan;
  const hotspots = mgrState.cleanerHotspots;
  const report = mgrState.cleanerReport;

  if (plan) {
    const modeTag =
      plan.mode === 'staged-agent'
        ? mgrBadge('分步审查 · 覆盖 ' + (plan.totalScannedItems || 0) + ' 项', 'info')
        : null;
    kids.push(
      make('div', { class: 'mgrSummaryBar' }, [
        make('span', { text: 'AI 总结：' + (plan.summary || '已完成分级评估') }),
        make('div', { class: 'mgrCellActions' }, [
          modeTag,
          mgrBadge('建议复核 ' + mgrFormatBytes(plan.estimatedReclaimBytes || 0), 'safe'),
        ]),
      ]),
    );

    if (Array.isArray(plan.warnings) && plan.warnings.length > 0) {
      kids.push(make('div', { class: 'mgrAlertBox', text: '安全提示：' + plan.warnings.join('；') }));
    }

    // 1. 热点目录桶建议表（优先展示，避免让用户面对 5000 条 53B 碎片）
    if (Array.isArray(plan.buckets) && plan.buckets.length > 0) {
      const bBody = make('tbody');
      for (const bucket of plan.buckets) {
        const meta = mgrRiskMeta(bucket.risk);
        const locked = bucket.risk !== 'safe' || (bucket.matchedItemCount || 0) === 0;
        const box = make('input', {
          type: 'checkbox',
          checked: !locked && Boolean(mgrState.cleanerSelectedBuckets[bucket.bucketId]),
          disabled: locked,
        });
        box.addEventListener('change', () => {
          if (locked) return;
          mgrState.cleanerSelectedBuckets[bucket.bucketId] = box.checked;
          mgrState.cleanerPreview=null;
          renderManagerPanel();
        });
        const inspectBtn = make('button', {
          type: 'button',
          class: 'btn ghost mgrBtnSm',
          text: mgrState.cleanerInspectBucketId === bucket.bucketId ? '收起' : '抽样查看',
          onClick: () => {
            void mgrInspectBucket(bucket.bucketId);
          },
        });
        bBody.append(
          make('tr', { class: locked ? 'mgrProtectedRow' : '' }, [
            make('td', null, [box]),
            make('td', null, [mgrBadge(meta.label, meta.tone)]),
            make('td', null, [
              make('div', { class: 'mgrBucketName', text: bucket.label || bucket.bucketId }),
              make('div', { class: 'mgrPathCell', text: bucket.dirPath }),
              make('div', { class: 'mgrBucketMeta' }, [
                mgrBadge(mgrAgeFilterLabel(bucket.ageFilter), 'info'),
                inspectBtn,
              ]),
            ]),
            make('td', null, [
              make('div', { text: (bucket.matchedItemCount || 0) + ' / ' + (bucket.totalItemCount || 0) + ' 项' }),
              make('div', { class: 'mgrMetricSub', text: mgrFormatBytes(bucket.matchedBytes || 0) }),
            ]),
            make('td', { text: bucket.reason || '' }),
          ]),
        );
      }
      kids.push(
        make('div', { class: 'mgrSectionTitle', text: '热点目录桶分级清理建议（按目录一键勾选）' }),
        make('div', { class: 'mgrTableWrap' }, [
          make('table', { class: 'mgrTable', id: 'mgr-cleaner-bucket-table' }, [
            make('thead', null, [
              make('tr', null, [
                make('th', { text: '选' }),
                make('th', { text: '风险等级' }),
                make('th', { text: '热点目录与时间策略' }),
                make('th', { text: '匹配 / 文件大小' }),
                make('th', { text: 'DeepSeek 审查理由' }),
              ]),
            ]),
            bBody,
          ]),
        ]),
      );
    }

    const inspectDrawer = mgrBuildInspectDrawer();
    if (inspectDrawer) kids.push(inspectDrawer);

    // 2. 重点单文件审查建议表（安装包、大文件、重复文件原件/副本）
    if (Array.isArray(plan.items) && plan.items.length > 0) {
      const tbody = make('tbody');
      for (const advice of plan.items) {
        const meta = mgrRiskMeta(advice.risk);
        const locked = advice.risk !== 'safe';
        const box = make('input', {
          type: 'checkbox',
          checked: !locked && Boolean(mgrState.cleanerSelected[advice.path]),
          disabled: locked,
        });
        box.addEventListener('change', () => {
          if (locked) return;
          mgrState.cleanerSelected[advice.path] = box.checked;
          mgrState.cleanerPreview=null;
          renderManagerPanel();
        });
        tbody.append(
          make('tr', { class: locked ? 'mgrProtectedRow' : '' }, [
            make('td', null, [box]),
            make('td', null, [mgrBadge(meta.label, meta.tone)]),
            make('td', { class: 'mgrPathCell', text: advice.path }),
            make('td', { text: typeof advice.sizeBytes === 'number' ? mgrFormatBytes(advice.sizeBytes) : '-' }),
            make('td', { text: advice.reason || '' }),
          ]),
        );
      }
      kids.push(
        make('div', { class: 'mgrSectionTitle', text: '重点单文件审查建议（大文件 / 重复文件 / 需单独核对项）' }),
        make('div', { class: 'mgrTableWrap' }, [
          make('table', { class: 'mgrTable', id: 'mgr-cleaner-plan-table' }, [
            make('thead', null, [
              make('tr', null, [
                make('th', { text: '选' }),
                make('th', { text: '风险等级' }),
                make('th', { text: '路径' }),
                make('th', { text: '大小' }),
                make('th', { text: 'AI 评估理由' }),
              ]),
            ]),
            tbody,
          ]),
        ]),
      );
    }
  } else if (report && Array.isArray(report.items) && report.items.length > 0) {
    // 扫描完成后优先展示热点目录聚合概览，再展示原始文件前 50 项
    if (hotspots && Array.isArray(hotspots.buckets) && hotspots.buckets.length > 0) {
      kids.push(
        make('div', { class: 'mgrSummaryBar' }, [
          make('span', {
            text:
              '热点目录聚类：共 ' +
              hotspots.totalItems +
              ' 项 · ' +
              mgrFormatBytes(hotspots.totalBytes) +
              '，归并为 ' +
              hotspots.bucketCount +
              ' 个目录桶（点击上方「AI 分步审查」由 DeepSeek 重点判断）',
          }),
        ]),
      );
      const hBody = make('tbody');
      for (const bucket of hotspots.buckets.slice(0, 15)) {
        const inspectBtn = make('button', {
          type: 'button',
          class: 'btn ghost mgrBtnSm',
          text: mgrState.cleanerInspectBucketId === bucket.bucketId ? '收起' : '查看文件',
          onClick: () => {
            void mgrInspectBucket(bucket.bucketId);
          },
        });
        hBody.append(
          make('tr', null, [
            make('td', null, [mgrBadge(bucket.category, 'info')]),
            make('td', null, [
              make('div', { class: 'mgrBucketName', text: bucket.label }),
              make('div', { class: 'mgrPathCell', text: bucket.dirPath }),
            ]),
            make('td', { text: bucket.itemCount + ' 项' }),
            make('td', { text: mgrFormatBytes(bucket.totalBytes) }),
            make('td', null, [
              make('div', { class: 'mgrMetricSub', text: (bucket.focusHints && bucket.focusHints[0]) || bucket.source }),
              inspectBtn,
            ]),
          ]),
        );
      }
      kids.push(
        make('div', { class: 'mgrTableWrap' }, [
          make('table', { class: 'mgrTable', id: 'mgr-cleaner-hotspot-table' }, [
            make('thead', null, [
              make('tr', null, [
                make('th', { text: '分类' }),
                make('th', { text: '热点目录' }),
                make('th', { text: '数量' }),
                make('th', { text: '占用' }),
                make('th', { text: '特征与查看' }),
              ]),
            ]),
            hBody,
          ]),
        ]),
      );
      const inspectDrawer = mgrBuildInspectDrawer();
      if (inspectDrawer) kids.push(inspectDrawer);
    }

    const visibleItems = report.items.slice(0, MGR_CLEANER_VISIBLE_LIMIT);
    const summaryText =
      report.items.length > MGR_CLEANER_VISIBLE_LIMIT
        ? '原始文件抽样：共 ' +
          report.items.length +
          ' 项 · 总计 ' +
          mgrFormatBytes(report.totalBytes) +
          '（仅展示前 ' +
          MGR_CLEANER_VISIBLE_LIMIT +
          ' 项，默认均不勾选）'
        : '共 ' + report.items.length + ' 项 · 总计 ' + mgrFormatBytes(report.totalBytes);
    kids.push(make('div', { class: 'mgrSummaryBar' }, [make('span', { text: summaryText })]));
    const tbody = make('tbody');
    for (const item of visibleItems) {
      const box = make('input', { type: 'checkbox', checked: Boolean(mgrState.cleanerSelected[item.path]) });
      box.addEventListener('change', () => {
        mgrState.cleanerSelected[item.path] = box.checked;
          mgrState.cleanerPreview=null;
        renderManagerPanel();
      });
      tbody.append(
        make('tr', null, [
          make('td', null, [box]),
          make('td', null, [mgrBadge(item.category, 'info')]),
          make('td', { class: 'mgrPathCell', text: item.path }),
          make('td', { text: mgrFormatBytes(item.sizeBytes) }),
          make('td', { text: item.source || '' }),
        ]),
      );
    }
    kids.push(
      make('div', { class: 'mgrTableWrap' }, [
        make('table', { class: 'mgrTable' }, [
          make('thead', null, [
            make('tr', null, [
              make('th', { text: '选' }),
              make('th', { text: '分类' }),
              make('th', { text: '路径' }),
              make('th', { text: '大小' }),
              make('th', { text: '来源' }),
            ]),
          ]),
          tbody,
        ]),
      ]),
    );
  }

  return card(
    '磁盘垃圾扫描与 AI 分步审查清理',
    '先只读扫描并在本机聚类热点目录，再由 DeepSeek 按 pc-cleanup Skill 分步下钻审查；先核对实际候选，再确认回收或可恢复隔离；两者均不代表实际释放空间。',
    kids,
  );
}

function renderManagerCleanerTab(container) {
  container.append(mgrBuildAiConfigCard(), mgrBuildCleanerWorkCard());
}
`;
}
