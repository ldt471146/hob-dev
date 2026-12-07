# Hob 镜像：数据在 /data（HOB_HOME），任务的项目目录按需挂进来。
#
# 运行时跑的是预编译产物（scripts/build-server.mjs → dist/server/server/src/boot.js），
# 不用 tsx 直译 TypeScript。唯一还要让 node 现擦类型的地方是 node_modules 里的
# @juicesharp/rpiv-web-tools（只发 .ts），由 scripts/ts-strip-hook.mjs 在启动时挂上。
#
# 前端产物和架构无关，在构建机原生平台上打一次；生产依赖里有按平台分发的原生包
# （sharp 等），所以 node_modules 按目标架构在 deps 阶段单独装。

# ---------- 构建：dist/web（前端）+ dist/server（服务端预编译） ----------
# BUILDPLATFORM 由 buildx 自动提供（amd64+arm64 一起构建时前端只打一次）；
# 用老的 docker build（没有 buildx）时它为空，会报 "failed to parse platform"，所以给个默认值。
ARG BUILDPLATFORM=linux/amd64
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# npm run build = vite build + tsc --noEmit + node scripts/build-server.mjs
# build-server 会顺带校验 dist/server 里的运行时资源（.mjs 脚本、.md 提示词）齐不齐，缺了直接失败
RUN npm run build

# ---------- 生产依赖：只装 dependencies，按目标架构 ----------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---------- 运行时 ----------
FROM node:22-bookworm-slim
# 任务是带 bash 的编码 agent：给它常用命令行工具；rg/fd 预装，引擎就不用联网下载
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client python3 ripgrep fd-find procps tini \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir /data /shared && chown node:node /data /shared
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
# dist 里带 dist/server 的 4 个相对软链（见下面的核对说明），COPY 按原样保留软链
COPY --from=build /app/dist ./dist
COPY --from=build /app/scripts ./scripts
COPY --from=build /app/vendor ./vendor
COPY --from=build /app/server/mcp ./server/mcp
# 软链在镜像里要这样指（都是相对路径，跟着 /app 走）：
#   dist/server/dist/web        -> ../../web        = /app/dist/web        （前端产物）
#   dist/server/node_modules    -> ../../node_modules = /app/node_modules  （生产依赖）
#   dist/server/vendor          -> ../../vendor     = /app/vendor          （lore 扩展、默认插件）
#   dist/server/server/mcp      -> ../../../server/mcp = /app/server/mcp   （内置 MCP 插件）
# 服务端源码里十几处 `new URL("../../…", import.meta.url)` 是按「仓库根」取路径的，
# boot.js 落在 dist/server/server/src/ 与源码同深度，所以上面 4 个目标目录必须都在 /app 下。
ENV NODE_ENV=production HOB_HOME=/data HOB_HOST=0.0.0.0 HOB_PORT=30148
USER node
VOLUME /data
EXPOSE 30148
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD curl -fsS -o /dev/null http://127.0.0.1:30148/ || exit 1
ENTRYPOINT ["tini", "--"]
CMD ["node", "--import", "/app/scripts/ts-strip-hook.mjs", "dist/server/server/src/boot.js"]
