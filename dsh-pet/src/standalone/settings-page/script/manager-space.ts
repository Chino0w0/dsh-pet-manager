/**
 * 空间账本工作台：先展示卷容量与目标缺口，再按需展开授权根和指定行的元数据。
 * 所有动态文本经 DOM 文本节点渲染；选中项命令只携带测量标识，不携带路径。
 * 系统瘦身建议由独立挂点提供，空间页不启动系统探针。
 * @module dsh-pet/src/standalone/settings-page/script/manager-space
 */
/** 生成仅由管家空间子页调用的本地交互脚本。 */
export function managerSpaceScript(): string {
  return `
const mgrSpace = { snapshot:null, volumeId:'', rootDir:'', targetDraft:null, busy:'', note:'', error:false, epoch:0,  cancelPending:false };
const mgrFreshLabels={fresh:'有效期内 · 未收到变化',dirty:'目录有变化',expired:'已过有效期',offline:'离线期间未观察',unwatched:'监听不可用',partial:'仅有部分结果',scanning:'正在核对',ignored:'不关注',empty:'尚无基线'};
const mgrReasonLabels={'entry-limit':'条目上限','time-limit':'时间上限','depth-limit':'深度上限','directory-limit':'目录上限','scope-skipped':'范围变化','unreadable':'部分条目不可读'};
function mgrSpaceText(tag,text,cls){return make(tag,{class:cls,text:text});}
function mgrSpaceButton(id,text,action,disabled){return make('button',{type:'button',id:id,class:'btn mgrBtnSm',text:text,disabled:Boolean(disabled),onClick:action});}
function mgrSpaceBytes(bytes){if(bytes>0&&bytes<1000000)return new Intl.NumberFormat('zh-CN').format(bytes)+' B';return new Intl.NumberFormat('zh-CN',{maximumFractionDigits:3}).format(bytes/1000000000)+' GB';}
function mgrSpaceTime(ms){return new Date(ms).toLocaleString('zh-CN',{hour12:false});}
function mgrSpaceUpdate(){if(mgrState.tab==='space')renderManagerPanel();}
async function mgrSpaceApi(action,body){const res=await callApi(action?'POST':'GET','/manager/space'+(action?'/'+action:(mgrSpace.volumeId?'?volumeId='+encodeURIComponent(mgrSpace.volumeId):'')),body);if(!res||res.ok!==true||!res.snapshot)throw new Error(res&&res.message||'未取得空间快照。');return res.snapshot;}
async function mgrLoadSpace(){const epoch=++mgrSpace.epoch;try{const snapshot=await mgrSpaceApi('');if(epoch!==mgrSpace.epoch)return;mgrSpace.snapshot=snapshot;mgrSpace.note='';mgrSpace.error=false;}catch(error){if(epoch!==mgrSpace.epoch)return;mgrSpace.note=error.message;mgrSpace.error=true;}mgrSpaceUpdate();}
async function mgrSpaceAction(action,body){
 if(mgrSpace.busy)return; ++mgrSpace.epoch;mgrSpace.busy=action;mgrSpace.note='';mgrSpace.error=false;mgrSpaceUpdate();
 try {let next=await mgrSpaceApi(action,body);if(action==='baseline'&&next.roots.length){const last=next.roots[next.roots.length-1];if(last.volumeId)mgrSpace.volumeId=last.volumeId;}if(mgrSpace.volumeId&&next.selectedVolumeId!==mgrSpace.volumeId)next=await mgrSpaceApi('');mgrSpace.snapshot=next;if(action==='target')mgrSpace.targetDraft=null;mgrSpace.note=action==='baseline'||action==='refresh'?'已核对该目录的账本。':'已更新。';}
 catch(error){mgrSpace.note=error.message;mgrSpace.error=true;try{mgrSpace.snapshot=await mgrSpaceApi('');}catch{/* 保留错误与原快照。 */}}
 finally{++mgrSpace.epoch;mgrSpace.busy='';mgrSpace.cancelPending=false;mgrSpaceUpdate();}
}
async function mgrSpaceCancel(){
 if(mgrSpace.cancelPending)return;mgrSpace.cancelPending=true;mgrSpaceUpdate();
 try {for(let attempt=0;attempt<15&&mgrSpace.busy;attempt++){
   const snapshot=await mgrSpaceApi('');const root=snapshot.roots.find(item=>item.freshness==='scanning');
   if(root){await mgrSpaceApi('cancel',{rootId:root.rootId});return;}
   await new Promise(done=>setTimeout(done,100));
 }}catch(error){mgrSpace.note=error.message;mgrSpace.error=true;}finally{mgrSpace.cancelPending=false;mgrSpaceUpdate();}
}
function mgrSpaceRootRow(root){
 const section=make('section',{class:'mgrCard mgrSpaceRoot',id:'mgr-space-root-'+root.rootId});const baseline=root.baseline;
 section.append(mgrSpaceText('h4',root.rootDir),mgrBadge(mgrFreshLabels[root.freshness]||'状态未知',root.freshness==='fresh'?'safe':'muted'));
 if(baseline){section.append(mgrSpaceText('p',mgrFormatBytes(baseline.totalBytes)+' 逻辑大小 · '+baseline.fileCount+' 个文件 · '+baseline.directoryCount+' 个目录'),
 mgrSpaceText('p',mgrSpaceTime(baseline.startedAtMs)+' 至 '+mgrSpaceTime(baseline.checkedAtMs)+' · '+baseline.visitedEntries+' 个条目 · 跳过 '+baseline.skippedEntries+' 项'+(baseline.truncated?' · 已截断：'+baseline.reasons.map(reason=>mgrReasonLabels[reason]||reason).join('、'):' · 已走完可访问范围'),'hint'),
 mgrSpaceText('p','缓存到期：'+mgrSpaceTime(root.expiresAtMs)+'。'+root.explanation,'hint'));}
 if(root.purposes&&root.purposes.length){const usage=make('details',{class:'mgrSpacePurposes'});const lead=root.purposes[0];usage.append(mgrSpaceText('summary','主要用途：'+lead.label+' · '+mgrFormatBytes(lead.bytes)));for(const part of root.purposes)usage.append(mgrSpaceText('p',part.label+' · '+mgrFormatBytes(part.bytes)+' · '+part.fileCount+' 个文件 · '+part.evidence.join('；'),'hint'));section.append(usage);}
 const controls=make('div',{class:'row'});if(!root.ignored)controls.append(mgrSpaceButton('mgr-space-large-files-'+root.rootId,'在此目录发现大文件',()=>mgrSpaceOpenDiscovery(root.rootId),mgrSpace.busy));if(root.freshness==='scanning'&&!mgrSpace.busy)controls.append(mgrSpaceButton('mgr-space-cancel-'+root.rootId,'取消正在进行的扫描',()=>void mgrSpaceAction('cancel',{rootId:root.rootId})));else if(!root.ignored)controls.append(mgrSpaceButton('mgr-space-refresh-'+root.rootId,'核对这个目录',()=>void mgrSpaceAction('refresh',{rootId:root.rootId}),mgrSpace.busy));
 controls.append(mgrSpaceButton('mgr-space-ignore-'+root.rootId,root.ignored?'恢复关注':'不再关注',()=>void mgrSpaceAction('ignore',{rootId:root.rootId,ignored:!root.ignored}),mgrSpace.busy));section.append(controls);
 if(baseline&&!root.ignored&&baseline.largeFiles.length){const list=make('details');list.append(mgrSpaceText('summary','本目录内较大的文件 · '+baseline.largeFiles.length+' 项'));
 baseline.largeFiles.forEach((file,index)=>{const number=index+1;const command='解释选中项 '+root.rootId+' '+baseline.baselineId+' #'+number;
 const preview=make('details');preview.append(mgrSpaceText('summary','#'+number+' · '+file.relativePath+' · '+mgrFormatBytes(file.sizeBytes)+' · 解释 / 只读预览'),mgrSpaceText('p','修改于 '+mgrSpaceTime(file.modifiedAtMs)+'。按本次基线的逻辑大小排序，不能据此判定可删除。','hint'),mgrSpaceText('p','聊天中可输入以下指令；仅引用本期编号，不发送路径。','hint'),mgrSpaceText('code',command),mgrSpaceButton('mgr-space-archive-open-'+root.rootId+'-'+number,'为这份文件预览归档',()=>{mgrArchiveSelect(root,number,file.relativePath);},root.freshness!=='fresh'||!file.revision||mgrArchive.busy));list.append(preview);});section.append(list);}
 return section;
}
const mgrArchive={selection:null,name:'',destination:'',preview:null,receipt:null,busy:'',note:''};
function mgrArchiveSelect(root,row,name){mgrArchive.selection={rootId:root.rootId,baselineId:root.baseline.baselineId,row:row};mgrArchive.name=name;mgrArchive.destination='';mgrArchive.preview=null;mgrArchive.receipt=null;mgrArchive.note='';mgrSpaceUpdate();const el=byId('mgr-space-archive-destination');if(el&&el.focus)el.focus();}
async function mgrArchiveRequest(action,body){const res=await callApi('POST','/manager/space/archive/'+action,body);if(!res||!res.ok)throw new Error(res&&res.message||'归档操作未完成。');return res;}
async function mgrArchiveAction(action){if(mgrArchive.busy||!mgrArchive.selection)return;mgrArchive.busy=action;mgrArchive.note='';mgrSpaceUpdate();
 try{if(action==='preview'){const res=await mgrArchiveRequest(action,{...mgrArchive.selection,destinationRootId:mgrArchive.destination});mgrArchive.preview=res.preview;}
 else {const res=await mgrArchiveRequest(action,{previewId:mgrArchive.preview.previewId,confirmed:true});mgrArchive.receipt=res.receipt;mgrArchive.selection=null;mgrArchive.preview=null;mgrSpace.snapshot=await mgrSpaceApi('');}}
 catch(error){mgrArchive.preview=null;mgrArchive.note=error.message;}finally{mgrArchive.busy='';mgrSpaceUpdate();}}
async function mgrArchiveCancel(){try{if(mgrArchive.preview)await mgrArchiveRequest('cancel',{previewId:mgrArchive.preview.previewId});if(!mgrArchive.busy){mgrArchive.selection=null;mgrArchive.preview=null;}else mgrArchive.note='已请求取消；原件保留。';}catch(error){mgrArchive.note=error.message;}mgrSpaceUpdate();}
function mgrArchivePanel(snapshot){const section=make('section',{class:'mgrCard',id:'mgr-space-archive-panel'});section.append(mgrSpaceText('h3','归档到另一个目录'));
 if(mgrArchive.receipt){const r=mgrArchive.receipt;section.append(mgrSpaceText('p',r.message),mgrSpaceText('p',r.destinationRootDir+' · '+r.destinationName+' · '+mgrFormatBytes(r.copiedBytes)),mgrSpaceText('p','SHA-256：'+r.sha256,'hint'));return section;}
 const sel=make('select',{id:'mgr-space-archive-destination',disabled:!!mgrArchive.busy,onChange:e=>{mgrArchive.destination=e.target.value;mgrArchive.preview=null;mgrArchive.note='';mgrSpaceUpdate();}});sel.append(make('option',{value:'',text:'请选择已授权的目标目录'}));
 for(const root of snapshot&&snapshot.roots||[])if(root.rootId!==mgrArchive.selection.rootId&&!root.ignored&&root.baseline)sel.append(make('option',{value:root.rootId,text:root.rootDir}));sel.value=mgrArchive.destination;
 section.append(mgrSpaceText('p',mgrArchive.name+' · 只复制，不移动或删除原件。'),make('label',{for:'mgr-space-archive-destination',text:'目标目录（同名文件不会被覆盖）'}),sel,mgrSpaceButton('mgr-space-archive-preview','查看归档预览',()=>void mgrArchiveAction('preview'),!mgrArchive.destination||mgrArchive.busy));
 const pr=mgrArchive.preview;if(pr)section.append(mgrSpaceText('p',(pr.crossVolume?'跨卷复制':'同卷副本')+' · 副本 '+mgrFormatBytes(pr.bytes)+' · 目标卷可用 '+mgrFormatBytes(pr.freeBytes)+' · 保留 '+mgrFormatBytes(pr.reserveBytes)+' · 源卷收益 0 B'),mgrSpaceText('p','目标：'+pr.destinationRootDir+' · '+pr.destinationName+'。预览有效至 '+mgrSpaceTime(pr.expiresAtMs)+'；确认后读取文件并核验两端 SHA-256。','hint'),mgrSpaceButton('mgr-space-archive-execute','确认创建并校验副本',()=>void mgrArchiveAction('execute'),mgrArchive.busy));
 section.append(mgrSpaceButton('mgr-space-archive-cancel',mgrArchive.busy==='execute'?'取消归档':'放弃归档',()=>void mgrArchiveCancel(),mgrArchive.busy==='preview'),make('p',{role:'status',text:mgrArchive.note||(mgrArchive.busy?'正在处理归档…':'')}));return section;}
function mgrSpaceOpenDiscovery(rootId){const root=mgrSpace.snapshot&&mgrSpace.snapshot.roots.find(row=>row.rootId===rootId&&!row.ignored);if(!root)return;mgrState.searchDir=root.rootDir;selectManagerTab('organizer');const field=byId('mgr-file-dir');if(field)field.value=root.rootDir;const action=byId('mgr-large-files-btn');if(action&&action.focus)action.focus();if(typeof window!=='undefined'&&typeof CustomEvent==='function')window.dispatchEvent(new CustomEvent('mgr-space-large-files',{detail:{rootId,rootDir:root.rootDir}}));}
function mgrSpaceGrowth(snapshot){const section=make('section',{class:'mgrCard mgrSpaceGrowth'});section.append(mgrSpaceText('h3','本卷最近增长'));
 if(!snapshot.recentGrowth||!snapshot.recentGrowth.length){section.append(mgrSpaceText('p','尚无两次可比较的正增长记录。','hint'));return section;}
 const list=make('ol');for(const row of snapshot.recentGrowth){const root=snapshot.roots.find(r=>r.rootId===row.rootId);if(root)list.append(mgrSpaceText('li',root.rootDir+' · +'+mgrFormatBytes(row.deltaBytes)+' · '+mgrSpaceTime(row.fromMs)+' 至 '+mgrSpaceTime(row.toMs)+' · '+(mgrFreshLabels[root.freshness]||'历史基线')));}section.append(list);return section;}
function renderManagerSpaceTab(body){
 body.className='mgrSpaceHome';
 const snapshot=mgrSpace.snapshot;const volume=snapshot&&snapshot.volume;
 const summary=make('section',{class:'mgrCard mgrSpaceVolume'});summary.append(mgrSpaceText('h3','卷容量'),mgrSpaceText('strong',volume?mgrSpaceBytes(volume.freeBytes)+' 可用':'暂无容量读数'));
 if(snapshot&&snapshot.volumes&&snapshot.volumes.length){const pick=make('select',{id:'mgr-space-volume',disabled:!!mgrSpace.busy,onChange:event=>{mgrSpace.volumeId=event.target.value;mgrSpace.targetDraft=null;void mgrLoadSpace();}});for(const v of snapshot.volumes)pick.append(make('option',{value:v.volumeId,text:v.label+' · '+v.rootIds.length+' 个已授权目录'}));pick.value=snapshot.selectedVolumeId;summary.append(make('label',{for:'mgr-space-volume',text:'展示卷'}),pick);}
 if(volume)summary.append(make('progress',{max:volume.totalBytes||1,value:volume.totalBytes-volume.freeBytes,'aria-label':'卷已用容量'}),mgrSpaceText('p',volume.path+' · 总计 '+mgrSpaceBytes(volume.totalBytes)+' · '+mgrSpaceTime(volume.checkedAtMs),'hint'));
 summary.append(mgrSpaceButton('mgr-space-reload','重读快照',()=>void mgrLoadSpace(),mgrSpace.busy));body.append(summary);
 const goal=make('section',{class:'mgrCard mgrSpaceGoal'});const target=make('input',{id:'mgr-space-target',type:'number',min:0,max:1000000,step:'any',value:mgrSpace.targetDraft??(snapshot?snapshot.targetGb:''),onInput:e=>{mgrSpace.targetDraft=e.target.value;}});
 goal.append(mgrSpaceText('h3','想释放多少空间？'),make('label',{for:'mgr-space-target',text:'释放目标（GB）'}),target,mgrSpaceButton('mgr-space-set-target','保存目标',()=>{if(!target.value.trim()||!target.checkValidity()){target.reportValidity();return;}void mgrSpaceAction('target',{targetGb:Number(target.value),...(snapshot&&snapshot.selectedVolumeId?{volumeId:snapshot.selectedVolumeId}:{})});},mgrSpace.busy));
 if(snapshot)goal.append(mgrSpaceText('p','已证实释放 '+mgrSpaceBytes(snapshot.verifiedFreedBytes??snapshot.safeBytes)+(snapshot.targetGb>0?' · 还差 '+mgrSpaceBytes(snapshot.shortfallBytes):' · 尚未设置目标')),mgrSpaceText('p',snapshot.potentialBytes==null?'条件清理估算：未知，当前没有经过核验的清理候选。':'条件清理估算：'+mgrSpaceBytes(snapshot.potentialBytes)+' 候选逻辑大小（不是已释放容量）。','hint'),mgrSpaceText('p',snapshot.explanation,'hint'));body.append(goal);
 const scopes=make('section',{class:'mgrCard mgrSpaceScopes'});const input=make('input',{type:'text',id:'mgr-space-root',placeholder:'输入一个本机目录的绝对路径',value:mgrSpace.rootDir,onInput:e=>{mgrSpace.rootDir=e.target.value;}});
 scopes.append(mgrSpaceText('h3','关注的目录'),make('label',{for:'mgr-space-root',text:'本次授权范围'}),input,mgrSpaceButton('mgr-space-baseline','授权并建立基线',()=>{if(!input.value.trim())return;mgrSpace.rootDir=input.value.trim();void mgrSpaceAction('baseline',{rootDir:mgrSpace.rootDir,authorized:true});},mgrSpace.busy),mgrSpaceText('p','只读取名称、大小与修改时间；不打开文件，不跨卷或跟随链接。','hint'));
 if(mgrSpace.busy==='baseline'||mgrSpace.busy==='refresh')scopes.append(mgrSpaceButton('mgr-space-cancel','取消扫描',()=>void mgrSpaceCancel(),mgrSpace.cancelPending));
 if(snapshot&&!snapshot.roots.length)scopes.append(mgrSpaceText('p','尚未授权任何目录。打开此页不会自动扫描。','hint'));
 body.append(scopes);const status=make('p',{role:'status','aria-live':'polite',class:'status'});setStatus(status,mgrSpace.busy?'正在处理…':mgrSpace.note,mgrSpace.error?'error':'');body.append(status);
 if(snapshot){const roots=snapshot.roots.filter(root=>!root.volumeId||root.volumeId===snapshot.selectedVolumeId);for(const root of roots)body.append(mgrSpaceRootRow(root));if(!roots.length&&snapshot.roots.length)scopes.append(mgrSpaceText('p','本卷还没有已授权的目录。','hint'));body.append(mgrSpaceGrowth(snapshot));}
 if(mgrArchive.selection||mgrArchive.receipt)body.append(mgrArchivePanel(snapshot));
 body.append(make('section',{id:'mgrSpaceSlimming','aria-label':'系统瘦身建议'}));if(typeof window!=='undefined'&&typeof window.dispatchEvent==='function'&&typeof CustomEvent==='function')window.dispatchEvent(new CustomEvent('mgr-space-rendered'));
}
`;
}
