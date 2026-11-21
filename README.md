# dsh-pet-manager 🐾🖥️

**DSH 桌宠系统管理器** —— 基于开源桌面宠物项目 **[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)** 二次开发的**开源桌面宠物 × 个人电脑管家**小软件。

> 本项目为个人开源兴趣项目。源代码采用 **MIT License**，已移除原仓库中的商业版权字体与 GPL-3.0 依赖；内置「大肥鱼」角色动画素材严格遵守 **CC BY-NC-SA 4.0（非商业 · 署名 · 相同方式共享）**，详见 [许可与合规声明](#许可署名与合规声明) 与 [NOTICE.md](NOTICE.md)。

---

## ✨ 项目定位：桌宠 + 电脑管家

相比传统笨重、爱弹广告的电脑管家，`dsh-pet-manager` 希望把日常高频的个人电脑管理能力，装进一只轻量、开源、会陪你互动的透明桌面宠物里：

1. **📊 实时系统监控与桌宠联动**：实时监测 CPU、内存、磁盘、温度与网速；电脑高负载或 C 盘告急时，桌宠自动冒汗提醒，恢复正常时雀跃庆祝。
2. **🧹 磁盘分析与安全垃圾清理**：透明扫描系统临时文件、浏览器/开发工具缓存、大文件与重复文件；先预览后清理、默认送入回收站、硬编码保护系统目录。
3. **🗂️ AI 文件整理与文档/软件归类**：结合 LLM Agent 分析桌面、下载目录与报告/文档文件，生成可视化整理方案（Dry-Run 预览 + 一键执行 + `undo-log` 撤销回滚）。
4. **⚙️ 进程、开机启动项与日常快捷控制**：卡死进程安全处理、开机自启项可恢复管理、以及锁屏、定时关机、久坐/专注提醒等桌宠右键快捷工具。

完整架构设计与阶段里程碑请查看 **[ROADMAP.md](ROADMAP.md)**。

---

## 🐾 已继承与已完成的底座能力

在开发电脑管家模块之前，本项目已完整继承 `dsh-pet` 的桌宠引擎，并完成了 **Phase 0 开源合规清理**：

- **100+ 透明桌面动画与物理交互**：待机、漫游、玩耍、睡觉、工作状态、点击 Q 弹、拖拽甩抛、多屏适配、多开与自定义宠物包（pet pack）。
- **独立桌面模式 & 本地 HTTP 接口**：支持脱离 DSH 直接作为独立 Electron 桌面应用运行，并保留完整的 `/dsh-pet-7340` 本地控制接口（见 [API.md](API.md) 与 [openapi.yaml](openapi.yaml)）。
- **对话、待办与环境感知**：支持 OpenAI / Anthropic 兼容模型聊天、待办事项提醒、城市天气查询与记忆系统（详见 [FEATURES.md](FEATURES.md)）。
- **开源合规改造（已完成）**：
  - ✅ **移除商业版权字体**：删除了原内置的 `上首软糖体.ttf`（上首造字），默认改为无版权风险的系统字体栈。
  - ✅ **移除 GPL-3.0 依赖**：彻底移除了 `@andresaya/edge-tts`（`GPL-3.0-only`），内置语音合成替换为零外部依赖、纯 MIT 协议的本地系统离线 TTS（Windows SAPI / macOS `say` / Linux `espeak-ng`）。
  - ✅ **补齐分层许可与署名声明**：新增 [NOTICE.md](NOTICE.md) 明确代码（MIT）与角色素材（CC BY-NC-SA 4.0）边界。

---

## 🚀 本地开发与运行

前置环境：**Node.js >= 22.12.0**、**pnpm**（或 npm）。

```bash
# 1. 克隆本仓库
git clone https://github.com/Chino0w0/dsh-pet-manager.git
cd dsh-pet-manager/dsh-pet

# 2. 安装依赖
pnpm install

# 3. 构建并运行检查与单元测试
npm run build
npm run typecheck
npm run lint
npm test

# 4. 启动独立桌面应用（无需安装 DSH）
npm run ensure:electron
npm run start:app
```

> 更多关于原始插件安装、配置项、自定义宠物制作链与对外接口的详细文档，可参考仓库内的 [INSTALL.md](INSTALL.md)、[CONFIG.md](CONFIG.md)、[FEATURES.md](FEATURES.md)、[MAKE-YOUR-OWN-PET.md](MAKE-YOUR-OWN-PET.md) 与 [API.md](API.md)。

---

## 🗺️ 开发路线概览

| 阶段 | 目标内容 | 状态 |
| :--- | :--- | :--- |
| **Phase 0** | Fork 建仓、移除商用字体与 GPL 依赖、完善合规声明与架构规划 | ✅ 已完成 |
| **Phase 1** | 搭建 `src/manager/` 管家内核骨架、独立仪表盘入口与安全护栏（白名单/回收站/回滚日志） | 🔜 计划中 |
| **Phase 2** | 实时系统监控采集（CPU/内存/磁盘/温度/网速）与桌宠动作/气泡联动 | 📋 规划中 |
| **Phase 3** | 磁盘空间分析、缓存与大文件/重复文件安全清理 | 📋 规划中 |
| **Phase 4** | AI 目录扫描、文档/软件分类规划（Dry-Run 预览与一键撤销） | 📋 规划中 |
| **Phase 5** | 进程管理、Windows 开机启动项管理与日常快捷控制 | 📋 规划中 |
| **Phase 6** | 轻量化性能优化与 Windows 绿色版自动打包发布（v1.0） | 📋 规划中 |

详细设计、架构图与安全护栏规范见 **[ROADMAP.md](ROADMAP.md)**。

---

## 📜 许可、署名与合规声明

详细条款请阅读 **[LICENSE](LICENSE)** 与 **[NOTICE.md](NOTICE.md)**，核心摘要如下：

- **上游致谢（二次开发署名）**：本项目 Fork 并基于 **[PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)** 开发，感谢原作者开源完整的桌宠引擎与素材制作工具链。
- **源代码许可**：**[MIT License](LICENSE)**（无 GPL 运行依赖；已移除 `@andresaya/edge-tts` 并替换为本地系统语音实现）。
- **字体合规**：已移除原仓库商业字体 `上首软糖体.ttf`，默认使用系统字体栈。
- **角色形象与动画素材许可（严禁商用）**：
  - 内置宠物形象为社区二创的 DeepSeek「大肥鱼」（女仆鲸鱼娘），**非 DeepSeek 官方形象**；原型「溟月」出自 B 站 [@上善无形](https://space.bilibili.com/4456176)，DeepSeek 版设计出自 B 站 [@ZipZipPipe](https://space.bilibili.com/4168597)。
  - 角色相关动画、设定图与表情包素材严格遵守 **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)**（署名 · 非商业性使用 · 相同方式共享），[声明原文](https://www.bilibili.com/opus/1247156596114456581)：「大肥鱼是遵守CC BY-NC-SA 4.0协议的形象，不可以以任何形式商业化。」
  - 本项目为纯粹的个人开源兴趣项目，不作任何商业用途。如需将本仓库代码用于商业软件，请先彻底移除内置角色素材并替换为您拥有完整授权的原创素材。
- **商标免责**：本项目与 DeepSeek 官方及任何既有商业「电脑管家」品牌均无隶属或背书关系。
