# MiniMaxTavern · 原生运行在 MiniMax Code 的类 ST 酒馆插件（v2.2.0）

**v2.2.0 角色卡导出**  在卡库、角色卡编辑器或工作台点「另存为…」，即可选择 PNG、JSON 或 ZIP（同时包含 PNG 和 JSON）。导出前请先保存编辑。卡库的「导出全部角色卡」会将所有 PNG 卡打包成 ZIP。

优先使用系统「另存为」窗口。若宿主未开放此功能，酒馆会提供可改名的保存窗口，支持全选路径，拖选到窗口外或点击背景时仍保留输入。

原生运行在 **MiniMax Code** 内的轻量级角色扮演酒馆插件（零外部依赖、零 `node_modules`、零编程工具权限、包体 < 1 MB，开源可自由 DIY）。

## 核心特性

- **彻底独立原生**：无需单独部署后端容器，无需捆绑 `node.exe` 或 `node_modules`，零编程 Agent 或命令执行权限。
- **双模型推理通道**：
  - **通道 1 · MiniMax Code 账号额度（连接桥 v3）**：免填 API Key，支持跨模型选择（M4 / DeepSeek / M3.1-Flash / M3 等）、Custom System Prompt、高 `maxTokens` 上限与真·秒停取消。
  - **通道 2 · 自定义 API（流式）**：兼容 MiniMax 开放平台 / OpenAI / DeepSeek / 本地 Ollama，原生支持 SSE 逐字流式输出与免会话冷启动。
- **完整角色卡与复杂卡兼容**：
  - **角色卡工坊**：标准 CCv2 / CCv3 PNG 与 JSON 导入导出、多开场白、HTML 选单提取、`Depth Prompt` 作者注释、内置/独立世界书实时触发预览。
  - **MVU 变量、正则与沙箱状态栏**：容错解析 `[initvar]` 与 `<UpdateVariable>`、楼层/Swipe 变量精准回溯、深度正则清洗、严格零外联 (`connect-src 'none'`) `iframe` 安全沙箱状态栏。
- **长篇记忆与 `/存档` 轻装续写**：
  - **长篇记忆 & 作者注释**：AI 一键归纳前情摘要 + 自定义 Depth Prompt 插入深度 + 超轮温和提醒。
  - **`/存档` 与 `/读取存档`**：一键保存剧情摘要与精确 MVU 状态快照，随时开一段轻量新对话无缝续写，支持发前提示词与 Token 构成透视。
- **多角色群聊、语音视频与 DIY 挂件**：
  - **多角色群聊**：点选任意成员Avatar接话、顺序/随机轮流、仅发玩家发言与群聊 `/存档`。
  - **TTS 与 MiniMax 原生生图/海螺视频**：默认浏览器免费中文朗读；支持 MiniMax 国内站 (`minimaxi.com`) 与国际站 (`minimax.io`) 双站原生生图（`image-01` / `MiniMax-H3-Image`）与海螺视频（文生/图生视频），严格手动触发，绝不自动扣费。
  - **可视化 DIY 小挂件**：内置 TRPG 掷骰器、随手记便签与沙盒自定义 HTML/CSS/JS 小挂件槽；支持三套沉浸界面风格切换与 [DIY-GUIDE.md](DIY-GUIDE.md) 自由改造。
