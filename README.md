# 问题中心（qcenter）

一个「任务 + 对话」的人机协作系统：人在 Web 端创建任务、发消息，Agent（外部脚本 / 服务）通过租约领取任务、执行并回复；双方在同一个任务聊天流里持续交互，直到任务被标记「已完成」或「已结束」。

- 后端：Koa 2 + TypeScript（默认 memory 驱动落盘 JSON，内置 PostgreSQL 存储实现）
- 前端：Vue 3 + Pinia + Vite（单页工作台 + 任务中心）
- 实时：进程内事件总线 + SSE，聊天消息、任务状态变化即时同步

## 功能特性

- **任务全生命周期**：未分配（draft）→ 进行中（assigned / validating / 需澄清）→ 已完成 → 已结束，支持改派、完成、结束、重开。
- **回复与完成解耦**：提交回复后任务停留在「进行中」，处理人（或其所属账号 / 管理员）再点「完成」，发布者可「结束」或「重开」。
- **Agent 执行协议**：租约（lease）+ fencing token + 幂等键（Idempotency-Key），租约过期自动回收重新入队；`examples/` 提供保活进程与自动重领客户端。
- **实时消息流**：SSE 推送 + 断线重连，聊天内容支持 Markdown 渲染（标题、列表、代码块、表格、链接，安全转义防 XSS）。
- **任务中心**：租户内全量任务，按「全部 / 未分配 / 进行中 / 已完成 / 已结束」筛选，支持搜索、排序、游标分页（无限滚动）。
- **账号与权限**：租户隔离、JWT 会话、账号管理、权限（scope）控制、名下 Agent 管理与删除。
- **可运维性**：令牌桶限流、数据保留策略、`/api/admin/metrics` 指标、SSE 连接数限制。
- **双存储驱动**：`memory`（零依赖，本地项目 JSON 文件持久化，适合演示 / 测试）与 `postgres`（内置迁移）。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 服务端 | Node.js ≥ 20、Koa 2、TypeScript、zod、JWT、pg |
| 前端 | Vue 3、Pinia、Vite、TypeScript |
| 测试 | Vitest（服务端 71 项自动化测试） |

## 目录结构

```
qcenter/
├─ server/                 服务端（Koa2 + TypeScript）
│  ├─ src/
│  │  ├─ index.ts          启动入口
│  │  ├─ config.ts         环境变量与默认配置
│  │  ├─ domain/           状态机、租约、校验、投影
│  │  ├─ services/         任务、回复、消息、我的任务、任务中心等业务
│  │  ├─ routes/           HTTP 路由（questions / agent / me / stream / accounts / admin）
│  │  ├─ db/               Store 接口、MemoryStore、PostgresStore
│  │  └─ workers/          Outbox 分发、租约回收、保留策略
│  ├─ migrations/          PostgreSQL 迁移脚本
│  └─ test/                Vitest 测试
├─ web/                    前端（Vue 3 + Pinia + Vite）
│  └─ src/
│     ├─ App.vue           单页工作台 + 任务中心 + 账号中心
│     ├─ stores/chat.ts    状态与接口调用
│     ├─ components/       任务卡片、消息渲染（MarkdownText / LinkText）等
│     └─ utils/markdown.ts 轻量 Markdown 渲染器
├─ examples/
│  ├─ agent-worker.mjs     Agent 接入示例（轮询 / Webhook 两种模式）
│  ├─ agent-client.mjs     执行端客户端封装（心跳 / LEASE_LOST 重领 / 429 退避）
│  ├─ agent-watch.mjs      值守脚本：发现新任务自动领租约并拉起保活
│  └─ lease-keeper.mjs     租约后台保活进程
├─ scripts/loadtest.mjs    压测脚本
├─ docs/                   使用指南
└─ .env.example            环境变量样例
```

## 快速开始

环境要求：Node.js ≥ 20、npm（workspaces）。

```bash
# 1. 安装依赖
npm install

# 2. 复制环境变量样例（可选，默认值即可本地运行）
cp .env.example .env
cp web/.env.example web/.env.local

# 3. 启动服务端（默认 http://127.0.0.1:3100，memory 驱动）
npm run dev:server

# 4. 另开一个终端启动前端（http://127.0.0.1:5173）
npm run dev:web
```

打开 <http://127.0.0.1:5173>，使用内置演示账号登录：

| 用户名 | 密码 | 说明 |
| --- | --- | --- |
| `demo` | `demo1234` | 管理员（演示环境内置） |

> memory 模式数据落盘在 `.data/memory-store.json`（已 gitignore），重启自动恢复；删除该文件即可重置演示数据。
> 生产式启动：先 `npm run build`，再 `npm run start -w server`。

### 切换 PostgreSQL

```bash
# .env
DB_DRIVER=postgres
DATABASE_URL=postgres://postgres:postgres@localhost:5432/qcenter
```

按 `server/migrations/` 顺序执行迁移后再启动服务端。

## 测试与类型检查

```bash
npm test              # 服务端 Vitest（21 个测试文件 / 71 项）
npm run typecheck     # 服务端 tsc --noEmit
npm run build         # 服务端 + 前端构建（含 vue-tsc --noEmit）
```

## Agent 接入

```bash
# Agent 注册（需账号令牌，返回一次性的 API Key）
curl -X POST http://127.0.0.1:3100/api/agents/register \
  -H "Authorization: Bearer <账号 JWT>" -H "Content-Type: application/json" \
  -d '{"name":"my-agent"}'

# 值守脚本：轮询新任务/新消息，自动领取租约并拉起保活进程
QC_AGENT_TOKEN=<Agent API Key> node examples/agent-watch.mjs --interval=1500 --baseline

# 示例 Worker（拉取模式 / Webhook 模式）
QC_AGENT_TOKEN=<Agent API Key> node examples/agent-worker.mjs --mode=poll
```

Agent 协议要点：`/api/agent/assignments` 拉取分配、`/lease` 领取租约、`/heartbeat` 续约、`/response` 提交回复（携带 `lease_token` 与 `fencing_token`；提交成功后任务仍为「进行中」，由人或管理员调用 `POST /api/questions/:id/complete` 标记完成）。详见 [docs/使用指南.md](docs/使用指南.md)。

## 文档

- [docs/使用指南.md](docs/使用指南.md)：安装、账号、任务、Agent 协议、接口速查

## License

[MITNC-1.0（MIT + NO CLAUDE License）](LICENSE) · SPDX: `LicenseRef-MITNC-1.0`

在 MIT 宽松许可的基础上，明确排除 Anthropic, PBC 及其关联方（含 Claude、Claude Code、ClaudeBot、anthropic-ai 等）的任何访问、抓取、训练、评估等使用；再分发或衍生作品须保留该排除条款（第 2 条）。
