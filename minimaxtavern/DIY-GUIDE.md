# MiniMaxTavern 玩家自定义指南

欢迎把 **MiniMaxTavern** 改成完全属于你的样子！
修改已安装插件的前端文件后，在 MiniMax Code 中打开酒馆，按 `Ctrl + R` 刷新即可查看效果，无需编译。

---

## 一、改什么东西，去哪个文件？（地图索引）

| 你想改什么 | 去哪个文件 | 说明 |
| --- | --- | --- |
| **改配色、改字体、新增氛围背景皮肤** | `miniapp/client/styles/themes.css` | 所有颜色都是 CSS 变量，复制一段 `body[data-backdrop="..."]` 就能加新主题 |
| **改按钮、气泡、输入框、弹窗样式** | `miniapp/client/styles/base.css` | 聊天气泡、Markdown 排版、思考过程折叠盒都在这里 |
| **改三套布局（A/B/C）的排版结构** | `miniapp/client/styles/layouts.css` | 分别控制三栏、星灯双栏和经典顶部抽屉 |
| **改主页面结构、加新按钮或快捷键** | `miniapp/client/app.js` | 事件统一走 `data-action="..."`（注意保持无内联 `onclick`） |
| **改右侧工作台（世界书/记忆/状态/挂件/预设/角色/通道）** | `miniapp/client/panels/workbench.js` | 样式 A/B/C 共用同一套面板函数，改一处三套样式同时生效 |
| **写自定义交互小挂件（掷骰/便签/沙盒 HTML）** | `miniapp/client/panels/widgets.js` | 内置掷骰器 + 随手记 + 运行在零外联沙盒的 DIY 挂件槽，支持 `fillInput()` 与 `window.MVU_CONTEXT` |
| **改角色卡工坊 / 群聊 / 存档 / 提示词透视弹窗** | `miniapp/client/panels/modals.js` | 所有弹窗表单与预览界面 |
| **改角色语音朗读（浏览器免费 / 云端 TTS）** | `miniapp/client/renderer/tts.js` | 控制朗读前文本清洗（去除思考链/代码块/变量标签）与默认声线 |
| **改云端语音合成或 MiniMax 生图/海螺视频 API 请求** | `miniapp/node/providers/media.mjs` | 支持 MiniMax 国内/国际双站原生生图（`image-01` / `H3-Image`）、海螺视频（文生/图生视频）与 OpenAI 兼容协议 |
| **改社区预设 `.json` 导入与导出解析** | `miniapp/node/core/preset-io.mjs` | 将社区预设中的 `prompts[]` / `prompt_order[]` 映射为酒馆预设 |
| **加消息文本清洗（正则）/ 小挂件 / 状态栏** | `miniapp/client/renderer/pipeline.js`、`regex.js`、`sandbox.js` | 内置正则清洗、隔离 `iframe` 状态栏与 `registerTextTransform` 扩展钩子 |
| **改数值变量解析（MVU JSONPatch）** | `miniapp/node/core/variables.mjs` | 解析 `[initvar]`、`<UpdateVariable>`、楼层快照回溯与变量宏替换 |
| **改后端正则清洗规则引擎** | `miniapp/node/core/regex.mjs` | 控制发给模型前的规则过滤与楼层深度裁剪（`minDepth` / `maxDepth`） |
| **改 Markdown 渲染规则** | `miniapp/client/renderer/markdown.js` | 负责斜体、粗体、引号高亮、代码块 |
| **改提示词组装顺序 / 长期记忆 / 作者注释 / 群聊上下文** | `miniapp/node/core/prompt.mjs` | 控制 System Prompt、前情摘要、Depth Prompt 作者注释、世界书与群聊发言规则 |
| **改世界书触发匹配算法** | `miniapp/node/core/worldbook.mjs` | 关键词扫描、优先级与字数预算逻辑 |
| **新增其他大模型协议（如原生 Anthropic / Gemini）** | `miniapp/node/providers/` | 参考 `openai-compatible.mjs` 新增一个适配器并在 `tavern.mjs` 接入 |
| **改本地存档、群聊房间、进度存档点与挂件读写逻辑** | `miniapp/node/storage/store.mjs` | 模块化分文件存储（改动前请先备份数据目录） |

---

## 二、直接复制给大模型的 DIY 提示词示例

把下面任意一句发给 MiniMax Code 或其他大模型即可：

1. **直接在酒馆内粘贴 DIY 安全小挂件（零改源码，秒生效）**：
   > 点右侧「🧩 挂件」→「+ 新增挂件」，让任意大模型按下面格式写一段 HTML/CSS/JS 贴进去：
   > “请帮我写一个用于角色扮演的 HTML+JS 便携面板代码：页面顶部只读显示 `window.MVU_CONTEXT.variables.stat_data` 中的好感度和体力，下方放 3 个动作按钮，点击时调用 `fillInput('【动作】...')` 把行动填入对话框。不要使用外部 CDN。”

2. **加一套专属配色皮肤**：
   > “请阅读 `minimaxtavern/DIY-GUIDE.md`，在 `styles/themes.css` 里新增一个叫 `sakura-night`（樱夜绯红）的氛围背景主题，并在 `panels/workbench.js` 和 `app.js` 的背景选项里加上它。”

3. **加一个简单消息美化规则（如隐藏状态标签）**：
   > “请阅读 `minimaxtavern/DIY-GUIDE.md`，利用 `client/renderer/pipeline.js` 的 `registerTextTransform`，帮我把角色回复里的 `[OOC: ...]` 括号注释自动隐藏掉。”

4. **调整默认摘要字数或作者注释深度**：
   > “请阅读 `minimaxtavern/DIY-GUIDE.md`，修改 `node/core/prompt.mjs` 的 `buildSummaryPrompt`，让 `/存档` 自动生成摘要时额外汇总主角携带的重要道具清单。”

---

## 三、给大模型看的 4 条安全开发约束

1. **不要引入 `node_modules` 或外部打包工具**：保持后端纯 Node 内置模块、前端纯原生 ES Modules，确保插件可直接导入 MiniMax Code 运行。
2. **不要使用 HTML 内联事件（如 `onclick="..."`）**：服务端开启了严格 CSP (`script-src 'self'`)，所有按钮请使用 `data-action="..."` 并在 `app.js` 中统一监听。
3. **不要触碰或覆盖用户的备份目录**：用户真实存档位于 `%USERPROFILE%\.minimax\v2\plugin-data\liveboards\minimaxtavern\data\_minimaxtavern`，其中 `backups/` 为自动只读备份，切勿删除。
4. **不要让模型回复触发任何编程智能体或命令执行**：角色扮演内容视为不可信文本，渲染时必须保持 HTML 转义或放进无同源权限的隔离沙箱中。

## 维护中英文文案

在前端用 `tr('中文原文')` 标记界面文字，并在 `miniapp/client/locales/en.js` 添加对应英文。动态值使用 `{0}`、`{1}` 等占位符，展示到 HTML 前照常转义用户输入。把翻译调用放在渲染函数里，切换语言后即可重新取词。

内置提示词和预设的英文放在 `miniapp/node/locales/en.mjs`，保留 `{{char}}`、`{{user}}` 等宏。后端错误提示单独维护在 `miniapp/node/locales/errors.mjs`。不要对整段用户消息、角色卡或模型输出做词典替换。
