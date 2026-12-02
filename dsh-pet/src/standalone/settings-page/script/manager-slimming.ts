/** 空间首页的系统瘦身入口，只转交系统或应用处理，不扫描、删除或卸载。 */
export function slimmingScript(): string {
  return `
function mountSlimmingGuide() {
  const host = byId('mgrSpaceSlimming');
  if (!host || host.children.length) return;
  const result = make('p', {class:'status', role:'status', 'aria-live':'polite'});
  const handoff = (label, action) => make('button', {class:'btn mgrBtnSm',type:'button',text:label,onClick:async () => {
    try {
      const reply = await callApi('POST','/manager/quick-action',{action:action});
      const outcome = reply.result || reply;
      setStatus(result, outcome.message || '请在系统设置中继续。',outcome.ok ? 'ok' : 'error');
    } catch (error) { setStatus(result,error.message || '无法打开系统设置','error'); }
  }});
  const details = make('details', {id:'mgr-slimming-guide'}, [
    make('summary', {text:'其他空间可以怎样释放？'}),
    make('p', {class:'cardHint',text:'这里不运行清理命令。涉及更新回退、云同步和应用数据时，交给它们自己的管理器。'}),
  ]);
  const rows = [
    ['Windows 更新和旧版本','打开「系统 → 存储 → 清理建议」。移除以前的 Windows 安装可能无法回退版本，不要手动删除系统组件。','打开存储设置','open-storage-settings'],
    ['大型应用和游戏','在「已安装的应用」按大小排序；游戏迁移用启动器自己的移动功能，保留存档。','打开已安装的应用','open-apps-settings'],
    ['OneDrive 同步目录','确认云端已同步后，在资源管理器对文件选择「释放空间」，只移除本地副本；不要选「删除」。'],
    ['开发缓存、Docker 与 WSL','到对应包管理器或 Docker Desktop 查看缓存和镜像。缓存以后可能重新下载；数据卷、数据库和虚拟磁盘不交给通用清理。'],
    ['回收站与隔离区','移到同盘回收站或隔离区不等于腾出等量空间。先确认不需要恢复，再由你在系统内处理；管家不会清空回收站。'],
  ];
  for (const [name, hint, label, action] of rows) {
    details.append(make('div',{class:'mgrListItem'},[
      make('div',{class:'mgrListMain'},[make('strong',{text:name}), make('p',{class:'mgrListSub',text:hint})]),
      action ? handoff(label,action) : null,
    ]));
  }
  details.append(result);
  host.append(details);
}
if(typeof window.addEventListener==='function') window.addEventListener('mgr-space-rendered',mountSlimmingGuide);
`;
}
