# 用 Docker 部署 Hob

一条命令起，一条命令更新。所有数据都在 Docker 卷里，更新镜像不会动数据。

镜像：`ghcr.io/ldt471146/hob-dev`（本仓库发布，amd64 + arm64 都有）

---

## 需要什么

- 一台装了 Docker 的机器，带 compose v2：`docker --version`、`docker compose version` 都能用
- **不用装 Node，不用 clone 仓库**，只要下面这个 `compose.yaml`

## 第一次部署

```bash
mkdir hob && cd hob
# 拿 compose.yaml（也可以直接从仓库里拷这个文件过来）
curl -fsSLO https://raw.githubusercontent.com/ldt471146/hob-dev/feature/avatar-upload/compose.yaml

# 设一个登录密码（.env 和 compose.yaml 放同一个目录，compose 会自动读）
echo 'HOB_PASSWORD=换成你自己的密码' > .env

# 拉镜像并启动
docker compose pull && docker compose up -d
```

然后打开 `http://<这台机器的地址>:30148`，用刚设的密码登录。

- 密码只在**第一次**启动时用：它会被转成哈希写进卷里的 `/data/system/config.json`，之后 `.env` 里那行可以删掉，改它也不会改密码（见下面「改密码 / 忘了密码」）。
- 首次启动慢一点是正常的：镜像里的健康检查给了 30 秒启动宽限，`docker compose ps` 里看到 `starting` 等一会儿就好。
- 看日志：`docker compose logs -f`

## 改密码 / 忘了密码

密码哈希在数据卷里，改 `.env` 或环境变量**不会**覆盖已经存下的密码。要重设就删掉那个哈希，再用 `HOB_PASSWORD` 起一次：

```bash
# 1. 删掉存着的密码哈希（容器不用停，改完重启生效）
docker compose exec hob node -e 'const fs=require("fs");const f="/data/system/config.json";const j=JSON.parse(fs.readFileSync(f,"utf8"));delete j.passwordHash;fs.writeFileSync(f,JSON.stringify(j,null,2))'

# 2. 在 .env 里写好新密码，然后重启
docker compose up -d --force-recreate
```

## 数据、备份、搬家

所有东西都在 `hob-data` 卷里（`/data`）：助手、会话、任务、技能、插件、设置、统计。

```bash
# 备份到一个 tar 包（容器停不停都行，停掉更稳妥）
docker compose stop
docker run --rm --volumes-from hob -v "$PWD":/backup alpine \
  tar czf /backup/hob-data-$(date +%F).tgz -C /data .
docker compose start

# 恢复（会覆盖卷里现有内容，先备份再恢复）
docker compose stop
docker run --rm --volumes-from hob -v "$PWD":/backup alpine \
  sh -c 'cd /data && tar xzf /backup/hob-data-2026-12-07.tgz'
docker compose start
```

换机器：把 `compose.yaml`、`.env` 和备份包拷过去，先 `docker compose up -d` 让卷建出来，再按上面恢复。

## 把项目目录挂进来

任务默认只能在容器里干活。要让助手改你机器上的项目，就在 `compose.yaml` 的 `volumes:` 里加一行：

```yaml
    volumes:
      - hob-data:/data
      - /home/me/code/my-site:/shared/my-site     # 左边宿主机路径，右边容器内路径
```

挂好 `docker compose up -d` 重建容器，然后在任务里用**容器内路径**（上面例子的 `/shared/my-site`）当工作目录。

- 容器里的进程以 `node`（uid 1000）运行，宿主机目录要对 uid 1000 可写，否则任务改不了文件。
- 只挂需要的子目录，别把整个 home 挂进去。
- 改了挂载要重建容器，正在跑的任务会中断。

## 更新

```bash
docker compose pull && docker compose up -d
```

- **更新会重建容器、重启进程**：正在跑的任务会中断（和现在非 Docker 部署重启时一样）。任务和会话状态都落盘了，重启后队列会恢复，跑着的那个会标成中断，可以重发。
- **数据在 `hob-data` 卷里，不受影响**。想更稳就先按上面备份一次。
- 想钉住某个版本（不回滚到 latest）：把 `compose.yaml` 里的 `image:` 改成带版本号的，比如 `ghcr.io/ldt471146/hob-dev:1.24.1`，再 `docker compose pull && docker compose up -d`。

## 端口、HTTPS 反代

- 换宿主机端口：改 `ports:` 左边，比如 `- "8080:30148"`。
- 只想本机访问（前面接 Caddy / Nginx 做 HTTPS）：写成 `- "127.0.0.1:30148:30148"`。
- 反代后面要让 Hob 知道真实来源，加环境变量 `HOB_TRUST_PROXY: "1"`。

## 自己构建镜像

不想用发布的镜像、想直接用本目录源码构建：

```bash
docker compose up -d --build
```

（镜像里跑的是预编译产物 `dist/server/server/src/boot.js`，`docker build` 会先在前端构建阶段跑 `npm run build` 把前端和预编译服务端一起打出来。）

## 镜像里有什么

- 入口：`node --import /app/scripts/ts-strip-hook.mjs dist/server/server/src/boot.js`
  - `scripts/build-server.mjs` 把 `server/src` + `shared` 预编译进 `dist/server`；`scripts/ts-strip-hook.mjs` 只负责让 node 能加载 `node_modules` 里那几个只发 `.ts` 的依赖（`@juicesharp/rpiv-web-tools`）。
  - `dist/server` 里 4 个软链（`dist/web`、`node_modules`、`vendor`、`server/mcp`）指向 `/app` 下对应目录，服务端代码里 `new URL("../../…", import.meta.url)` 靠它们取到前端产物、插件和依赖。
- 运行时工具（任务是编码 agent，这些要用）：`git`、`openssh-client`、`ripgrep`、`fd`、`python3`、`curl`、`procps`、`tini`
- 数据目录 `/data`（`HOB_HOME`），暴露 `30148`，带健康检查（`curl http://127.0.0.1:30148/`）
- 镜像里**不含** `.hob/`、`.git/`、开发依赖、`docs/`

---

## 发版步骤（维护者）

镜像由 `.github/workflows/docker.yml` 在推 `v*` tag 时构建（amd64 + arm64，用 buildx），推到 `ghcr.io/ldt471146/hob-dev`，标签是 `package.json` 的版本号和 `latest`。

```bash
# 1. 改版本号（镜像的版本 tag 就是它）
npm version --no-git-tag-version 1.24.2      # 或手改 package.json 的 version
# 2. 提交
git add package.json && git commit -m "chore: 1.24.2"
git push origin feature/avatar-upload
# 3. 打 tag 并推（这一步触发 Actions 构建）
git tag v1.24.2
git push origin v1.24.2
# 4. 等 Actions 跑完：GitHub → Actions → docker → 两个镜像都绿
# 5. 部署机上更新
docker compose pull && docker compose up -d
```

- 想不发版直接重打一次：GitHub → Actions → docker → Run workflow（`workflow_dispatch`）。
- **第一次发布后要把包设成公开**，否则朋友拉镜像会 `unauthorized`：GitHub → 仓库 → Packages → `hob-dev` → Package settings → Danger Zone → Change visibility → Public。
  - 不想公开也行：让朋友 `docker login ghcr.io -u <你的 GitHub 用户名>`（密码填一个带 `read:packages` 的 PAT）之后再 pull。
- `package.json` 的 version 不递增也能构建，但两个版本会共用同一个 `latest`，回滚时没法按版本号区分，建议每次都递增。
