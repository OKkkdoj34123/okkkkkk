# XYZW Web Helper

Vue 3 游戏 Token 管理与批量任务工具。项目同时包含 Cloudflare Pages Worker、Edge Functions、Docker Nginx 和可选的 Render/Supabase 后端。

## 环境

- Node.js 22（见 `.nvmrc`）
- pnpm 10.19.0

```bash
pnpm install --frozen-lockfile
pnpm dev
pnpm build
```

## 质量门禁

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
```

GitHub Pages 工作流会依次执行以上检查。TypeScript 检查覆盖 `src/**/*.ts`；Vue 单文件组件由 ESLint 和 Vite 构建校验。

## 路由与认证

- 账户登录、注册和旧游戏角色页面已停用，兼容路径会跳转到 `/tokens`。
- 业务页面统一由 `src/router/index.js` 显式注册；`requiresToken` 页面必须已有游戏 Token。
- `/admin/daily-tasks` 的模拟任务页已下线，批量任务使用 `/admin/batch-daily-tasks`。

## 代理

前端使用以下同源路径：

| 路径 | 上游 |
| --- | --- |
| `/api/res/*` | `xxz-xyzw-res.hortorgames.com` |
| `/api/hortor-ucenter/*` | `ucenter-app-server.hortorgames.com` |
| `/api/weixin/*` | `open.weixin.qq.com` |
| `/api/weixin-long/*` | `long.open.weixin.qq.com` |
| `/api/hortor/*` | `comb-platform.hortorgames.com` |

Vite、Cloudflare Worker、Edge Functions 与 `docker/nginx.conf` 应保持相同路径和上游。`ucenter` 直接访问真实主机名，不依赖 Host 头改写。

## Docker

先在仓库根目录构建前端，再构建镜像：

```bash
pnpm build
docker build -f docker/dockerfile .
```

`docker/install.sh` 和 `docker/install.cmd` 用于导入已打包的镜像，同时兼容历史文件名 `xzyw_web_helper.docker`。

## Render 后端

`render-backend/server.js` 需要：

- `SUPABASE_URL`
- `SUPABASE_KEY`
- `API_KEY`
- `PORT`（可选，默认 3000）

除 `/health` 外，所有 `/api/*` 请求都必须携带 `x-api-key` 或 Bearer `API_KEY`。同一任务 ID 在 Cron 与手动触发之间不会重叠执行。

## 备份

全量备份只包含本项目管理的业务配置和 IndexedDB 凭据，不会导出或覆盖其他同源应用的 localStorage。跨标签页握手、任务执行去重、多开临时作用域和旧认证数据不会进入备份。

备份文件含游戏登录凭据，应按敏感文件保存，不要上传到公共仓库或聊天群。
