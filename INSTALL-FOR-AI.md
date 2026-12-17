# INSTALL-FOR-AI · AI Harness 自动安装与配置协议

本文档面向 **MiniMax Code、DSH、Claude Code 等 AI Coding Agent / Harness**，提供幂等、跨平台、零隐私泄露的 **MiniMaxTavern** 一键安装与核验步骤。

## 必须遵守的安全边界（Safety Rules）

1. **禁止篡改或覆盖用户现有存档数据**：用户真实数据位于 `~/.minimax/v2/plugin-data/liveboards/minimaxtavern/`（Windows 下为 `%USERPROFILE%\.minimax\v2\plugin-data\liveboards\minimaxtavern\`）。安装脚本只会增量更新插件程序目录并自动备份旧文件，严禁手动删除该数据目录。
2. **禁止泄露或打印真实密钥**：安装完成后，切勿读取、打印或向聊天窗口回显 `bridge-pair.key`、任何 `*.key` 文件或 `register.tsx` 中替换后的配对密钥内容；仅允许报告 `keyMatch: true/false` 布尔校验结果。
3. **禁止询问用户个人 API Key**：账号连接桥通过本机 MiniMax Code 当前已登录会话免 Key 运行，不要向用户索要任何 API Key、Cookie 或账号密码。
4. **仅使用临时克隆目录**：不要把本仓库长期留在用户的其他工作项目目录内；安装完成并校验通过后请清理临时克隆目录。

---

## 标准安装步骤（AI Harness 按顺序执行）

### 第 1 步：确定临时目录与系统平台

- 使用系统临时目录（例如 Node 的 `os.tmpdir()` 下的 `minimaxtavern-install`）：
  - **Windows (PowerShell)**：`$tmp = Join-Path ([System.IO.Path]::GetTempPath()) "minimaxtavern-install"`
  - **macOS / Linux (bash/zsh)**：`TMP_DIR="${TMPDIR:-/tmp}/minimaxtavern-install"`

### 第 2 步：克隆仓库到临时目录

如果上一次残留该临时目录，先清理再克隆：

- **Windows (PowerShell)**：
  ```powershell
  if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  git clone --depth 1 <REPO_URL> $tmp
  ```
- **macOS / Linux**：
  ```bash
  rm -rf "$TMP_DIR" && git clone --depth 1 <REPO_URL> "$TMP_DIR"
  ```

### 第 3 步：检查可用的 Node.js（>= 20）

优先检测 `node -v` 是否存在且主版本号 >= 20。
如果 Windows 上系统 `PATH` 里没有全局 `node`，可只读查找本机 MiniMax Code / VS Code 自带运行时（例如在 `$env:LOCALAPPDATA`、`%USERPROFILE%\.minimax` 下检索自带的 `node.exe`）作为本次执行脚本的解释器；若完全找不到 Node >= 20，请明确提示用户先安装 Node.js 20+ 并停止。

### 第 4 步：执行安全部署脚本（安装双插件 + 自动本地生成专属配对密钥）

进入临时目录 `$tmp`（或 `"$TMP_DIR"`）后执行：

```bash
node scripts/deploy.mjs
```

该脚本会自动完成以下全部工作：
1. 对源码执行零外部依赖、零 `node_modules` 与文件名 ASCII 规范校验；
2. 将 `minimaxtavern/`（轻应用主程序）与 `minimaxtavern-bridge/`（账号额度连接桥扩展）同步安装到 `~/.minimax/plugins/`；
3. 在 `~/.minimax/v2/plugin-data/liveboards/minimaxtavern/data/_minimaxtavern/bridge-pair.key` 中读取或**新生成一把仅属于当前电脑的 64 位随机十六进制配对密钥**，并同步写入已安装的 `minimaxtavern-bridge/hooks/register.tsx` 替换占位符 `MT-PAIR-PLACEHOLDER`；
4. 若检测到升级前旧版 `stories.json`，先自动备份至数据目录下的 `backups/` 中，完整保留用户现有角色卡与剧情存档；
5. 执行安装后完整性验证，若退出码非 `0` 请停止并向用户报告报错原文。

### 第 5 步：只读安装核验（不输出任何密钥内容）

在临时目录内运行只读核验命令，确认输出 `keyMatch: true`、`miniappPermissions: null`、`nonAscii: 0`、`hasPairLocal: false`：

```bash
node -e '
const fs = require("fs");
const path = require("path");
const os = require("os");
const mm = path.join(os.homedir(), ".minimax");
const pJson = JSON.parse(fs.readFileSync(path.join(mm, "plugins", "minimaxtavern", ".minimax-plugin", "plugin.json"), "utf8"));
const bJson = JSON.parse(fs.readFileSync(path.join(mm, "plugins", "minimaxtavern-bridge", ".minimax-plugin", "plugin.json"), "utf8"));
const mini = JSON.parse(fs.readFileSync(path.join(mm, "plugins", "minimaxtavern", "miniapp", "miniapp.json"), "utf8"));
const keyPath = path.join(mm, "v2", "plugin-data", "liveboards", "minimaxtavern", "data", "_minimaxtavern", "bridge-pair.key");
const tavKey = fs.readFileSync(keyPath, "utf8").trim();
const bridgeSrc = fs.readFileSync(path.join(mm, "plugins", "minimaxtavern-bridge", "hooks", "register.tsx"), "utf8");
const hasPairLocal = bridgeSrc.includes("pair.local") || fs.existsSync(path.join(mm, "plugins", "minimaxtavern-bridge", "hooks", "pair.local.ts"));
let nonAscii = 0;
(function scan(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (/[^\x00-\x7f]/.test(e.name)) nonAscii++;
    if (e.isDirectory()) scan(path.join(d, e.name));
  }
})(path.join(mm, "plugins", "minimaxtavern"));
console.log(JSON.stringify({
  tavernVersion: pJson.version,
  bridgeVersion: bJson.version,
  miniappPermissions: mini.permissions ?? null,
  keyMatch: /^[a-f0-9]{64}$/.test(tavKey) && bridgeSrc.includes(tavKey),
  nonAscii,
  hasPairLocal
}, null, 2));
'
```

### 第 6 步：清理临时目录并指引用户完成激活

1. 删除临时克隆目录（`$tmp` / `"$TMP_DIR"`）；
2. 告知用户：
   - **刷新或重启一次 MiniMax Code**，在轻应用列表中即可看到并打开 **MiniMaxTavern**；
   - 若要使用免 Key 的「MiniMax Code 账号额度」文字推理，只需在 MiniMax Code 主窗口**打开任意一个已有会话**（无需发消息），几秒内酒馆右上角状态灯会自动变绿连接；
   - 本次安装完全基于当前设备本机账号与本机随机配对密钥，绝不与仓库原作者或其他用户共享任何账号额度或数据。
