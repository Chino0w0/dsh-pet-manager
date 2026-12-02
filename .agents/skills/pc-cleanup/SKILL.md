---
name: pc-cleanup
description: "在明确范围内审查空间证据、生成一次性清理预演，并按回执处理隔离与恢复。"
whenToUse: "用户需要核对磁盘占用、检查缓存或重复候选、预演清理或恢复隔离文件时。"
metadata:
  language: "zh"
  category: "pc-manager"
disable-model-invocation: false
user-invocable: true
---

# 空间审查与隔离恢复

先区分“为什么空间变少”“哪些文件值得看”“我确认处理这些候选”。第一种只读空间快照；第二种需要范围明确的发现或现有扫描；只有第三种进入执行。本文路径相对于 `/dsh-pet-7340/manager`。独立模式的管家接口（包括 GET）使用已认证的本地通道，不索要或输出令牌。

## 查空间

从 `GET /space` 或 `GET /space?volumeId=…` 读所选卷容量、基线时间、覆盖与变化。区分源卷可用空间、文件逻辑大小、潜在候选（`potentialBytes:null` 表示未知）和有凭据的释放量（`verifiedFreedBytes`）。近期增长只比较该卷有两期有效证据的根；目标按卷保存。没有授权根、没有可比较时间段或测量被截断，就说明限制，不主动全盘扫描。要建立基线需先展示具体根、取得授权并调用 `POST /space/baseline`。归档是保留原件的副本，隔离也是同卷操作；两者都不计为释放。

## 审查与预演

用户明确要审查时，说明分类、根和范围，再调用 `POST /cleaner/scan` 并保留返回的 `scanId`。用 `GET /cleaner/hotspots` 看目录桶，需要核对时才用 `POST /cleaner/inspect` 读取快照中的选定行。大文件、重复组、开发目录、书签、登录数据与个人文档都不能仅凭类别推断可删。优先核对旧的临时文件或明确的缓存数据；不确定项标为 caution，受保护或应保留项标为 do-not-delete。safe 也不是写授权。

模型审查可选。先说明接收方、匿名桶/文件编号、计数、大小、年龄以及用户额外填写的文字；偏好文字可能包含个人信息。分别在本次同步 `POST /cleaner/ai-plan` 或异步 `POST /cleaner/agent/start` 中传 `consentToModel:true`，仅适用于这次审查。异步状态按 `GET /cleaner/agent/status?jobId=…` 读取。不要把路径、文件名、正文、进程历史或凭据粘贴到模型输入，不允许模型扩展扫描范围或直接执行。

将用户所选的 `scanId` 与 `paths` 或 `bucketIds` 交给 `POST /cleaner/preview`；展示服务器返回的操作、实际候选、字节数、跳过项和到期时间。不要提交模型编造的路径。内置适配器只支持受限 Windows 文件的可恢复隔离。逐项同意后才调用 `POST /cleaner/execute`，传 `{scanId,planId,action:"quarantine",confirmed:true}`。其他部署只可使用这份计划明确支持的动作。重扫、计划过期、身份或保护条件变化、重放时停止，重新预演。

## 恢复与汇报

候选大小、隔离字节和回收字节都不是磁盘已释放量。逐项报告成功、跳过及失败。通过 `GET /cleaner/quarantine` 查看回执；用户要定位时用 `POST /cleaner/reveal {receiptId}`，只选中文件，不启动它。核对原位置后，用 `POST /cleaner/restore {receiptId,confirmed:true}` 恢复。若原位被占用、文件已变化或回执不完整，保留隔离文件与记录供用户核验；不要覆盖、永久删除或擅自清空回收站。
