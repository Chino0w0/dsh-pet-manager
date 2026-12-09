# 脚本测试

`scripts/tests/` 下分两类，跑法不同：

| 类型                  | 文件                                                                                         | 跑法                   |
| --------------------- | -------------------------------------------------------------------------------------------- | ---------------------- |
| 纯 Node，不需要浏览器 | `flight-broadcast`、`packaged-dpi-probe-entry`、`range`、`user-data`、`x11-pointer`          | `npm run test:scripts` |
| 需要 Playwright       | `settings`（真实 React + Chromium）、`desktop-macos`（Playwright Electron，仅 macOS 有意义） | `npm run test:ui`      |

`test:ui` 跑整个目录，没装浏览器时会**失败**而不是跳过，所以日常改代码优先跑 `test:scripts`。新增纯 Node 测试后要同步加进 `package.json` 的 `test:scripts` 文件列表。

## 设置页浏览器回归

在 `dsh-pet/` 包目录运行：

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
npm run test:ui
```

Linux CI 缺少系统库时用 `pnpm exec playwright install --with-deps chromium`。

测试用真实 React 和 Chromium 渲染设置页，拦截配置与模型接口，验证加载、失败重试、恢复默认与保存，以及中英文窄窗口布局。只访问临时本地服务，不读取或修改用户的 DSH 配置。与 `npm test` 的 Node 单元测试分开运行，普通插件安装不下载浏览器。

可选设置 `DSH_PET_UI_ARTIFACTS` 为输出目录，保存布局截图。桌面 Electron 窗口、操作系统点击穿透和显示器缩放仍需另做运行时测试。

## Windows 空间管家实验

在包目录先执行 `npm run build`，再执行 `npm run test:space:e2e`。该用例启动正式 standalone 构建和独立的 Chromium 浏览器，使用一次性 DSH 配置与临时文件。若机器已有 Edge 或 Chrome，可以用 `DSH_PET_TEST_BROWSER` 指定可执行文件，不要求全局安装。浏览器端覆盖首页重复读取、目录基线、离线聊天、限域大文件、取消模型外发、校验归档副本，以及合成临时文件的预演、隔离与恢复。Windows 以外的套件明确跳过 Win32 隔离。

可选的 `npm run test:space:live` 只用于核对真实 DeepSeek 通道，不加入默认测试。需要自行提供环境变量 `DEEPSEEK_API_KEY`、`DSH_PET_LIVE_MODEL`，并显式设置 `DSH_PET_ALLOW_LIVE=1`。该命令会产生一次可能计费的请求：只向官方端点发送固定合成账本和分类提示，不读取个人文件、配置或聊天记录。输出仅含状态码、调用次数和通过/失败，不打印凭据或模型原文。
