# cliecy-pi-config

[pi coding agent](https://pi.dev) 的个人扩展与配置集合。所有扩展在日常主力机上长期运行，行为有对应测试或真机验证背书。

## 仓库内容

```
extensions/   15 个 pi 扩展（advisor、ask-sudo、auto-mode/、auto-recover、btw、changes/、
              doctor/、goal、handoff、jobs/、plan-mode/、smart-context、ssh-run、tokps、
              web-search）及公共辅助模块 _shared/aux-llm.ts
tests/        bun / node:test 与 python 测试
sync.sh       双向同步脚本（严格白名单，见下）
*.example     settings / mcp / models 的空白示例（从零起草，不含任何真实值）
keybindings.json
```

## 安装

前置：已安装 pi（≥1.7）并能运行 `pi` 命令；Node ≥24。

```bash
git clone https://github.com/cliecy/cliecy-pi-config.git
cd cliecy-pi-config
./sync.sh --apply        # 部署已发布扩展与 keybindings 到 ~/.pi/agent/
```

然后按需把示例复制为真实配置（**这些文件含个人偏好与凭据，被 .gitignore 挡在仓库外**）：

```bash
cp ~/.pi/agent/...      # 无需：--apply 不会触碰这些文件
cp settings.json.example ~/.pi/agent/settings.json   # 换成你的模型与 provider
cp mcp.json.example     ~/.pi/agent/mcp.json         # 换成你的 MCP 服务与令牌
cp models.json.example  ~/.pi/agent/models.json      # 换成你的模型清单与 apiKey
```

在 pi 中执行 `/reload` 或重启即可生效。

## 扩展一览

| 扩展 | 功能 |
|---|---|
| `advisor.ts` | 在重大决策、卡壳或需要第二意见时咨询更强的顾问模型；默认仅保留连续 3 次报错兜底不打扰强模型，弱模型可 `/advisor auto on` 开启每轮复核 |
| `ask-sudo.ts` | 本地管理员命令：pi 内确认后提权执行。桌面会话走 polkit 图形认证框（macOS 走 `osascript`）；SSH 等无头会话由 pi **让出前台终端**，以你的身份启动 `pkttyagent` 后运行 `pkexec`，密码从键盘直达认证代理，不经插件、不进会话记录。绕开了 polkit ≥127 下 pkexec 内置文本代理「输对密码也认证失败」的上游问题（[polkit#686](https://github.com/polkit-org/polkit/issues/686)）；无 polkit 时降级为交互式 `sudo -H` |
| `auto-mode/` | 分层命令审批门：默认 `light` 模式（强模型松绑，仅守高危黑名单 + 越界敏感写保护，零 LLM 延迟）；弱模型可切 `/auto mode balanced\|strict` 开启灰区分类器 + advisor 复判，支持 `/auto model` 独立快模型与本会话放行同类 |
| `auto-recover.ts` | 异常中止自动续跑兜底（默认关闭避免劫持手动 Esc/Ctrl-C 中断，`/recover on` 全局持久化开启） |
| `btw.ts` | 侧聊通道（`/btw` 或显式 `btw:`），不污染主对话 |
| `changes/` | `/changes`：本轮工作区文件变化快照与对比（含旧快照自动清理与敏感文件不落盘保护） |
| `doctor/` | `/doctor`：配置诊断（仓库默认值 vs 安装版 vs 会话加载值，仅展示差异摘要） |
| `goal.ts` | 目标跟踪与完成度检查 |
| `handoff.ts` | `/handoff`：跨会话交接摘要 |
| `jobs/` | `job_start/job_status/job_log/job_stop`：后台任务，人机共用同一套作业模型 |
| `plan-mode/` | `/plan`：计划模式，临时收窄工具集防执行副作用 |
| `smart-context.ts` | 上下文窗口动态发现 + 80% 阈值压缩 + 可配置摘要模型（`/smartctx summarizer <模型前缀｜off>`，默认由当前模型自压摘要） |
| `ssh-run.ts` | `ssh_run` 工具 + `/remote` 命令：远程执行不手写 `ssh host "…"`；提权文本先审批；需密码的远程 sudo 走**前台终端交接**——密码从键盘直达远端 pty，不经插件、不进会话记录，pi 只回收退出码 |
| `tokps.ts` | 流式吞吐显示（tok/s，区分中英文估算） |
| `web-search.ts` | `/search` + `web_search`/`web_fetch`：经 Exa 公共 MCP 联网搜索并按需阅读原文（支持 `/search-model` 独立阅读模型） |

## 测试

以下命令在发布仓库上全部通过（`workflows.test.mjs` 需要本机 PATH 里能找到 `pi`，用于解析宿主提供的 TypeBox，支持包目录直装、`install/releases` 与 Homebrew 三种安装布局；`ask-sudo.test.mjs` 用 `tests/typebox-stub.mjs` 桩，不依赖 pi，在 macOS 上也会伪装 Linux 跑全套通道用例）：

```bash
node --test tests/*.test.mjs
python3 tests/test_changes_rpc.py
python3 tests/test_doctor.py
python3 tests/test_job_guard.py
python3 tests/test_plan_execution.py
```

## sync.sh 与安全模型

公开版 `sync.sh` 双向都走**发布白名单**：

- **拉取**（默认模式）：只把仓库已有的扩展与 `keybindings.json` 收进仓库；`settings.json`、`mcp.json`、`models.json`、以及仓库中不存在的个人扩展一律跳过（会打印提示）
- **部署**（`--apply`）：只覆盖已发布扩展与 `keybindings.json`，不触碰你的真实配置、凭据文件与个人扩展

凭据与个人真实配置（`auth.json`、`settings.json`、`mcp.json`、`models.json` 等）都被 `.gitignore` 挡在仓库之外；pull 模式从设计上就不接触它们，即使误提交也会被 git 忽略。

## 许可

MIT（见 `LICENSE`）。
