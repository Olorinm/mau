<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mau-dark.svg">
  <img src="docs/images/mau.svg" width="96" height="96" alt="Mau">
</picture>

# Mau

[English](README.md) | **简体中文**

**自由打造你的 AI 伙伴团队：让 Leader 分派工作，随时拉起多 Agent 讨论，本机与云端随处运行。**

[![CI](https://github.com/Olorinm/mau/actions/workflows/ci.yml/badge.svg)](https://github.com/Olorinm/mau/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Olorinm/mau?include_prereleases&label=release)](https://github.com/Olorinm/mau/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)

[本机试用](#本机试用) · [部署自己的](#部署自己的) · [命令行](#用命令行操作) · [文档](#文档)

<img src="docs/images/console-zh.png" width="860" alt="Mau 网页控制台：与一个伙伴对话，它把任务转给了另一个伙伴">

</div>

## 你能得到什么

- **是一支伙伴团队，不只是一个聊天机器人。** 每个伙伴有名字、职责、自己的记忆和对话；一个伙伴可以招募另一个，把活交出去并等它回信。
- **叫几位伙伴一起讨论，先独立思考再互评。** 让一个伙伴组织 2–4 位伙伴开讨论：大家先各自独立回答你的原话（不互相带节奏），下一轮再原样交换彼此的观点交叉评议（最多 3 轮），你可以实时看每个人的进度并随时插话。
- **事情聊长了，单独开个话题。** 可以从聊天顶部、任意一条消息或斜杠菜单里开话题，伙伴也能主动把大任务挪出主对话。每个话题有独立的上下文和标题，主对话保持清爽。
- **伙伴能跑在三个地方。** Cloudflare 云端沙箱、你本机（Docker 或不装容器的 native 进程），或者用配对码直接连上你电脑里已装好的 Agent。
- **用原生 Agent，不另造一套模型循环。** 默认用 Codex；同一个环境里也可以按方案配上 Claude、Antigravity 和 DeepSeek Harness。模型列表和审批模式（手动、自动、绕过）全部直接来自内核。
- **记东西有分寸，查记录查原文，还能定时干活。** 每个伙伴维护一份不超过 4,000 字的笔记，改了什么都有记录、能撤销；用 `session_search` 直接搜历史原文片段；例行工作交给定时规则。
- **在哪都能找到它们，控制权留给自己。** 网页控制台、命令行、飞书、微信、Telegram、邮件和 Bark 推送共用同一份聊天记录。服务跑在你自己的 Cloudflare 账号和 Access 登录之后；连接器凭证不进沙箱，写操作默认等你点卡片批准，云端沙箱的联网也受网关限制。
- **人能用，Agent 自己也能直接操作。** 本地启动、云端部署、体检排错，都是一条命令。所有 CLI 命令都输出 JSON，`mau api` 列出全部 HTTP 接口；你也可以给其他 Agent 发一把带权限范围、随时能收回的令牌。

## 本机试用

需要 Node.js 24+、正在运行的 Docker，以及 Codex 登录（`codex login`），不需要任何云账号。

```sh
git clone https://github.com/Olorinm/mau && cd mau
node scripts/bootstrap.mjs && npm run build && npm run build:web
node dist/cli.js local                                    # 保持运行，并打印网页控制台地址
```

另开一个终端：

```sh
node dist/cli.js partner create helper --profile codex    # 第一次创建大约需要两分钟
node dist/cli.js chat send helper "hello"
```

```jsonc
{
  "state": "completed",
  "replies": [{ "role": "assistant", "sender": "helper", "text": "Hello! What would you like to work on?" }],
  "pendingCards": []
  // 省略了 id 和时间戳
}
```

不想用 Docker，想直接跑你电脑上已经装好的 Agent？把启动命令换成 `node dist/cli.js local --mode native` 就行（加上 `--workspace /绝对路径` 可以指定项目目录）。详见 [本机模式](docs/local.md#managed-partners-using-local-processes)（英文）。

## 部署自己的

Mau 跑在你自己的 Cloudflare 账号里：一个 Worker 加一个容器。在同一份代码目录下运行：

```sh
node dist/cli.js deploy --hostname mau.example.com --owner-email you@example.com
```

命令会自动建好存储桶、沙箱网关、Cloudflare Access 登录和配置，然后部署。每一步都会先检查是不是已经建过，中断了重跑就能接着来，以后升级也是同一条命令；遇到你当前凭证办不到的步骤，会直接写明怎么手动做、做完怎么续上。

```sh
node dist/cli.js doctor        # 查出缺什么、坏了什么，每条都给修复办法
```

云端部署默认常驻，沙箱归档默认留日备和周备；Mau 自身状态的备份需要你自己另配备份入口。前置条件、令牌权限、`--mode on-demand` 和 `--backup-policy rolling` 见 [部署指南](docs/deployment.md)（英文，含 [按需容器与备份说明](docs/deployment.md#optional-on-demand-containers)）。

## 用命令行操作

在任意机器装上轻量客户端（不带服务端依赖）并登录：

```sh
npm install --global https://github.com/Olorinm/mau/releases/download/v0.1.0-alpha.101/olorinm-mau-cli-0.1.0-alpha.101.tgz
mau login https://mau.example.com
```

可以用当前名字或 ID 指定伙伴（写脚本建议用 `id:UUID`，以后改了名也不会找错）：

| 命令 | 做什么 |
| --- | --- |
| `mau partner create scout --share helper --duty "Finds sources"` | 在 helper 的沙箱里再建一个伙伴 |
| `mau chat send helper "Summarise yesterday's notes"` | 发消息、等它答完并打印回复 |
| `mau card list` · `mau card answer helper CARD_ID Approve` | 查看并回答待审批或提问卡片 |
| `mau memory show helper` · `mau channel connect helper feishu` | 看伙伴记住了什么，或接上聊天软件 |
| `mau token create my-agent --scope chat --scope approve` | 给自动化工具发一把有范围、会过期、可收回的令牌 |
| `mau api` | 列出全部 HTTP 接口；`mau api METHOD PATH` 直接调用 |

命令全程不弹窗、不停下来追问：正常时标准输出是一段 JSON，失败时退出码为 1 并在标准错误最后一行输出 JSON。完整命令见 [docs/cli.md](docs/cli.md)（英文）或 `mau --help`。

## 工作原理

Mau 是架在 [Agent Kit](https://github.com/Olorinm/agent-kit/blob/main/README.zh-CN.md) 上很薄的一层产品，用 `components.json` 锁定一个版本，自己不写模型循环。

```text
你 ── 网页 · 命令行 · 聊天软件 ──▶ Router ──▶ Host ──▶ 原生 Agent（Codex、Claude、Antigravity…）
                                     │           └── 运行在 Environment（Cloudflare、Docker 或 native）
                                     └── Connectors：Google、GitHub、Notion、飞书、邮箱、远程 MCP、浏览器
```

| 组成 | 干什么 |
| --- | --- |
| [Router](https://github.com/Olorinm/agent-kit/tree/main/packages/router) | 管账号、聊天渠道、统一聊天记录和持久投递 |
| [Host](https://github.com/Olorinm/agent-kit/tree/main/packages/host) | 跑原生 Agent，保留它自己的会话、工具、模型和审批 |
| [Environment](https://github.com/Olorinm/agent-kit/tree/main/packages/environment) | 负责创建、暂停和恢复运行环境（Cloudflare、Docker 或 native） |
| [Connectors](https://github.com/Olorinm/agent-kit/tree/main/packages/connectors) | 接外部服务，把连接器凭证和默认写审批留在沙箱外面 |
| **Mau** | 伙伴、话题、记忆、定时任务、网页控制台、命令行和部署 |

## 使用前先了解

- **还在早期（Alpha）。** Mau 处于 alpha 阶段，不承诺生产级稳定，也没做过独立安全审计。漏洞上报和核心安全边界看 Agent Kit 的 [SECURITY.md](https://github.com/Olorinm/agent-kit/blob/main/SECURITY.md)。
- **云端部署。** 每次部署只跑一个容器（Worker 部署用不了 `mau ssh`）。如果选滚动备份，只保留最新一份——校验通过只说明文件完整，不等于已经演练过解密恢复。
- **本地模式只适合单人试用。** 只监听 `127.0.0.1`，靠本地私有文件里的令牌登录。Docker 沙箱不限制联网、没有备份、最多建 3 个环境；`local --mode native` 干脆没有隔离，直接用你电脑上的文件、登录态和网络，空闲也不会自动停（云端和 Docker 沙箱默认闲置 10 分钟会暂停）。
- **连到你电脑上的伙伴。** Mau 只替它收发消息和支持的附件、转发审批、按停止；它用不了 Mau 的记忆、连接器、技能、定时任务和 SSH，不能被招募，也不会主动找别的伙伴。它在你电脑上能动什么全看本机 Host 的配置，没用掉的配对码请当密码保管。
- **审批、外部服务和记忆。** 连接器的写操作默认要你点卡片批准，但你可以把某些操作设为直接放行。内核的「绕过模式」是另一回事：它跳过的是内核自己的命令/改文件确认，在 Codex 上还会放开整个原生沙箱。[IMAP 邮箱和远程 MCP](docs/web.zh-CN.md#同时连接-gmail-和网易邮箱) 可和 OAuth 账号同时使用，按连接分配伙伴和设置权限。记忆检查只是多一层防护，不是绝对保险；搜索聊天记录时只搜提问和最终回答，不含中间步骤。

## 文档

| 文档 | 内容 |
| --- | --- |
| [本地模式](docs/local.md)（英文） | 本机 Docker 与 native 进程模式 |
| [部署](docs/deployment.md)（英文） | 云端部署、升级、`doctor`、状态与备份 |
| [命令行](docs/cli.md)（英文） | 全部命令与 JSON 输出约定 |
| [网页控制台](docs/web.zh-CN.md) · [English](docs/web.md) | 登录、对话、话题、多伙伴讨论、审批与应用 |
| [环境](docs/environments.zh-CN.md) · [English](docs/environments.md) | 环境方案、多内核、共用沙箱、SSH |
| [伙伴、话题与定时任务](docs/native-work.md)（英文） | 伙伴协作、多伙伴讨论、话题交接、检索与定时规则 |
| [连接你电脑上的 Agent](docs/external-agents.md)（英文） | 配对接入本机已有 Agent，以及它能做什么、不能做什么 |
| [记忆机制](docs/hermes-memory.md)（英文） | 有界记忆快照、审批与修改记录 |
| [连接器账号](docs/connector-accounts.md)（英文） | 接入外部服务与逐项操作权限 |
| [环境替换](docs/environment-replacement.md)（英文） | 替换伙伴的运行环境，以及哪些内容会被重置 |

## 开发

```sh
node scripts/bootstrap.mjs   # 下载锁定的 Agent Kit 版本并安装依赖
npm run build && npm test
```

服务端需要 Node.js 24.22.2 或更新版本。网页控制台与组件包位于 [`web/`](web) 和 [`web/ui`](web/ui/README.md)。

## 许可

[MIT](LICENSE)。第三方声明见 [NOTICE](NOTICE)。
