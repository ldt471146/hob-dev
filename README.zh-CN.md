<div align="center">

<img src="web/public/icons/icon-192.png" width="92" alt="Hob 小黑图标" style="border-radius: 22px;" />

# Hob

**自托管多智能体个人助手工作台 —— 融合 Liquid Glass 液态玻璃界面、20 种可交互果冻宠物头像、本地 Markdown 记忆与 macOS / Windows 桌面端。**

[![基于上游](https://img.shields.io/badge/基于上游-FFatTiger%2Fhob%20v1.20-111827?style=flat-square)](https://github.com/FFatTiger/hob)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A5%2022-16a34a?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![桌面端](https://img.shields.io/badge/桌面端-macOS%20%26%20Windows-0071e3?style=flat-square)](#桌面端macos--windows)
[![许可证](https://img.shields.io/badge/license-MIT-2563eb?style=flat-square)](LICENSE)

[English](README.md) · [定制版特性](#本定制版核心增强) · [界面预览](#界面预览) · [快速开始](#快速开始) · [桌面端](#桌面端macos--windows) · [上游与致谢](#上游声明与致谢)

</div>

> **上游说明**：本项目基于开源项目 **[FFatTiger/hob](https://github.com/FFatTiger/hob)**（已同步至 `v1.20.0`）二次开发定制而成。核心多智能体运行时、后台任务调度、群聊话题、规则审批、技能沉淀与插件生态均源自上游 Hob；在此基础上深度重构了 Liquid Glass 视觉体验、果冻宠物动态头像体系、本地记忆与消息回溯、多助手协作控制以及 macOS / Windows Electron 桌面应用（含应用内轻量热更新）。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/assistant.png" />
    <img src="docs/screenshots/assistant.png" alt="Hob Liquid Glass 工作台：果冻宠物动态头像、实时任务卡、助手转交与侧栏详情" width="100%" />
  </picture>
</p>

---

## 本定制版核心增强

| 模块 | 增强内容 |
| --- | --- |
| **Liquid Glass UI v4** | 液态玻璃磨砂质感侧栏、双行悬浮输入岛、浅色 / 深色双主题自适应、可拖拽调节左右栏宽度、置顶头像拖放排序与取消置顶、`⌘K` / `Ctrl+K` 全局命令面板。 |
| **果冻宠物动态头像体系** | 彻底告别旧像素小火苗，升级为 **20 种 48 点平滑形变剪影 × 11 套官方高饱和色板 + 自定义 `#rrggbb` 调色盘**。内置 60fps 阻尼弹簧物理引擎，支持眼神随动、眨眼、打字点头、撸一撸、拖拽回弹与 6 种互动动作。 |
| **跨平台桌面端与热更新** | 内置 Electron 桌面壳（`electron/`），支持 **macOS arm64** 与 **Windows x64** 双平台原生窗口、托盘图标、自动托管本地后端、引导流程、以及 **~2.9MB 轻量运行层热更新**（支持 SHA-256 校验与整包回退）。 |
| **本地记忆与对话回溯** | 开箱即用的本地 Markdown 记忆检查器（`MEMORY.md`），无需额外外部记忆服务；支持消息一键回溯（自动备份）与离开期间的离线摘要。 |
| **更顺手的多 Bot 协同** | 单聊和群聊均支持直接叫智能体通过 `set_avatar` 改造型和颜色（内置中英文形状别名容错）；主助手支持在 `show_assistant` 查看头像、通过 `update_assistant` 调整思考档；群聊支持共享 Markdown 白板（`write_artifact` / `read_artifact`）、按序点名（`call_members`）以及 `owner` / `auto` / `all` 智能路由。 |
| **高频效率细节** | 输入框内联模型切换开关、服务商一键批量连通性检测、手动创建助手弹窗、以及完整对话导出 Markdown。 |

---

## 界面预览

### 果冻宠物换装台
支持 5×4 共 20 种几何与萌系造型、11 色官方色板与任意 HEX 自定义取色，右侧可直接点击「弹跳 / 摇头 / 探头 / 捏脸 / 压扁 / 庆祝」试玩果冻手感，也可以直接在聊天里一句话让助手自己换造型或改色。

![果冻宠物换装台：20 种造型、11 套配色、自定义取色与 6 种互动动作](docs/screenshots/pet-picker.png)

### 助手团队与群话题协作
把不同职责的助手拉进同一个群，支持群主统筹、自动选人或全员轮流回应；复杂任务开启独立话题，在输入框上方与任务卡上实时追踪待办进度，并在右侧共享白板协作编辑文档。

![群话题协作：待办进度、成员任务卡与右栏实时详情](docs/screenshots/chat.png)

### 对话里的交互卡片
助手与插件可以直接在消息流里渲染表格、折叠详情、以及混合选择与填空的提问卡，需要拍板的信息一次填完提交，不用来回复制粘贴。

![交互卡片：结构化表格与混合选择题、填空题的提问卡](docs/screenshots/cards.png)

### 浅色与深色模式

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/assistant.png" alt="浅色模式" /></td>
    <td width="50%"><img src="docs/screenshots/dark.png" alt="深色模式" /></td>
  </tr>
  <tr>
    <td align="center"><sub>浅色模式 · Liquid Glass</sub></td>
    <td align="center"><sub>深色模式 · Liquid Glass</sub></td>
  </tr>
</table>

---

## 核心能力（继承自上游 Hob）

- **单聊 + 后台任务闭环**：小事当场办，耗时任务交给后台 Worker 执行，任务卡实时展示进度，支持随时补充说明（`reply_job`）、前置依赖排队（`after`）和随时叫停。
- **规则与审批机制**：全局规则与助手规则决定哪些高风险操作需要先问你确认；批准一次即可顺手存为规则，后续同类操作自动放行。
- **跨助手转交与交回**：助手间按职责直接转交（`message_assistant`）并自动追踪回流；需主助手统筹时直接交回（`hand_back`）。
- **技能沉淀与智能定时**：跑通的做法可沉淀为带版本管理的技能（Skill）；定时任务可附带轻量检查脚本，有变化才唤醒模型，不空耗 Token。
- **插件、知识库与联网**：支持 MCP 工具插件与兼容 OpenCode 的供应商插件、本地/混合检索知识库（支持 PDF）、多引擎联网搜索、图像生成、本地密码库、可选云桌面浏览器以及项目目录绑定（自动读取 `AGENTS.md`）。

---

## 快速开始

环境要求：**Node.js 22+**，以及至少一个模型服务商的 API Key（或本机 Claude Code 订阅 / 供应商插件）。

```bash
git clone https://github.com/Usernames686/hob.git
cd hob
npm install
```

### 本地浏览器开发模式（热更新）

分别启动后端服务（默认端口 `30148`）与 Vite 前端（默认端口 `5173`）：

```bash
# 终端 1：后端服务（改动自动重载）
HOB_PASSWORD='设一个密码' npm run dev:server

# 终端 2：前端开发服务
npm run dev:web
```

浏览器打开 <http://localhost:5173> 登录，然后在 **设置 → 服务商** 填好 API Key，在 **设置 → 模型** 选好对话和任务模型即可开始使用。

> **免后端预览 UI**：访问 `http://localhost:5173/?mock=1` 即可用内置浏览器模拟数据体验完整界面，不需要启动服务端或配置模型。

### 从源码编译运行

```bash
npm run build
HOB_PASSWORD='设一个密码' npm start
```

打开 <http://127.0.0.1:30148> 即可。`HOB_PASSWORD` 仅首次启动时需要，之后以哈希形式保存在数据目录（默认 `~/.hob`）中。

### 用 Docker 部署（一条命令）

不装 Node、不拉仓库，直接用发布好的镜像起：

```bash
mkdir hob && cd hob
curl -fsSLO https://raw.githubusercontent.com/ldt471146/hob-dev/feature/avatar-upload/compose.yaml
echo 'HOB_PASSWORD=设一个密码' > .env
docker compose pull && docker compose up -d
```

打开 <http://127.0.0.1:30148>。更新也是 `docker compose pull && docker compose up -d`，数据都在 `hob-data` 卷里。备份、挂项目目录、改密码、发版流程见 [DEPLOY-DOCKER.md](DEPLOY-DOCKER.md)。

### 桌面端（macOS & Windows）

```bash
npm --prefix electron install

# 基于当前源码直接启动本地 Electron 桌面窗口
npm run desktop:dev

# 打包 macOS arm64 (.app / .dmg / .zip / runtime 热更新包)
npm run desktop:build

# 打包 Windows x64 (NSIS 安装包 / runtime 热更新包)
npm run build && npm --prefix electron run build:win
```

---

## 配置与数据目录

所有运行数据统一保存在 `HOB_HOME`（默认 `~/.hob`），按归属清晰分为 `system/`、`assistants/<id>/`、`groups/`、`knowledge/`、`skills/`、`plugins/`、`cache/` 和 `archive/`，备份该目录即可保留全部数据。

助手可以上传自己的图片头像（助手档案 → 点头像 → 「上传图片」）。图片经服务端校验、去掉 EXIF 后转成不超过 512 px 的静态 WebP，存在 `assistants/<id>/files/avatars/<sha256>.webp`，跟助手目录一起归档和备份；档案里只记哈希，切回内置造型后文件仍保留。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOB_HOME` | `~/.hob` | 数据根目录 |
| `HOB_PORT` | `30148` | 后端 HTTP / WebSocket 端口 |
| `HOB_HOST` | `127.0.0.1` | 监听地址 |
| `HOB_PASSWORD` | — | 初始登录密码（仅首次启动需要） |
| `HOB_TRUST_PROXY` | 关闭 | 只在 Hob 前面确实挂了反代时打开：信任 `X-Forwarded-For`/`X-Real-IP`/`X-Forwarded-Host`（取**最后一跳**）。默认关闭，只认连接的对端地址，客户端自带的反代头一律忽略。 |
| `HOB_WEB_PORT` | `5173` | 前端 Vite 开发端口 |
| `HOB_DESKTOP_URL` / `HOB_DESKTOP_TOKEN` | — | 可选云桌面服务地址与令牌 |

### 常用开发命令

```bash
npm test                      # 运行 Vitest 单元测试与集成测试
npm run typecheck             # TypeScript 全量类型检查
node scripts/make-icons.mjs   # 重新生成小黑网页与 PWA 静态图标
```

---

## 上游声明与致谢

- **上游项目**：本项目 fork 并二次开发自 **[FFatTiger/hob](https://github.com/FFatTiger/hob)**（MIT 许可证），衷心感谢上游作者与社区贡献者在多智能体架构、任务调度与插件生态上的杰出设计。
- **果冻宠物头像引擎**：灵感与核心物理动画引擎改编自 **[zhulin025/LaoA-GrokBot](https://github.com/zhulin025/LaoA-GrokBot)**（MIT 许可证）。
- **核心技术栈**：基于 [pi](https://github.com/earendil-works/pi) 智能体引擎、Node.js 22、TypeScript、Hono、Vite、React 19 与 Electron 构建。

## 许可证

本项目遵循 [MIT](LICENSE) 许可证开源。内置第三方组件保留其原有许可证（noVNC 使用 MPL-2.0，Playwright 使用 Apache-2.0）。
