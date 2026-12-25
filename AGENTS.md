# DSH OMC TUI · Agent 指令与开发规范

本项目是 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的原生全功能终端交互界面（TUI 投影层）。在参与本项目的开发、重构或调试时，必须严格遵守以下工程规范与契约。

---

## 🎯 核心架构与设计哲学

### 1. 契约原则：Runtime 归 Harness，Projection 归 TUI
* **TUI 是投影层而非独立 Runtime**：会话、Agent 状态、模型列表、技能（Skills）、权限（Permissions）、任务（Jobs）和持久化配置，均以 Harness 官方服务与 durable event 为唯一真相源。
* **业务写入走官方 API**：严禁在 TUI 本地私自伪造状态、截断 durable log 或绕过官方接口直接篡改底层配置。
* **无状态恢复（Event Sourcing）**：恢复会话（`dsh-omc-tui -c` / `dsh --resume`）时，所有 UI 均由持久化事件（`session/event`）重新投影构建。

---

## 🛠️ 技术栈与编码铁律

1. **纯原生 ESM JavaScript**
   * 运行环境：Node.js >= 20（以 `package.json` engines 为准），使用标准 ES Modules（`import` / `export`）。
2. **零重型外部 UI 库（Zero Dependencies for UI）**
   * 严禁引入 `chalk`、`blessed`、`ink`、`cli-boxes`、`strip-ansi` 等第三方终端库。
   * 所有 ANSI 256 色/TrueColor 颜色、光标控制、样式格式化均通过 `src/renderer/` 原生实现。
3. **东亚宽字符（CJK）与终端对齐安全**
   * 计算字符串视觉宽度必须使用 `src/renderer/ansi.js` 中的 `widthOf()` 与 `visibleOf()`，严禁使用 `.length` 直接作为终端列数，确保中文与宽字符不产生布局错位。
4. **主题系统（Themes）**
   * 所有前景色、背景色、分割线、Badge 均使用 `src/renderer/themes.js` 中定义的语义 Token（如 `ANSI.blue`、`ANSI.amber`、`ANSI.coral`、`ANSI.ink`、`ANSI.rule`）。

---

## 📁 目录结构与职责分工

* `src/renderer/`: 纯 ANSI 终端渲染与排版引擎
  * `ansi.js`: ANSI 解析、宽度计算、CJK 换行截断与辅助函数。
  * `markdown.js`: Claude Code 级别的 Markdown 渲染引擎（4 边闭合代码卡片、Unicode 表格网格 `┌┬┐├┼┤└┴┘`、列表与加粗）。
  * `themes.js`: 语义化色彩体系（`claude`、`deepseek`、`mono`、`light` 等）。
  * `transcript.js`: 会话历史（User Message、Thinking 链、Tool Call、Diff）的 ANSI 渲染与折叠。
  * `statusline.js`: 底部 4 行紧凑状态栏（Token 进度条、Context 消耗、权限档位、模型信息）。
  * `welcome.js`: 首屏引导卡片。
* `src/panels/`: 交互面板与选择器（Jobs 管理、设置、技能、模型选择、命令面板等）。
* `src/commands/`: 内置斜杠命令
  * `compact.js`: `/compact` 会话压缩与极简加载动效。
  * `btw.js`: `/btw` 旁路问答（不污染主会话上下文）。
  * `status.js`: `/status` 全局诊断面板。
  * `registry.js`: 统一命令注册与分发。
* `src/core/`: 事件定义、Token 解析与基础工具。
* `src/index.js`: TUI 核心控制器、PTY 事件循环与键盘输入响应。

---

## 🧪 验证与提交规范

### 1. 语法与模块验证
修改代码后，在终端中快速验证模块导入完整性：
```bash
node -e "Promise.all([import('./src/index.js'), import('./src/renderer/themes.js'), import('./src/commands/registry.js')]).then(() => console.log('✓ OK'))"
```

### 2. Git 提交规范 (Conventional Commits)
提交信息必须遵循语义化格式：
* `feat(...)`: 新功能或交互体验升级
* `fix(...)`: Bug 修复与异常处理
* `style(...)`: 终端排版、ANSI 配色或微调
* `refactor(...)`: 代码结构重构（不改变功能）
* `docs(...)`: 文档更新

### 3. npm 发布认证（本机约定）

用户授权发布后，**优先使用本机已有的 `npm_token`，不要默认要求浏览器登录或执行 `npm login`**。该方式已用于 2026-11-02 的 `v0.2.18` 发布。

1. 先在进程环境中查找 `npm_token`，兼容 `NPM_TOKEN`、`NODE_AUTH_TOKEN`。若进程未继承该变量，本机已确认的来源是 `~/.zprofile` 中的 `npm_token` 赋值；只安全解析目标变量，不执行或输出整个启动文件。
2. Token 仅通过子进程环境变量 `NODE_AUTH_TOKEN` 传递。创建权限为 `0600` 的临时 npm 配置，通过 `NPM_CONFIG_USERCONFIG` 指向它；配置只保存环境变量引用：

   ```ini
   registry=https://registry.npmjs.org/
   //registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}
   ```

3. 以下命令均在带有上述环境变量的子进程中执行。先校验账号，再发布已验证的 tarball；显式指定官方 Registry，避免默认镜像或旧认证配置干扰：

   ```sh
   npm whoami --registry=https://registry.npmjs.org
   npm publish "$release_tarball" --registry=https://registry.npmjs.org --access=public --tag=latest
   ```

4. 不带本机 Token 的普通 `npm whoami` 返回 `401`，不足以判断 Token 已失效；必须先按上述方式加载并校验。只有本机 Token 确实缺失、失效、权限不足或 Registry 明确要求额外认证时，才请用户补充认证操作。不得要求用户在聊天中粘贴密码、验证码或 Token。
5. 不得把 Token 放进命令行参数、仓库文件或持久化 `.npmrc`，也不得通过 `echo`、`env`、`set -x`、搜索结果或错误日志输出其值。处理命令输出时应遮蔽可能出现的 Token；无论成功或失败，均清理临时 npm 配置。
6. 发布后从官方 Registry 核验版本、`latest` 和 tarball integrity。发布命令成功后若单版本接口短暂返回 `404`，先检查缓存刷新后的包元数据，不要重复发布同一版本。

此约定只规定认证方式，不代表自动授权提交、推送或发布；这些操作仍须遵守用户的明确指令。
