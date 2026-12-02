# dsh-pet 对外 HTTP 接口一览

dsh-pet 的宿主半侧向 DSH 自己的 Web 服务注册了**一条前缀路由** `/dsh-pet-7340`，浏览器端、
桌面端、设置页与第三方插件全都访问同一份实现。本文只做**功能预览**（接口名 + 一句话），
完整契约——参数、响应体、字段含义、错误码与示例——见根目录的 [`openapi.yaml`](openapi.yaml)。

- **基址**：`http://127.0.0.1:<port>/dsh-pet-7340`，`<port>` 是 DSH Web 服务实际监听的端口
- **访问边界**：DSH 由宿主决定访问权限。独立模式检查回环 Host 与来源，写操作及 `manager`、`chat`、`whisper` 敏感读取需要进程令牌或控制台会话 cookie。请勿转发到公网。

---

## 一、读状态

| 接口                            | 功能                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `GET /dsh-pet-7340/state`       | **轮询唯一数据源**：所有状态位都在这里；带 `?since=&timeout=` 可长轮询                                     |
| `GET /dsh-pet-7340/config`      | 读合并后的成品配置（内置默认 + 用户层，字段已填满）                                                        |
| `GET /dsh-pet-7340/config/meta` | 配置文件路径、日志文件路径、各类数据落盘位置、卸载该用哪个 profile                                         |
| `GET /dsh-pet-7340/models`      | 可用服务商与模型清单（与 DSH 自己的模型选择器同源）                                                        |
| `GET /dsh-pet-7340/chat?pet=`   | 读某只桌宠最近的对话记忆窗口；带 `?rounds=` 可指定本次读取的轮数（0–200，不传用配置的 `chatMemoryRounds`） |
| `GET /dsh-pet-7340/pose?pet=`   | 读**桌面端**宠物的实况（位置 + 朝向）；网页端用客户端服务 `petApi7340`，不走这条路                         |

## 二、占用锁

| 接口                                   | 功能                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `POST /dsh-pet-7340/lock?pet=`         | **占用锁**：联动演出期间独占这只宠物（除持锁者外全静音）；取锁会先把它叫醒，占用期间不能再睡下；`lockId` 给了=续期、没给=新建，回 `lockId` + `expiresAt` |
| `POST /dsh-pet-7340/lock/release?pet=` | **释放占用**：`lockId`=持锁者收工 / `force`=用户接管（渲染端上报，第三方不用调）                                   |

**锁占用期间，桌宠完全静止**：它自己不动、也不弹气泡——余额、碎碎念、工作状态这些全都让路。

标了「（需锁）」的接口，第三方调用时**必须带上 `?lock=<lockId>`**。锁就是给第三方用的：带上它，
才能保证这段时间归你控制，不被别的插件、也不被桌宠自己的事件打断。没带 → `lock-required`；
编号不对 → `lock-lost`（附 `cause`：过期 / 已释放 / 被用户抢走）。

两条边界：

- **没有锁时**：不传 `?lock=` 一切照旧；传了 `?lock=` 说明你以为自己还持有 → 回 `lock-lost`，
  `cause` 告诉你锁是怎么没的（过期 / 已释放 / 被用户抢走）；
- **用户优先**：用户拖一下宠物、或把它隐藏 / 关闭，锁会立刻被撤掉。`/whisper`、`/balance`、`/chat`
  是用户自己点的入口（右键菜单 / 斜杠命令），占用期间照常可用。

## 三、让它说话（气泡）

| 接口                                   | 功能                                                                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /dsh-pet-7340/whisper?pet=`      | 让桌宠**生成**一句碎碎念（走当前模型）；响应带 `text`（配图时另有 `image`），同时照旧写进气泡                                                                                                                                                            |
| `POST /dsh-pet-7340/broadcast?pet=`    | **第三方投喂**（需锁）：把外部给定的文本写进气泡（不生成，只搬运）；配图（`image` 池内名 / `url` 自带地址）、时长、动画联动、是否念（`speak`，缺省不念）可选                                                                                             |
| `POST /dsh-pet-7340/bubble/clear?pet=` | **清空气泡**（需锁）：提前收起说话气泡（只动气泡，不动动画）                                                                                                                                                                                             |
| `POST /dsh-pet-7340/chat?pet=`         | 普通聊天生成并记录问答；只读管家回合返回 `ephemeral:true`，不写入对话记忆；响应带 `text`（配图时另有 `image`），同时照旧写进气泡。可选 `attachment`（`mediaType` + base64）随本轮送一张图：图片**记进记忆**（存附件引用，不存本体），但只影响这一轮、不进气泡；不传时行为与旧版逐字一致。配置 `chatAnimationEnabled` 时回复可带 `[动作:名称]`，采纳后与 `/anim` 同链路点播 |
| `DELETE /dsh-pet-7340/chat?pet=`       | **删除对话记忆**：带 `?ts=`（可重复，取自 `GET /chat` 的 `messages[].ts`）只删这些轮——一轮两条共享 `ts`，成对删；不带 `ts` 清空整只。响应 `{ ok: true, removed }`，删空后不留空对象                                                                      |
| `GET /dsh-pet-7340/chat/memory`        | 列出**已删宠物**残留的对话历史（宠物删了但历史还在，`GET /chat` 读不到）；只给条数与最后时间                                                                                                                                                             |
| `DELETE /dsh-pet-7340/chat/memory`     | 一次清空这些残留历史                                                                                                                                                                                                                                     |
| `GET /dsh-pet-7340/memory/providers`   | 记忆实现目录：`{ providers: [{ id, name }] }`，即配置项 `main.memoryProvider` 的取值来源；内置 `native` 恒在首位，其余按注册顺序追加                                                                                                                     |
| `POST /dsh-pet-7340/balance`           | 立即刷新一次余额（可见效果同样是弹气泡 + 档位动画）；带 `?pet=`（需 `surface=`）时只让这只弹，不带则所有开启余额的宠物都弹 |
| `POST /dsh-pet-7340/environment`       | **查环境**：城市 + 天气；带 `?pet=`（需 `surface=`）时写进 `sections.env`，`?fresh=1` 跳过缓存 |

## 四、让它做动作

| 接口                                      | 功能                                                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /dsh-pet-7340/anim?pet=`            | **点播动画**（需锁）：播池内名字（同右键「动作」菜单）或第三方自带的 `url`；`facing` 可选指定朝向（`left`/`right`，不传则不动朝向）；回 `playbackId`                           |
| `GET /dsh-pet-7340/playback/{id}`         | **播放回执**：查那次点播的真实状态；带 `?wait=&timeout=` 可挂起等待                                                                                                            |
| `POST /dsh-pet-7340/playback/{id}/report` | 渲染端上报播放状态（**内部通道**，第三方不用调）                                                                                                                               |
| `POST /dsh-pet-7340/pose/report?pet=`     | 桌面渲染端上报实况（**内部通道**，第三方不用调）                                                                                                                               |
| `POST /dsh-pet-7340/position?pet=`        | **位置控制**（需锁）：挪到归一化坐标，`mode` = 直接/弹簧/直线；不碰动画。额外回**夹取后**的 `x`/`y`                                                                            |
| `POST /dsh-pet-7340/throw?pet=`           | **原生抛掷**（需锁）：给桌宠一个初速度让它飞出去（`angle` 度、`power` 倍率）                                                                                                   |
| `POST /dsh-pet-7340/sleep?pet=`           | **让它睡下**：从 `animations.sleep` 里挑一整套（开始/循环/起来）写进 `pets.<id>.sleep`；睡着期间自动来源与手动触发一律拒绝（持锁时让路）；没配睡觉动画回 `no-sleep-animations` |
| `POST /dsh-pet-7340/wake?pet=`            | **叫醒**：播「起来」后回随机链；本来没睡也回 ok（幂等）                                                                                                                        |
| `POST /dsh-pet-7340/focus-session`        | **跳会话**：让页面切到指定会话；桌面端点会话气泡走这条                                                                                                                          |

## 五、改配置与重载

| 接口                             | 功能                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `PUT /dsh-pet-7340/config`       | 保存用户层配置（白名单重建，用户手写的精调字段会保留）                                                                 |
| `POST /dsh-pet-7340/config`      | 用内置默认整份覆盖用户配置，即「恢复默认」                                                                             |
| `POST /dsh-pet-7340/pet-display` | **改单只宠物的显示位置**（`web` / `desktop` / `both` / `none`），只传 `{ id, display }`                                |
| `POST /dsh-pet-7340/pet-config`  | **按种类写回全部实例**（`{ entry, pets }`，`entry` = `pet/<名>-config.json` 的前缀）；白名单重建，顶层动画池与人设保留 |
| `POST /dsh-pet-7340/reload`      | 重载桌面端（重启桌面宠物进程，按最新配置重建窗口）                                                                     |

## 六、第三方菜单项

| 接口                                         | 功能                                                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /dsh-pet-7340/menu/item`               | **注册菜单项**（该 `owner` 的菜单项整体覆盖）：`{ owner, labels: ["弹弓","钓鱼"], target?: "web"\|"desktop"\|"both" }`，`target` 不写 = 两端都显示 |
| `DELETE /dsh-pet-7340/menu/item?owner=`      | **清除菜单项**（该 `owner` 的全部项，幂等）：回 `{ ok: true, removed: 2 }`                                                                         |
| `GET /dsh-pet-7340/menu/events?owner=&wait=` | **查询触发**（读取即清空，`wait` = 长轮询毫秒数）：回 `{ 弹弓: "main", 钓鱼: null }`                                                               |
| `POST /dsh-pet-7340/menu/click`              | 渲染端上报点击（**内部通道**，第三方不用调）                                                                                                       |

第三方菜单项统一收在右键菜单的**「更多」**下。`label` 在全部第三方项里唯一时直接平铺
（`更多 / 弹弓`）；`label` 重名时，每个 `owner` 在「更多」下各占一个子菜单（`更多 / owner / label`），
靠它区分同名项。宿主自己的菜单项固定，不参与重名判定。

## 七、素材

| 接口                                     | 功能                                                              |
| ---------------------------------------- | ----------------------------------------------------------------- |
| `GET /dsh-pet-7340/thumb/{petId}/{file}` | 动画素材（`.webm` / `.mov`，按宠物归属）                          |
| `GET /dsh-pet-7340/font/{file}`          | 字体文件                                                          |
| `GET /dsh-pet-7340/pic/{file}`           | 通知图标（`pic/`）与表情包（`pic/memes/{素材根}/`，按宠物归属）   |
| `GET /dsh-pet-7340/attachment?id=`       | **取图**：把对话记忆里 `image.attachmentId`（`sha256:…`）换回图片 |
| `GET /dsh-pet-7340/logo?root=`           | 宠物头像：缺省回插件 logo（`assets/logo.png`）；带 `root=<素材根>` 时回该 pet pack 上传的头像，没有就回默认 |
| `GET /dsh-pet-7340/character?root=`      | **角色参考图**：按素材根回一张官方设定图（png / jpg / webp / gif），第三方自建生图时对齐角色用；**不代调生图模型**，出图与计费都在调用方 |
| `POST /dsh-pet-7340/pet-avatar?root=`    | **上传头像**：`{ base64 }`，覆盖写 `pet/<素材根>-avatar.<ext>`；`root=main`（内置）被拒 |

## 八、工作状态（外部写入）

| 接口                               | 功能                                                                 |
| ---------------------------------- | -------------------------------------------------------------------- |
| `POST /dsh-pet-7340/work-status`   | **外部写入工作状态**：`{ state, task? }`，固定外部槽，最后写入者生效 |
| `DELETE /dsh-pet-7340/work-status` | **清空外部槽**回空闲（幂等，204）                                    |

## 九、语音

| 接口                                     | 功能                                                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `POST /dsh-pet-7340/voice/speak`         | 合成并返回音频：`{ text, voice?, rate? }`；`voice` 是 `provider/音色` 限定 id，缺省用配置；命中缓存不再合成，队列最多排 3 个    |
| `POST /dsh-pet-7340/voice/hear`          | 识别音频回文字：`{ audio, provider? }`，16kHz/单声道/PCM16 WAV 的 base64，解码后上限 7 MiB；`provider` 缺省用配置 `speechProvider` |
| `GET /dsh-pet-7340/voice/voices`         | 音色目录：按 provider 分组，音色 `id` 是 `provider/音色` 限定形态；前端拿它渲染选择器，不要硬编码 id                            |
| `GET /dsh-pet-7340/voice/hear-providers` | 识别实现目录：`{ providers: [{ id, name }] }`，即 `/voice/hear` 的 `provider` 取值来源                                            |

## 十、待办事项

| 接口                              | 功能                                                         |
| --------------------------------- | ------------------------------------------------------------ |
| `GET /dsh-pet-7340/todos`         | 读取待办清单（未完成在前、到期越近越靠前，无期限垫底）       |
| `POST /dsh-pet-7340/todos`        | 新建一条：`{ text, dueAt? }`，`dueAt` 为 epoch 毫秒或 `null` |
| `PATCH /dsh-pet-7340/todos/{id}`  | 修改一条：`{ text?, dueAt?, done? }` 至少给一个              |
| `DELETE /dsh-pet-7340/todos/{id}` | 删除一条（幂等，回 `removed` 条数）                          |

## 十一、电脑管家

完整前缀规范共 88 条路径、100 个操作（不含 standalone 根端点）。下表路径相对于 `/dsh-pet-7340/manager`。管家有 42 条路径、44 个 HTTP 操作：`config` 与 `focus` 各有两个方法，其余路径各一个。该计数不含共享的 `POST /dsh-pet-7340/chat` 或 standalone 根路由。独立模式的整个管家前缀（含 GET）均需要 `X-DSH-Pet-Token` 或已认证控制台的 HttpOnly 会话 cookie；DSH 托管模式使用宿主的访问控制。不要将令牌贴进聊天、日志或文档。

### 空间账本与归档

| 方法与相对路径 | 请求与结果 |
| --- | --- |
| `GET /space` | 读 `{ok,snapshot}`：卷容量和授权根基线，不因打开页面或聊天而遍历目录。 |
| `POST /space/baseline` | `{rootDir,authorized:true}` 为指定根建立有界基线。 |
| `POST /space/refresh` | `{rootId}` 核对；仍新鲜则复用基线。 |
| `POST /space/cancel` | `{rootId}` 请求停止该根在途测量。 |
| `POST /space/ignore` | `{rootId,ignored}` 更改关注偏好，不移除目录。 |
| `POST /space/target` | `{targetGb,volumeId?}` 设置该卷的十进制 GB 目标，返回快照；不是写文件的授权。 |
| `POST /space/archive/preview` | `{rootId,baselineId,row,destinationRootId}`：1 起始行号；返回副本成本、目标卷信息与限时 `previewId`。 |
| `POST /space/archive/execute` | `{previewId,confirmed:true}`：校验并排他发布副本；回执含 `sha256,copiedBytes,sourceRetained,releasedBytes`。 |
| `POST /space/archive/cancel` | `{previewId}` 作废预览或取消该次在途复制。 |

### 分类审查、预演与恢复

| 方法与相对路径 | 请求与结果 |
| --- | --- |
| `POST /cleaner/scan` | 只读分类发现，返回 `{scanId,report,hotspots}`；大文件与重复文件分析限所选根。 |
| `GET /cleaner/hotspots` | 读取最近扫描聚合的目录桶；总量不是释放量。 |
| `POST /cleaner/inspect` | 用 `bucketId` 或 `dirPrefix` 在该快照中筛选和分页。 |
| `POST /cleaner/ai-plan` | 单次 `consentToModel:true` 后同步审查，返回 `plan`，不执行。 |
| `POST /cleaner/agent/start` | 单次 `consentToModel:true` 后启动有界的分步审查，返回 `job`。 |
| `GET /cleaner/agent/status` | 按 `jobId` 读取该次审查的状态与步骤。 |
| `POST /cleaner/preview` | `{scanId,paths?,bucketIds?,bucketAgeFilters?}`；至少选择一路，返回 `plan` 的候选、跳过数、到期时间、`action`、`planId`。 |
| `POST /cleaner/execute` | `{scanId,planId,confirmed:true,action}`；须与本次预览一致，单次消费。内置动作显式传 `quarantine`。 |
| `GET /cleaner/quarantine` | 列出隔离 `receipts`，含原位置、隔离位置、回执 ID 和大小。 |
| `POST /cleaner/reveal` | `{receiptId}`：只在资源管理器选中隔离位置，不启动文件。 |
| `POST /cleaner/restore` | `{receiptId,confirmed:true}`：核对身份并恢复到原位置，冲突时不覆盖。 |

### 目录检索与文件整理

| 方法与相对路径 | 请求与结果 |
| --- | --- |
| `GET /files/everything-status` | `?dir=` 在所选根做探测；缺根时不探测，不证明索引可用。 |
| `POST /files/large` | `{rootDir,minBytes?,limit?}`：默认 50 MiB、20 项（最多 100）。返回 `backend,coverage,partial,explanation,items:[{relativePath,sizeBytes,modifiedAt}]`；不是执行或打开文件的授权。非法参数 400，GET 405。 |
| `GET /files/search` | `?dir=<本机目录>&q=<关键词>&limit=<数量>`；`dir` 必填，返回 `mode,coverage,items,totalResults` 和可选的 `fallbackReason`。 |
| `POST /organizer/scan` | `{rootDir,inspectDocs?,maxFiles?}`：本地目录画像；默认不采样文档内容。 |
| `POST /organizer/disclosure` | `{rootDir,instruction?,inspectDocs?}` → `{ok:true,disclosure:{disclosureId,recipient,preview,expiresAtMs}}`；仅预览。 |
| `POST /organizer/ai-plan` | `{disclosureId,consentToModel:true}`：一次性发送已预览内容，返回整理计划。 |
| `POST /organizer/execute` | `{rootDir,plan,dryRun:true}` 先预演；真实执行须另行同意，可能返回 `batchId`。 |
| `GET /organizer/undo-logs` | 读可用的撤销批次，支持 `limit`。 |
| `POST /organizer/rollback` | `{batchId,dryRun?,conflictStrategy?}`；先显式预演，真实回滚须核对逐项结果与冲突。 |

### 配置、体检与系统控制

| 方法与相对路径 | 请求与结果 |
| --- | --- |
| `GET /config` | 读取脱敏配置，只展示密钥是否已配置。 |
| `PUT /config` | 合并受支持的配置补丁；改变偏好不授权对文件的操作。 |
| `GET /health` | 查看带采样时间的体检报告；查看 `checkedCount`，无有效计分证据时 `score:null,grade:"unknown"`。 |
| `GET /monitor` | 最近采样、历史和指标开关；`refresh=1` 请求采样。 |
| `GET /skills` | 列出内置或用户覆盖的技能摘要。 |
| `GET /processes` | 按 `sortBy`、`limit`、`search` 读本机进程和保护标记。 |
| `POST /processes/terminate` | `{pid}` 请求终止特定进程；可能损失未保存数据，保护目标拒绝。 |
| `POST /processes/locate` | `{exePath}` 在文件管理器定位，不执行该程序。 |
| `GET /startup` | 读取登录启动项的来源、命令、位置和预览修订；不完整返回 503。 |
| `POST /startup/toggle` | `{id,enabled,revision,confirmed:true}` 核对精确条目并切换；只读项不签发修订。 |
| `GET /context-menu` | 读取经典菜单的场景、归属、命令、保护原因和可用修订；不完整返回 503。 |
| `POST /context-menu/toggle` | 同样需要 `id,enabled,revision,confirmed:true`；只允许明确支持的 HKCU 第三方静态命令。 |
| `POST /quick-action` | 按 `action` 调系统入口，例如 `open-storage-settings`、`open-apps-settings`；打开设置不清理、不卸载。 |
| `GET /focus` | 读专注提醒配置及当前倒计时。 |
| `PUT /focus` | 更新配置或执行 `start/pause/resume/reset/stop`。 |

### 如何解释结果

`selectedVolumeId` 标识当前展示卷；`volumes` 给出卷标签、容量/时间或 null、`rootIds`、已证实释放和条件候选字节。`volume` 保留当前卷容量。根含 `volumeId`（未知可为 null）和带证据的用途分组 `purposes`；`recentGrowth` 只列当前卷可对比的正增长区间并按增长量降序。`verifiedFreedBytes` 为已证实释放，目前为 0，`safeBytes` 为其兼容值；`potentialBytes:null` 是没有候选证据，不能当成 0，也不能用它抵扣已实现的目标。目标按卷独立。

空间读取只观察授权根；`volume.checkedAtMs` 与目录 `baseline.checkedAtMs` 是两种时间。`visitedEntries`、`skippedEntries`、`truncated`、`reasons` 表示本次基线的覆盖；`deltaBytes:null` 表示没有可比较的变化量。`safeBytes` 和 `shortfallBytes` 不能从大文件榜单相加推导。归档成功保留原件，`releasedBytes` 为 0。隔离也是同卷改名，`quarantinedBytes` 不计为已释放的空间。

清理预演不是执行。请核对 `action`、候选明细、跳过项及到期时间，再提交服务端给出的 ID；重新扫描、过期、重放、文件被替换都不能复用旧决定。模型审查只收该次认可的匿名统计和选填文字，模型不能新建可执行候选。整理披露则可能含相对路径或文档摘要；应展示 `recipient`、完整 `preview` 和到期时间，再决定是否外发。

即使 HTTP 为 200，也要检查 `ok`、`reason` 或逐项结果。清理协议无效输入可回 400；独立模式未认证为 403；Windows 清单不完整为 503，不等于机器没有条目。恢复冲突时保留证据，不强制覆盖。

---

## state 详解

`GET /state` 是所有状态位的唯一出口，结构固定：

```jsonc
{
  "counter": 1755000000007,   // 整份 S 的版本号 = 最后一次写入的编号（顶层，不是叶子）
  "sections": {               // 全局段：所有端共享一份
    "balance": {…}, "workStatus": {…}, "notify": {…}, "config": {…}, "menu": {…}, "focusSession": {…}, "env": {…}
  },
  "pets": {                   // 每只宠物各自一份；键是宠物 id（可含点号，勿切分）
    "main": { "say": {…}, "anim": {…}, "position": {…}, "throw": {…}, "lock": {…}, "sleep": {…} }
  }
}
```

每个 `{…}` 是一个叶子 `{ counter, data }`：**`counter` 变了就表示它更新了**（唯一判据）。

**长轮询**：`?since=<上次的顶层 counter>&timeout=<ms>`（成对必填，上限 10s）。有字段改变就
**立刻返回**，否则一直挂到 `timeout` 到点；返回体与不带参数时一样。

**前端在每个需要的地方各存一份 `counter`**：首拉只记基线不渲染，之后一样就不渲染、不一样就
渲染并更新——据此判断变了没有、要不要触发。

## 独立模式（不打开 DSH）

不启动 DSH 时，同一份 `/dsh-pet-7340` 契约由本机服务提供，另外多出三个**挂在服务根上**的端点
（**不在 `/dsh-pet-7340` 前缀下**）：

| 接口                   | 功能                                                                                    |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `GET /`、`GET /health` | 服务与插件信息：名称、插件根与版本、监听端口、已运行秒数                                |
| `POST /shutdown`       | 优雅停机：释放插件注册的 effect（停止桌面助手、清掉周期定时器）后关闭服务，进程退出码 0 |

独立模式可使用已配置的模型；普通聊天未配置模型时明确失败。`POST /chat` 的管家回合返回 `{ok:true,text,ephemeral:true}`：只临时展示，不进入 `GET /chat` 历史与长期记忆。可以输入「查空间」「生成只读预览」或从空间页复制「解释选中项 根ID 基线ID #行号」。本地模板不依赖联网；可选的模型解读要先「预览外发摘要」，再用该回合的单次确认指令批准发送。

## 相关

- [`CORDIS.md`](CORDIS.md) —— 对外 Cordis 服务（客户端半侧，页面内 `ctx.get()`，不走网络）
- [`openapi.yaml`](openapi.yaml) —— 完整契约（OpenAPI 3.1，可直接导入 Swagger UI / Postman）
- [`tools/api-tester.html`](tools/api-tester.html) —— 桌宠控制台：扮演第三方消费方的示例页面，
  可直观试用上述接口（用 `node tools/api-tester.cjs` 启动，它会带上本地代理解决跨域）


