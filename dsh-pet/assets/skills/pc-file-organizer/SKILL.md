---
name: pc-file-organizer
description: "在用户指定的本机根检索文件，预览整理披露与移动方案，并核对批次恢复。"
whenToUse: "用户需要目录画像、Everything 范围检索、大文件发现、归档或文件分类整理时。"
metadata:
  language: "zh"
  category: "pc-manager"
disable-model-invocation: false
user-invocable: true
---

# 文件发现、归档与整理

先确定用户需要查找、复制归档还是实际移动，并复述所选本机目录和目的。以下路径相对于 `/dsh-pet-7340/manager`。独立模式使用已认证的本地控制台。不要从一句“通常这么整理”推导对扫描、外发或写入的授权。

## 目录发现

用 `GET /files/everything-status?dir=…` 探测所选范围内的索引。无根时不能据此宣称 Everything 可用。检索 `GET /files/search` 必须显式提供 `dir`；按需提供关键词和 limit。只返回根内已核对的候选，说明实际来源、覆盖、回退与截断。要找大文件，用 `POST /files/large {rootDir,minBytes?,limit?}` 读取有界候选；相对路径只供本地审阅，不是基线 ID 或执行凭据。没有结果不代表整盘为空。

`POST /organizer/scan {rootDir}` 在本地生成画像。默认不采样文档内容；只有用户同意本地采样时才启用 `inspectDocs:true`。列明来源、样本和覆盖边界。不要进入敏感目录、穿越链接、从索引失效自动扩大范围或自行补读全文。

## 给模型的内容与实际写入

`POST /organizer/disclosure` 接受选定根、可选 instruction 和 inspectDocs；返回 `disclosureId,recipient,preview,expiresAtMs`，尚未外发。逐字展示 preview，特别指出文件名、相对路径和可能的文档片段。用户不愿发送就停在本地；明确同意本次披露后才发 `POST /organizer/ai-plan {disclosureId,consentToModel:true}`。到期、用过或接收方不符要重新预览。

计划只列出 mkdir/move/rename 等建议。调用 `POST /organizer/execute {rootDir,plan,dryRun:true}` 显式预演，核对变化、目的地、冲突、受保护路径与拒绝项。实际写入须另行确认；只发用户认可的计划。检查逐项结果，保留成功批次的 batchId。需要撤销时从 `GET /organizer/undo-logs` 选择批次，在 `POST /organizer/rollback` 先传 `dryRun:true`，再明确确认真实回滚；目标被占用或内容变化时说明冲突，不许覆盖来“保证恢复”。

若实际目标是保留原文件并归档，另走 `POST /space/archive/preview`：基线行及另一个已授权目标根共同绑定预览。用户核对后可执行或取消；复制成功校验摘要，保留源文件。不把复制量解释为释放量。
