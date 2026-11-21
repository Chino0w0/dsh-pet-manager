# 版权、许可与合规声明（NOTICE）

本项目 **`dsh-pet-manager`（DSH 桌宠系统管理器）** 为个人开源兴趣项目，基于开源项目 **[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)** Fork 并进行二次开发与功能扩展。

由于本仓库同时包含**程序源代码**与**社区二次创作角色素材**，两者适用不同的许可条款。使用、Fork 或再分发本项目前，请仔细阅读以下分层说明。

---

## 1. 上游来源与署名致谢

- **上游项目**：[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)
- **上游代码许可**：MIT License（`Copyright (c) 2026 PC2005-cloud`）
- **二创署名约定**：遵循原作者在公开渠道的署名要求，本项目在 GitHub 仓库主页、文档及发布说明中均完整保留原作者仓库地址 `<https://github.com/PC2005-cloud/dsh-pet>`。

---

## 2. 源代码与依赖许可（纯 MIT）

- 本仓库全部源代码（包括继承自 `dsh-pet` 的代码以及 `dsh-pet-manager` 新增的电脑管理模块代码）均采用 **[MIT License](LICENSE)** 开源发布。
- **合规改造（去 GPL 依赖）**：
  - 上游原依赖 `@andresaya/edge-tts` 的许可协议为 `GPL-3.0-only`。为保证本项目代码库与依赖链维持纯 MIT 兼容、避免 GPL 传染风险，本仓库已**彻底移除 `@andresaya/edge-tts`**。
  - 内置离线语音合成已替换为本仓库自研的零外部依赖本地系统 TTS 实现（`dsh-pet/src/host/voice/system-tts.ts`，支持 Windows SAPI / macOS `say` / Linux `espeak-ng`，遵循 MIT 协议）。
- 其余直接运行依赖的协议如下：
  - `@anthropic-ai/sdk`：Apache-2.0
  - `openai`：Apache-2.0
  - `@electron/get`、`@electron-internal/extract-zip`、`zod`：MIT

---

## 3. 角色形象与动画/表情包素材许可（CC BY-NC-SA 4.0 · 严禁商用）

本仓库内置的桌面宠物动画视频、预览图、设定参考图与表情包素材（主要位于 `dsh-pet/assets/webm/`、`dsh-pet/assets/preview/`、`dsh-pet/assets/memes/`、`dsh-pet/assets/main-character.png`、`dsh-pet/assets/logo.png`、`assets/screenshots/`、`prompts/` 等路径）**不适用 MIT 协议**，适用以下授权约束：

- **形象出处**：宠物形象为社区二创的 DeepSeek「大肥鱼」（女仆鲸鱼娘），**并非 DeepSeek 官方形象**。
  - 原型「溟月」出自 B 站 [@上善无形](https://space.bilibili.com/4456176)
  - DeepSeek 版（女仆鲸鱼娘）设计出自 B 站 [@ZipZipPipe](https://space.bilibili.com/4168597)
- **形象授权**：**[CC BY-NC-SA 4.0（署名 · 非商业性使用 · 相同方式共享）](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)**
- **原声明出处**：<https://www.bilibili.com/opus/1247156596114456581>
  > 「大肥鱼是遵守 CC BY-NC-SA 4.0 协议的形象，不可以以任何形式商业化。若您非常喜爱该形象，希望其拥有实体，您可以自行定制。」
- **强制约束**：
  1. **非商业性使用（NC）**：在包含上述角色素材的前提下，本项目及任何衍生版本**不得用于任何形式的商业化用途**（包括但不限于软件收费、付费会员、内置商业广告、付费推广变现、商业打包售卖等）。
  2. **署名（BY）**：公开传播、二次开发时须保留上游仓库与形象原作者署名。
  3. **相同方式共享（SA）**：若对大肥鱼动画或美术素材进行二次修改并公开发布，衍生素材同样须以 CC BY-NC-SA 4.0 协议共享。

> **若第三方仅希望按 MIT 协议复用代码底座（例如用于其他商业或自有品牌项目）**：请先彻底移除上述角色相关全部美术/视频素材与表情包，并替换为您拥有完整合法授权的原创角色素材。

---

## 4. 字体合规说明

- 上游仓库原内置的 `dsh-pet/assets/fonts/上首软糖体.ttf` 属于**上首造字**的商业版权字体（非免费商用授权）。
- 为消除字体版权与随软件打包分发风险，本仓库已**彻底移除该字体文件及相关 `@font-face` 引用**，默认改用无额外版权风险的系统字体栈（`Microsoft YaHei` / `PingFang SC` / `system-ui` 等）。

---

## 5. 其他素材与商标免责声明

- **其他静态素材**：`dsh-pet/assets/sound/click-duck.wav`、`dsh-pet/assets/pic/` 沿用自上游仓库，随个人开源项目非商业使用；如有商业再分发需求请一并替换。
- **商标声明**：
  - 本项目与 **DeepSeek** 官方无任何隶属、授权或背书关系。
  - 本项目为独立的开源桌面宠物与系统管理工具，与腾讯电脑管家、360 安全卫士等任何既有商业「电脑管家」品牌均无任何关联。
- **免责声明**：本项目按 MIT 协议以「现状（AS IS）」提供。电脑管理功能涉及文件系统、进程与启动项操作，尽管程序内置预览、回收站与回滚等安全护栏，使用者仍需在执行清理或整理操作前自行确认风险。
