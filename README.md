# MiniMaxTavern · 专为 MiniMax Code 开发的角色扮演酒馆插件（v2.3.0）

简体中文 · [English installation and user guide](README.en.md)

**v2.3.0 中英文切换**  在任意布局的顶栏点 **English** 切换到英文，点 **简体中文** 切回。首次打开默认中文，之后记住本机选择。

- 英文模式提供三张英文示例卡、英文内置预设和英文摘要指令。浏览器朗读优先匹配当前语言，手选音色仍然优先。
- 输入 `/save 标题` 保存进度，输入 `/load 关键词` 读取存档。两种语言下都能用 `/存档`、`/读取存档` 和 `/读档`。
- 切换语言无需联网，不会改写已有角色卡、故事、存档或自定义提示词。模型回复的语言也会受到角色设定、聊天历史和自定义指令影响。

**v2.2.0 角色卡导出**  在卡库、角色卡编辑器或工作台点「另存为…」，即可选择 PNG、JSON 或 ZIP（同时包含 PNG 和 JSON）。导出前请先保存编辑。卡库的「导出全部角色卡」会将所有 PNG 卡打包成 ZIP。

优先使用系统「另存为」窗口。若宿主未开放此功能，酒馆会提供可改名的保存窗口，支持全选路径，拖选到窗口外或点击背景时仍保留输入。

**零 SillyTavern 依赖 · 零 `node_modules` · 零编程工具权限 · 包体 < 1 MB · 开源可自由 DIY**

---

## 在 MiniMax Code 中一键安装

MiniMaxTavern 仅支持在 **MiniMax Code** 中运行。将下面两行复制到 MiniMax Code 的对话框并发送即可。

```text
请帮我安装并配置 MiniMaxTavern 轻应用插件：https://github.com/Tenhi98/MiniMaxTavern
请先克隆该仓库到临时目录，仔细阅读根目录的 INSTALL-FOR-AI.md 并严格按步骤完成部署、配对验证与临时文件清理。
```

MiniMax Code 会完成以下步骤
1. 拉取最新代码并安装主轻应用 `minimaxtavern` 与账号连接桥 `minimaxtavern-bridge` 到你本机的 `~/.minimax/plugins/`；
2. 在**你的本机**随机生成一把只属于你的 256-bit（64 位十六进制）防重放配对密钥，只连接**你自己当前登录的 MiniMax Code 账号**；
3. 自动完成安装完整性核验并清理临时克隆目录，无损保留已有存档与角色卡。

---

## 🔒 账号、额度与隐私安全机制

你可以放心安装、也可以放心 Fork 或分享本仓库，**绝不会泄漏原作者账号或误扣任何人的额度**：

- **严格本地回环通信**：账号连接桥（`minimaxtavern-bridge`）与酒馆服务（`minimaxtavern`）仅通过各自电脑本机的 `127.0.0.1` 端口通信，**无任何云端中转服务器、无遥测、无联网上报**。
- **每人独立额度与独立密钥**：别人从 GitHub 克隆后运行 `node scripts/deploy.mjs` 时，会在对方本机通过 `crypto.randomBytes(32)` 生成一把全新配对密钥，且扩展只桥接**安装者自己本机登录的 MiniMax Code 会话**（`ctx.model.complete`）。
- **源码仓库零敏感信息**：`.gitignore` 彻底屏蔽了所有运行期数据、密钥文件、备份和 `.tools/`；仓库里的连接桥源码仅保留占位符 `MT-PAIR-PLACEHOLDER`。可随时运行 `node scripts/check-release.mjs` 进行推库前自动隐私审查。
- **零编程工具权限**：`minimaxtavern/miniapp/miniapp.json` 零 `permissions` 声明；`minimaxtavern-bridge` 仅使用白名单只读/纯文本会话 API，不读工作区对话历史，不调用任何文件读写或命令行工具。

---

## ✨ 核心功能一览（v2.3.0）

- **双模型文字推理通道**：
  - **通道 1 · MiniMax Code 账号连接桥 v3（默认免 Key）**：直接借用你主窗口登录的账号额度，支持跨模型选择（M4 / DeepSeek / M3.1-Flash / M3 / 自定义 `provider/model`）、自定义 System Prompt、高 `maxTokens`、真·秒停取消。
  - **通道 2 · 自定义 API（流式）**：兼容 MiniMax 开放平台 / DeepSeek / OpenAI / 本地 Ollama，支持 SSE 逐字流式与免主窗口会话冷启动。
- **完整角色扮演生态**：
  - **角色卡工坊 & CCv2/CCv3 PNG/JSON 导入导出**：内置多开场白与 HTML 选单提取、Depth Prompt 读写、独立+内置世界书关键词匹配与实时命中预览。
  - **高兼容卡支持**：MVU `<JSONPatch>` / YAML `[initvar]` 变量演化、楼层与 Swipe 快照精确回溯、深度正则脚本清洗、严格零外联 (`connect-src 'none'`) `iframe` 安全沙箱状态栏。
  - **长篇记忆、`/存档` 与 `/读取存档`**：支持长期摘要记忆、Author's Note 深度注释、发前提示词与 Token 透视；输入 `/存档 [标题]` 自动归纳前情与 MVU 变量，随时 `/读取存档` 开启只有 1 楼总结的新轻量对话无缝续写。
  - **多角色群聊房间**：支持 2 位及以上角色同场、点选指定角色单独接话、顺序/随机轮流发言、仅发玩家发言。
- **多模态与可视化挂件**：
  - **语音朗读**：默认使用浏览器免费语音合成（纯前端零消耗），支持可选 OpenAI 兼容云端 TTS。
  - **MiniMax 原生生图 & 海螺视频**：同时支持 **MiniMax 国内站 (`api.minimaxi.com`) & 国际站 (`api.minimax.io`)** 双站 API Key 分别保存，内置 `image-01` / `MiniMax-H3-Image` 生图与 `MiniMax-Hailuo-2.3-Fast` 等文生/图生视频（点击已生成的楼层插画即可一键开拍），MP4 持久保存本地，绝不自动消耗额度。
  - **可视化 DIY 挂件**：内置 TRPG 掷骰器、剧情随手记便签与沙盒 DIY HTML/CSS/JS 小挂件槽，支持 3 套沉浸界面风格（现代三栏 / 星灯双栏 / 经典桌面）一键切换。

---

## 🛠️ 手动安装 / 升级（不使用 AI 时）

前提：已安装 Node.js >= 20 与 Git。

```bash
git clone https://github.com/Tenhi98/MiniMaxTavern.git minimaxtavern-src
cd minimaxtavern-src
node scripts/deploy.mjs
```

- **Windows 目标安装位置**：`%USERPROFILE%\.minimax\plugins\`
- **macOS / Linux 目标安装位置**：`~/.minimax/plugins/`
- **无损升级**：重复执行 `node scripts/deploy.mjs` 会自动先将旧版 `stories.json` 备份到 `~/.minimax/v2/plugin-data/liveboards/minimaxtavern/data/_minimaxtavern/backups/`，并完整保留你已有的角色卡、聊天存档、生图/视频与设置，同时沿用你本机原有配对密钥。

安装完毕后，在 MiniMax Code 轻应用列表中点击刷新或重启一次 MiniMax Code 即可使用。

---

## 🧪 给仓库维护者：上传 GitHub 前的自检命令

在执行 `git add` / `git commit` / `git push` 之前，务必先跑一次隐私安全检查与全量离线测试：

```bash
# 1. 检查待上传文件是否包含任何个人用户名、本机路径、真实 API Key 或配对密钥
node scripts/check-release.mjs

# 2. 运行全部 13 组离线自动化测试（测试使用 Node.js 22.13+，零模型额度消耗）
node scripts/test.mjs
```

更多二次开发与 DIY 改造指南见 [minimaxtavern/DIY-GUIDE.md](minimaxtavern/DIY-GUIDE.md)。
