---
name: pc-system-manager
description: "解释本机体检覆盖、只读空间快照、Windows 单项控制与桌宠联动；按实际证据确认操作。"
whenToUse: "用户需要体检、查看进程或空间、核对启动项或菜单、设置专注提醒或打开系统设置时。"
metadata:
  language: "zh"
  category: "pc-manager"
disable-model-invocation: false
user-invocable: true
---

# 体检与系统控制

管家路由前缀是 `/dsh-pet-7340/manager`。独立模式在回环地址校验来源和能力令牌，所有管家 GET 也需要凭据；使用已认证的页面，不记录令牌。默认先看状态，未经明确同意不更改系统设置，也不将进程、路径、命令行或历史交给模型或长期记忆。

## 解释现状

`GET /health` 给出 checkedAtMs、checkedCount、各项状态、score 与 grade。不可测的维度标为 skipped，没有可计分证据时为 null/unknown；即使成功枚举了启动项，也不等于有性能证据。用 `GET /monitor` 查看最近指标与开关，明确需要新采样才请求 refresh。进程按当前快照解释。定位和终止是不同操作；终止应单独核对 PID、对象和未保存工作的风险，不碰保护目标。

用户在桌宠问“查空间”或“生成只读预览”时，只用空间账本；解释选中项需根 ID、当期基线 ID 与从 1 起的行号。无基线不给虚构数值。管家聊天的 ephemeral 回合不进长期记忆；只有预览接收方、内容并收到限时单次确认才可发送数值摘要。忽略根、设置目标或改变提醒频率不是写文件授权。

## Windows 逐项控制

先用 `GET /startup` 或 `GET /context-menu` 看清单。这就是预览入口。展示具体名称、来源、命令、启用状态、权限与 readOnlyReason；读取不完整返回 503，不应显示为没有条目。只读项无可提交的 revision。仅明确支持的当前用户 Run 值、可核对的用户快捷方式或第三方静态经典菜单可能可改；动态 shellex、机器级、归属混合、系统核心与有恢复冲突的项保持只读。

征得本次同意后才能向对应的 `/startup/toggle` 或 `/context-menu/toggle` 发送 `{id,enabled,revision,confirmed:true}`。恢复也须重新读取当前修订、核对原记录和位置。外部变化、权限不足或记录失配就停下，保留恢复记录；不猜注册表键、不请求提权、不切换 CLSID。

`POST /quick-action` 的 open-storage-settings 与 open-apps-settings 只打开 Windows 设置，不执行清理或卸载。锁屏、关机、清空剪贴板等属于另一种动作，必须具体确认。专注提醒用 `GET/PUT /focus`；配置使用 `GET/PUT /config`，只展示脱敏值。
