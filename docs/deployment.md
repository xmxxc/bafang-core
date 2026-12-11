# 生产部署

core 在国内 VPS 上用 Docker Compose 运行。基础服务在 `compose.prod.yaml`，首页行情的 Redis 在 `compose.prod.market.yaml`。

| 服务       | 镜像                             | 说明                                                                                                                                          |
| ---------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres` | `postgres:16-alpine`             | 数据卷 `pgdata`；只在 Compose 内部网络可达，不映射端口；首次初始化建出迁移角色与运行角色                                                      |
| `migrate`  | `bafang-core:${BAFANG_CORE_TAG}` | 一次性任务：与 core 同一镜像，用迁移角色执行迁移后退出；业务服务中只有它拿迁移凭据                                                            |
| `core`     | `bafang-core:${BAFANG_CORE_TAG}` | 本仓库 `Dockerfile` 构建；`migrate` 成功退出后才启动，用运行角色监听 3000；默认不映射端口，部署在已有反代之后时用 `CORE_HOST_BIND` 映射到宿主 |
| `caddy`    | `caddy:2-alpine`                 | 默认形态唯一对外的服务（80/443），为 `CORE_DOMAIN` 自动签发、续期证书并反代到 `core:3000`；部署在已有反代之后时由覆盖文件关掉                 |
| `redis`    | `bafang-market-redis:8.4.10`     | 首页行情共用快照，经独立内部网络供 core 访问。AOF 日志保存在 `market_redis_data` 命名卷。                                                     |

两种入口形态：

- **默认（Caddy 终止 TLS）**：使用基础文件及行情覆盖文件。只有 Caddy 发布 80/443。
- **由已有反向代理终止 TLS**：宿主上已有 nginx/宝塔占用 80/443 时，设置 `CORE_HOST_BIND` 并叠加 `compose.prod.reverse-proxy.yaml`（这会关掉 Caddy），用 `CORE_HOST_BIND` 把 core 端口只绑到 `127.0.0.1`，由反代转给它。详见"由已有 nginx/宝塔 终止 TLS"。

## 数据库角色

core 不使用 PostgreSQL 超级用户。postgres 首次初始化（空数据卷）时由 `docker/postgres/initdb/10-bafang-roles.sh` 建出：

| 角色                                       | 属性                                              | 用途                                                                                                    |
| ------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `postgres`                                 | 超级用户                                          | 只用于初始化与运维（备份、恢复、改密码）；密码 `POSTGRES_PASSWORD` 只交给 postgres 服务，不交给 core    |
| `PG_MIGRATION_USER`（默认 `bafang_owner`） | NOSUPERUSER NOCREATEDB NOCREATEROLE，业务库 owner | 一次性 `migrate` 服务执行迁移，拥有全部表                                                               |
| `PGUSER`（默认 `bafang_app`）              | NOSUPERUSER NOCREATEDB NOCREATEROLE               | core 长期运行、日历导入、手动交易确认；只有 `public` 下表的增删改查与序列使用权限，不能建表、改表、删表 |

迁移角色新建的表通过默认权限（`ALTER DEFAULT PRIVILEGES`）自动授予运行角色，升级新增的表无需手工授权。业务服务中，迁移凭据只出现在一次性 `migrate` 服务的配置里（postgres 服务也拿到这组值，只用于首次初始化时建角色）；长期运行的 `core` 容器配置（含 Docker 健康检查拉起的进程）中没有迁移凭据，只有运行角色。`core` 依赖 `migrate` 成功退出（`service_completed_successfully`），所以 `dc up -d core` 每次都会先跑迁移，迁移失败时 core 不启动。CD 部署时还会在切换前用新镜像单独跑一次 `migrate`，迁移失败就不动旧 core（见"持续部署"）。

取舍：分成两个角色后，即使 core 失陷，也只能读写业务数据，不能改表结构或触及集群其他库；代价是多一组密码、多一个一次性服务，且 `PGSCHEMA` 改为非 `public` 时需要自行给运行角色授权。

镜像在构建阶段装好全部运行依赖，运行时不访问 npm、GitHub 或境外仓库。行情上游、Resend、微信、GitHub OAuth 是 core 的业务出站请求；Caddy 签发证书时需要访问 ACME 服务（默认 Let's Encrypt）。

## 配置

全部配置来自环境变量。把 `.env.production.example` 复制为 `.env.production`，填入真实值（该文件已被 gitignore，不要提交，也不要放进镜像），每次执行 Compose 时用 `--env-file .env.production` 传入。Compose 按基础文件和行情覆盖文件的 `core.environment` 给 core 注入变量。

| 变量                                                                                              | 必填         | 说明                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CORE_HOST_BIND`                                                                                  | 反代形态必填 | 部署在已有反代之后时，core 端口绑定的宿主地址，例如 `127.0.0.1:3100`。务必只绑 `127.0.0.1`，不对公网暴露；只在叠加 `compose.prod.reverse-proxy.yaml` 时生效。留空即不映射（默认形态），叠加了覆盖文件却没设它时 `dc config` 报错 |
| `CORE_DOMAIN`                                                                                     | 默认形态必填 | core 对外域名，例如 `core.example.com`。DNS 指向本机，80/443 对公网开放，国内 VPS 需完成备案；已有反代形态可留空                                                                                                                 |
| `ACME_EMAIL`                                                                                      | 默认形态必填 | 证书账号邮箱，用于到期提醒；已有反代形态可留空                                                                                                                                                                                   |
| `HTTP_PORT` / `HTTPS_PORT`                                                                        | 否           | 对外端口，默认 80 / 443。自动签发证书要求外部能从 80/443 访问到 Caddy                                                                                                                                                            |
| `BAFANG_CORE_IMAGE` / `BAFANG_CORE_TAG`                                                           | 否           | core 镜像名与标签，默认 `bafang-core:latest`                                                                                                                                                                                     |
| `POSTGRES_PASSWORD`                                                                               | 是           | 超级用户 `postgres` 的密码，只用于初始化与运维                                                                                                                                                                                   |
| `PGDATABASE`                                                                                      | 否           | 业务库名，默认 `bafang`                                                                                                                                                                                                          |
| `PG_MIGRATION_USER` / `PG_MIGRATION_PASSWORD`                                                     | 密码必填     | 迁移角色（库 owner），默认 `bafang_owner`                                                                                                                                                                                        |
| `PGUSER` / `PGPASSWORD`                                                                           | 密码必填     | 运行角色，默认 `bafang_app`                                                                                                                                                                                                      |
| `PGSCHEMA`                                                                                        | 否           | 默认 `public`；初始化脚本只为 `public` 设置运行角色权限                                                                                                                                                                          |
| `SETTLEMENT_ROUNDS`                                                                               | 否           | 交易确认任务的上海时间轮次，默认 `21:30,22:30,23:30`                                                                                                                                                                             |
| `RESEND_API_KEY` / `RESEND_FROM`                                                                  | 是           | 邮箱验证码发信。两项缺一，core 启动即报错退出；`MAIL_TRANSPORT=dev-log` 只把验证码打到日志，生产不要用                                                                                                                           |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` / `GITHUB_CALLBACK_URL` / `GITHUB_LOGIN_REDIRECT_URL` | 否           | GitHub 网页登录，四项都非空才启用；回调地址用 `https://<CORE_DOMAIN>/v1/auth/github/callback`，并在 GitHub OAuth App 登记同一地址                                                                                                |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET`                                                             | 否           | 微信小程序登录与扫码登录，两项都非空才启用                                                                                                                                                                                       |
| `WECHAT_QR_TTL_SECONDS`                                                                           | 否           | 扫码登录票据有效秒数（60–600），默认 300                                                                                                                                                                                         |
| `BIND_CODE_SECRET`                                                                                | 生产必填     | 绑定码 HMAC 密钥，用 `openssl rand -base64 48` 生成。留空时绑定码能力禁用                                                                                                                                                        |

数据库相关的值只在 postgres **首次初始化**时生效；之后修改 `.env.production` 不会改动库里已有的角色和密码，改密码按下文"数据库密码轮换"操作。值里含 `$` 时用单引号包起来（`PGPASSWORD='a$b'`），否则会被 Compose 当作变量展开。各登录方式的行为见 README。

### 访问令牌加密密钥

启用令牌创建和明文查看前，由服务管理员用 `openssl rand -hex 32` 生成独立的 32 字节随机密钥，将输出的 64 个十六进制字符设为 `ACCESS_TOKEN_ENCRYPTION_KEY`。Docker Compose 部署将该值放在 VPS 的 `.env.production` 中，并限制文件的读取权限（例如 `chmod 600 .env.production`）。其他部署方式可由服务端密钥管理器注入同名环境变量。现有生产部署应在升级前同步 VPS 上 `compose.prod.yaml` 的 `core.environment` 密钥配置；自动发布使用 VPS 上的 Compose 文件。

同一部署的所有 Core 实例必须使用同一个值。密钥需跨重启、发布和恢复持久保留，备份时与数据库分开存放。丢失或更换密钥后，旧加密副本只有用原密钥才能解密。若无法恢复原密钥，请撤销受影响的令牌并重新签发。缺失或格式错误时，创建和查看有加密副本的令牌返回 `503 access_token_encryption_not_configured`，已签发令牌仍可通过摘要鉴权。用户在任何已登录的网页会话中查看自己的令牌，无需在个人设备上设置环境变量。

部署时应让反向代理和请求日志跳过令牌签发与查看的响应正文，并在 PostgreSQL 日志中保持关闭 SQL 参数值记录，避免把加密副本写入日志。

## 首次部署

下文命令都在 VPS 的部署目录里执行，`dc` 代表：

```bash
alias dc='docker compose -f compose.prod.yaml -f compose.prod.market.yaml --env-file .env.production'
```

部署在已有反向代理之后时，把 `-f compose.prod.reverse-proxy.yaml` 加进去（见"由已有 nginx/宝塔 终止 TLS"）：

```bash
alias dc='docker compose -f compose.prod.yaml -f compose.prod.reverse-proxy.yaml -f compose.prod.market.yaml --env-file .env.production'
```

1. **准备主机。** 安装 Docker Engine 与 Compose 插件；域名解析到本机；防火墙放行 80/tcp、443/tcp、443/udp。

2. **放置部署文件。** 部署目录需要 `compose.prod.yaml`、`compose.prod.market.yaml`、`docker/caddy/Caddyfile`、`docker/postgres/initdb/`、`.env.production.example` 以及（部署在已有反代之后时）`compose.prod.reverse-proxy.yaml`，保持相对路径。从构建机用 `scp` / `rsync` 复制即可，VPS 不需要访问 GitHub：

   ```bash
   rsync -R compose.prod.yaml compose.prod.reverse-proxy.yaml compose.prod.market.yaml docker/caddy/Caddyfile \
     docker/postgres/initdb/10-bafang-roles.sh .env.production.example vps:/srv/bafang-core/
   ```

3. **准备镜像。** 在构建机构建 core 镜像，经 SSH 导入 VPS（构建机访问 npm 慢时加 `--build-arg NPM_REGISTRY=https://registry.npmmirror.com`）：

   ```bash
   TAG=$(git rev-parse --short HEAD)
   docker build -t bafang-core:$TAG .
   docker pull redis:8.4.10-alpine
   docker tag redis:8.4.10-alpine bafang-market-redis:8.4.10
   docker save bafang-core:$TAG bafang-market-redis:8.4.10 | gzip | ssh vps docker load
   ```

   `postgres:16-alpine`、`caddy:2-alpine` 在 VPS 上经已配置的镜像加速拉取；拉不到时同样用 `docker save | ssh vps docker load` 导入。

4. **填写配置。**

   ```bash
   cp .env.production.example .env.production
   chmod 600 .env.production
   # 编辑 .env.production：CORE_DOMAIN、ACME_EMAIL、POSTGRES_PASSWORD、PG_MIGRATION_PASSWORD、
   # PGPASSWORD（三个数据库密码各不相同，例如 openssl rand -hex 24）、RESEND_*、BIND_CODE_SECRET，
   # 以及要启用的登录方式；BAFANG_CORE_TAG 设为上一步导入的标签
   dc config --quiet   # 检查配置能否展开，数据库密码等必填项缺失会在这里报错；
                        # CORE_DOMAIN/ACME_EMAIL 不在 config 阶段强制，默认形态务必确认已填好（否则 Caddy 起不来）
   ```

5. **启动。** 用 `--no-build`，标签不存在时直接报错，而不是在 VPS 上构建：

   ```bash
   dc up -d --no-build
   dc logs core
   ```

   Compose 等待 postgres 和 Redis 健康。postgres 健康后运行 `migrate`（`dc logs migrate` 依次出现 `running database migrations`、`migrations applied`，随后以 0 退出），最后启动 core 与 caddy（`dc logs core` 出现 `bafang-core listening on …`）。`dc ps -a` 中 `migrate` 显示 `Exited (0)` 属正常。

6. **导入交易日历**（新库是空的，估值与今日收益依赖年度日历覆盖，详见 `docs/deployment-calendar-coverage.md`）。镜像里带有仓库 `data/holidays/` 下的年度文件：

   ```bash
   dc run --rm core trading-calendar:import 2026
   dc run --rm core trading-calendar:import 2026 --market hk
   dc restart core   # 启动时才加载日历快照
   ```

   导入镜像之外的文件时，把文件挂进容器：`dc run --rm -v /path/cn-2027.json:/tmp/cn-2027.json:ro core trading-calendar:import 2027 --file /tmp/cn-2027.json`。

7. **验证。**

   ```bash
   dc ps                                       # core、postgres 为 healthy
   curl -fsS https://<CORE_DOMAIN>/v1/health
   ```

   Caddy 首次签发证书需要几十秒；失败原因看 `dc logs caddy`（常见是 DNS 未生效、80/443 不可达、域名未备案被拦截）。

## 由已有 nginx/宝塔 终止 TLS

宿主上已有 nginx（或宝塔面板）占用 80/443、托管其他站点时，用它终止 TLS 并反代到 core，Caddy 不启动。core 的端口**只绑 `127.0.0.1`**，不对公网暴露；反代也只允许本机回环连它。

1. **配置。** `.env.production` 里设置 `CORE_HOST_BIND`（core 端口只绑到这个地址，务必用 `127.0.0.1`）：

   ```bash
   CORE_HOST_BIND=127.0.0.1:3100
   ```

   不叠加 `compose.prod.reverse-proxy.yaml` 时这个变量不生效、core 不映射端口；叠加了却没设它，`dc config` 会报错。

2. **启动。** 用叠加了覆盖文件的 `dc` 别名（见"首次部署"），其余步骤与默认形态相同：

   ```bash
   dc config --quiet
   dc up -d --no-build
   curl -fsS http://127.0.0.1:3100/v1/health   # core 只在回环可达
   ```

3. **反代配置。** nginx 站点（或宝塔"反向代理"）把 `core.example.com` 转给 `http://127.0.0.1:3100`：

   ```nginx
   server {
       listen 443 ssl;
       server_name core.example.com;
       ssl_certificate     /path/to/fullchain.pem;
       ssl_certificate_key /path/to/privkey.pem;

       location / {
           proxy_pass http://127.0.0.1:3100;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           # 关键：追加真实客户端 IP 到 X-Forwarded-For 末尾，不要透传客户端自己填的 X-Forwarded-For。
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       }
   }
   ```

   `$proxy_add_x_forwarded_for` 展开成 `$http_x_forwarded_for, $remote_addr`：它把客户端送来的原值保留在左侧，把真实客户端地址 `$remote_addr` 追加到**最右**。core 的限流取 `X-Forwarded-For` **最右一项**当客户端地址（`src/rate-limit.ts`），因此客户端伪造的左侧各项不生效，限流按真实 IP 计。要更简单可以直接 `proxy_set_header X-Forwarded-For $remote_addr;`（整段覆盖，同样安全）。**不要**写 `proxy_set_header X-Forwarded-For $http_x_forwarded_for;`：那等于原样透传客户端的值，攻击者每次换一个最右值就能绕开限流。

4. **验证限流确实生效（本机普通请求，经回环代理，不伪造任何头）。** 行情匿名接口（`/v1/funds/*`、`/v1/market/*`）按客户端 IP 每分钟限流 60 次，响应头带 `RateLimit-Remaining`。用一个只绑回环的临时 nginx 代理转发到 core（不是直连 core），路径取格式无效的基金代码 `/v1/funds/invalid`：它在访问行情上游之前就返回 `400` 校验错误，不产生上游流量，但仍经过限流中间件：

   ```bash
   cat > /tmp/bf80-rate-proxy.conf <<'EOF'
   events {}
   http {
       server {
           listen 127.0.0.1:3281;
           location / {
               proxy_pass http://127.0.0.1:3100;
               proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           }
       }
   }
   EOF
   docker run -d --rm --name bf80-rate-proxy --network host \
     -v /tmp/bf80-rate-proxy.conf:/etc/nginx/nginx.conf:ro nginx:alpine
   ```

   先在**同一个** 60 秒窗口内看剩余额度递减（第一次是 `59`，接着 `58`、`57`…），再连续发满 61 次看阈值：

   ```bash
   for i in 1 2 3; do
     curl -s -D - -o /dev/null 'http://127.0.0.1:3281/v1/funds/invalid' | grep -i '^ratelimit-remaining'
   done
   for i in $(seq 1 61); do
     curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3281/v1/funds/invalid'
   done | sort | uniq -c
   ```

   预期：前 60 次为 `400`（含上面观察额度的几次），随后为 `429`（错误体 `rate_limited`）。窗口是固定的 60 秒：测完等一分钟过去（或换一个客户端地址）再测正常请求，否则会一直撞到限流。这只验证限流中间件按 IP 计数；反代是否正确追加真实客户端 IP，按上一段「追加真实客户端 IP」的配置要求核对，不向公网发请求、不伪造请求头。用完清理临时代理与配置：

   ```bash
   docker rm -f bf80-rate-proxy
   rm -f /tmp/bf80-rate-proxy.conf
   ```

   已有 nginx/宝塔 时也可以直接在它的站点里加一个只绑 `127.0.0.1` 的临时 server（`listen 127.0.0.1:3281`），把上面的 `proxy_pass`、`proxy_set_header` 加进去即可，无需另起容器。

## 健康检查

`GET /v1/health`：

- 数据库可达时返回 200，`database.connected: true`；数据库不可达时返回 503 `database_unavailable`。core 进程在数据库重启、断连期间保持运行，数据库恢复后自动重连。
- 数据库停止或无响应时，健康检查约 2 秒内返回 503，最长约 4 秒：连接池建立连接的期限为 2 秒（`DB_CONNECT_TIMEOUT_MS`），探针 `SELECT 1` 的期限为 2 秒（`HEALTH_PROBE_TIMEOUT_MS`）。core 与 PostgreSQL 同在 Compose 内网，正常连接与探针都在毫秒级，2 秒足够区分故障；两者之和低于镜像 `HEALTHCHECK` 的 5 秒期限，也让外部轮询（例如 CD 的部署后检查）每次请求设 5 秒超时即可得到明确的 503，而不是超时。
- `upstreams` 列出各行情上游最近一次成功的时间：`eastmoney`（东方财富：基金搜索、基础信息、净值、重仓股名单、联接基金的相关 ETF）、`tiantian`（天天基金估值）、`sina`（新浪：估值、备用重仓股名单）、`tencent`（腾讯行情：指数、重仓股、母 ETF）、`ths`（同花顺行情：备用报价、分时）。自算估值核对母 ETF 身份用的上交所、深交所基金名录不在此列。"成功"指该上游这次给出的数据通过了全部校验并被实际采用：指数报价须通过字段解析、两份数据交叉校验与交易日核对；估值须通过行格式、数值、当日与基准核对；东方财富须返回格式正确的基金或净值行；重仓股名单须解析出完整的季报表；重仓股报价须解析通过、在取回时刻新鲜，并且所有股票处理完后的复核仍保留；母 ETF 报价要等自算估值通过全部核对、被实际返回才算；相关 ETF 须经交易所名录确认；分时须实际返回至少一个估值点。坏数据（字段不可解析、自相矛盾、日期对不上）不算成功；合法空结果（搜索无匹配、基金不存在、来源对某只基金没有估值、空季报、开盘前的空分时）不算失败，但也不刷新时间；由缓存回答的请求不访问上游，同样不刷新。启动以来没成功过为 `null`。时间记在进程内，重启后清空：新浪、同花顺是备用来源，主来源正常时一直为 `null` 属于正常。某个上游长期停在旧时间而同类请求仍在发生，说明上游接口可能失效或持续返回坏数据。

镜像内置 Docker `HEALTHCHECK`，每 30 秒请求一次 `/v1/health`，非 200 记为失败，连续 3 次后容器标为 `unhealthy`（`dc ps` 可见）。

## 停止与排空

core 收到 SIGTERM 后立即停止接收新连接，等在途请求和定时任务结束、关闭数据库连接池，日志最后一行是 `shutdown complete`，以 0 退出；排空期限是 30 秒（`src/shutdown.ts`），到期仍未结束则记 `shutdown timed out after 30000ms` 并以 1 退出。冷缓存的行情请求要逐个访问上游，常常超过 10 秒。

Docker 在停止宽限到期后发 SIGKILL，默认只有 10 秒，会在排空中途杀掉 core（退出码 137），在途请求的客户端收到 502。所以 `compose.prod.yaml` 给 core 设了 `stop_grace_period: 40s`：比排空期限多 10 秒，正常排空总能先结束，Docker 的 SIGKILL 只兜底卡死的进程。`dc stop core`、`dc restart core`、`dc down` 和换镜像时的 `dc up -d core` 都按这个宽限；空闲时停止不受影响，不到 1 秒。CD 的 `remote-update.sh` 停止或替换 core 时显式带 `-t 40`，不依赖 VPS 上的 compose 文件。

调整排空期限时，同时调整 `stop_grace_period` 和 `remote-update.sh` 的 `CORE_STOP_TIMEOUT`，保持宽限大于排空期限。

## 升级

1. 按"首次部署"第 3 步构建并导入新标签的镜像。
2. 先备份数据库（见下节）。
3. 把 `.env.production` 里的 `BAFANG_CORE_TAG` 改为新标签，然后：

   ```bash
   dc up -d --no-build core
   dc logs migrate
   dc logs -f core
   ```

   `up core` 会先用新镜像重新运行 `migrate`：迁移幂等，已执行过的不会重跑。**迁移失败时 `migrate` 以非零状态退出，`up` 报 `service "migrate" didn't complete successfully` 并返回非零，core 不会被启动**（新 core 容器停在 Created）；看 `dc logs migrate` 排查，修复后再次 `dc up -d --no-build core`。

4. 验证 `/v1/health`；版本说明里要求重新导入日历等额外步骤时照做（例如 `docs/deployment-calendar-coverage.md`）。

替换 core 时旧容器按 40 秒宽限排空在途请求（见"停止与排空"），慢请求在途时 `up` 会多等一会儿，属正常。

**手工升级同时同步 Compose 文件。** 自动 CD 分发初次接入和后续版本的 `compose.prod.market.yaml`。`compose.prod.yaml`、`compose.prod.reverse-proxy.yaml`、`docker/caddy/Caddyfile`、`docker/postgres/initdb/` 和 `.env.production.example` 不会自动更新：仓库改了这些文件，要在升级前人工同步到 VPS。VPS 上的副本有本地改动时不要整份覆盖：先 `diff` 仓库版本与 VPS 副本，把仓库的改动合进去，保留本地改动，再 `dc config --quiet` 检查。做法与 CD 的要求见"持续部署"。

本票引入"由已有 nginx/宝塔 终止 TLS"后，早先为接到已有反代而在 VPS 上手工给 core 加的 `ports: 127.0.0.1:3100:3000` 本地改动可以去掉：把仓库版 `compose.prod.yaml` 同步过去（不再带本地端口行），在 `.env.production` 里设 `CORE_HOST_BIND=127.0.0.1:3100`，并叠加 `compose.prod.reverse-proxy.yaml` 启动即可。

**回滚：** 新版本没有带迁移（`dc logs migrate` 与 `__drizzle_migrations` 条数可确认）时，把 `BAFANG_CORE_TAG` 改回旧标签再 `dc up -d --no-build core` 即可。新版本执行过迁移时，迁移只向前、旧版本不会撤销它们，必须按下节"恢复"流程把升级前的备份恢复到新库再切换，期间 core 保持停止，最后用旧标签创建容器。

只想单独执行迁移时用 `dc up --no-build migrate`（或 `dc run --rm migrate`）。不要用 `dc run --rm core migrate`：core 的配置里没有迁移凭据。

## 数据库备份与恢复

以下命令以超级用户 `postgres` 在 postgres 容器内执行（容器内本地连接免密码）。

**备份**（自定义格式，可选择性恢复，体积小）：

```bash
mkdir -p backups
dc exec -T postgres pg_dump -U postgres -d bafang -Fc > backups/bafang-$(date +%F-%H%M).dump
```

备份包含表的属主、授权与默认权限，恢复后运行角色的权限保持不变。可用 cron 每天执行，并把 `backups/` 同步到另一台机器；备份含用户数据，注意权限。例：

```cron
30 3 * * * cd /srv/bafang-core && docker compose -f compose.prod.yaml --env-file .env.production exec -T postgres pg_dump -U postgres -d bafang -Fc > backups/bafang-$(date +\%F).dump
```

**恢复**（数据损坏，或回滚执行过迁移的升级）。不在原库上就地覆盖：`pg_restore --clean` 只清理备份里有的对象，升级新增、引用旧表的对象（例如带外键的新表）会让清理失败。做法是恢复到新的空库，核验后改名切换：

```bash
# 1. 停止 core，整个恢复期间保持停止。不要用 dc start core：它会直接启动现有的（新版本）容器，
#    绕过 migrate 的依赖顺序；也不要运行 migrate（会对恢复库重跑新版本迁移）
dc stop core

# 2. 建空库（属主为迁移角色），把备份恢复进去；任何错误都中止且不留半成品
dc exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -c 'create database bafang_restore owner bafang_owner'
dc exec -T postgres pg_restore -U postgres -d bafang_restore --exit-on-error --single-transaction \
  < backups/<文件>.dump

# 3. 核验：迁移条数应等于备份时的版本，业务数据计数合理，运行角色可读
for db in bafang bafang_restore; do
  dc exec -T postgres psql -U postgres -d "$db" -Atc \
    "select '$db', (select count(*) from __drizzle_migrations), (select count(*) from users), (select count(*) from trades)"
done
dc exec -T postgres psql -U bafang_app -d bafang_restore -Atc 'select count(*) from users'

# 4. 切换：现库改名留存，恢复库改为正式库名
dc exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres \
  -c 'alter database bafang rename to bafang_before_restore' \
  -c 'alter database bafang_restore rename to bafang'

# 5. 回滚时把 .env.production 的 BAFANG_CORE_TAG 改回备份对应的旧标签；
#    用 up 重新创建容器（标签变化时会替换 migrate 与 core），旧版本的 migrate 不会有新迁移
dc up -d --no-build core
dc ps -a migrate core            # 两者镜像均为旧标签；migrate Exited (0)，core healthy
curl -fsS https://<CORE_DOMAIN>/v1/health

# 6. 确认无误后删除留存库
dc exec -T postgres psql -U postgres -c 'drop database bafang_before_restore'
```

**恢复演练**：定期执行第 2、3 步（库名换成 `bafang_restore_check`），核对后 `drop database bafang_restore_check`，不影响线上库。

库名、角色名按 `.env.production` 调整。备份恢复之后才有的数据会丢失；回滚前先确认可以接受。

## 数据库密码轮换

`POSTGRES_PASSWORD`、`PG_MIGRATION_USER` / `PG_MIGRATION_PASSWORD`、`PGUSER` / `PGPASSWORD`、`PGDATABASE` 除了交给业务服务，也是 postgres 服务的初始化配置。改了其中任何一个，下一次 `dc up` 都会让 Compose **重建 postgres 容器**：

- 数据卷 `pgdata` 保留，数据不丢；卷不是空的，初始化脚本不会重跑，所以库里的密码不会跟着 `.env.production` 变，必须先用 `ALTER ROLE` 改；
- 重建期间数据库不可用，`/v1/health` 短暂返回 503，请求失败，要安排维护窗口；
- 先改 `.env.production`、后改库会让新配置连不上：`migrate` 认证失败，core 不启动（改的是运行角色密码时，新 core 连库失败）。

步骤（以迁移角色为例，其他角色同理，把角色名换掉）：

```bash
# 0. 维护窗口内进行；先备份（见"数据库备份与恢复"）。CD 已开通时，期间不要合并到 main，
#    或暂时把仓库变量 CD_ENABLED 设为 false

# 1. 先改库里的密码。\password 交互输入，新密码不进命令行历史和进程列表
dc exec postgres psql -U postgres -c '\password bafang_owner'

# 2. 再把同一个新密码写进 .env.production（PG_MIGRATION_PASSWORD）

# 3. 应用配置：postgres 被重建并等到健康，然后用新密码跑 migrate（迁移门禁），通过后 core 才启动
dc up -d --no-build core

# 4. 验证
dc ps -a                            # postgres、core 为 healthy；migrate 为 Exited (0)
dc logs --tail 20 migrate
curl -fsS https://<CORE_DOMAIN>/v1/health
```

改的是 `POSTGRES_PASSWORD` 时第 1 步用 `\password postgres`；容器内本地连接不用这个密码，它只在初始化和以密码方式连接超级用户时用到。第 3 步失败时，`dc logs migrate` 里出现 `password authentication failed` 说明库里的密码和配置不一致，回到第 1 步核对。

## 本机验证

没有真实域名和公网时，用 `compose.local.yaml` 覆盖：Caddy 改用自带内部 CA（`tls internal`，不访问 ACME），端口只绑定 `127.0.0.1:3165`（HTTP）/ `127.0.0.1:3166`（HTTPS）。配置文件放在工作树之外，并用独立的项目名，避免和开发库 `compose.yaml` 冲突：

```bash
cat > /tmp/bafang-local.env <<'EOF'
CORE_DOMAIN=localhost
ACME_EMAIL=ops@example.invalid
BAFANG_CORE_TAG=local
POSTGRES_PASSWORD=local-only-superuser
PG_MIGRATION_PASSWORD=local-only-owner
PGPASSWORD=local-only-app
MAIL_TRANSPORT=dev-log
BIND_CODE_SECRET=local-only-secret
EOF
L='docker compose -p bafang-core-local -f compose.prod.yaml -f compose.local.yaml -f compose.prod.market.yaml --env-file /tmp/bafang-local.env'
docker pull redis:8.4.10-alpine
docker tag redis:8.4.10-alpine bafang-market-redis:8.4.10
$L build core
$L up -d --no-build
curl -k https://localhost:3166/v1/health
$L down -v   # 用完删除容器和数据卷
```

本机验证证明镜像、自动迁移、反代与健康检查可用；公网证书签发只能在真实域名上验证。要本机验证"由已有反代终止 TLS"形态，在 `-f` 列表里加上 `-f compose.prod.reverse-proxy.yaml`、在 env 里设置 `CORE_HOST_BIND=127.0.0.1:3100`，然后 `curl http://127.0.0.1:3100/v1/health`（此时 Caddy 不启动）。

## 持续部署

`.github/workflows/cd.yml` 在 main 上的 CI 成功后自动部署，也可以在 Actions 页面选 CD → Run workflow 手动触发（只能选 main）。

总开关是仓库变量 `CD_ENABLED`：不等于 `true` 时，CD 的 `gate` job 只写一条"CD 未开通"提示（notice 与运行摘要），`deploy` job 跳过，运行结果不是失败；手动触发也一样。开通后流程：

1. Actions runner 构建 `bafang-core:<提交前 12 位>`，拉取 Redis 官方镜像 `redis:8.4.10-alpine` 并打本地标签 `bafang-market-redis:8.4.10`。
2. `docker save | gzip | ssh … docker load` 把两个镜像传到 VPS，同步本次行情覆盖文件到 `.compose.prod.market.incoming.yaml`。Redis 在 VPS 上使用已导入的本地镜像和 `pull_policy: never`。
3. 经 SSH 在 VPS 的部署目录执行 `scripts/deploy/remote-update.sh`（脚本经 stdin 传过去，不需要事先放到 VPS 上）：
   - 记录当前 core 容器实际运行的**镜像 ID**，打上本地标签 `bafang-core:rollback` 作为回滚目标。不按标签记：同一提交重新部署时，`docker load` 会让同名标签指向新构建的镜像，旧容器却还在用原来的镜像；
   - 用暂存的行情覆盖文件启动 Redis，等待 `PING` 就绪，然后继续升级。Redis 初始化失败时记录 `redis-failed`，旧 core 继续服务。
   - 先确保 postgres 运行并健康（已停止的会被启动，最多等 120 秒），再以超级用户 `postgres` 把业务库备份到 `backups/pre-deploy-<UTC 时间>-<标签>.dump`。数据库起不来或备份失败都拒绝部署，core 不切换；
   - 先用新镜像单独执行一次性迁移服务（`run --rm migrate`），以它的退出码为准。**迁移失败时旧 core 容器没有动过、继续服务**：记录 `migrate-failed`，workflow 失败，不回滚。之所以单独先跑：直接 `up core` 时 Compose 会先删掉旧 core、建好新容器，再执行 migrate，迁移失败时旧版本已经停了；
   - 迁移成功后以新标签执行 `up -d --no-build -t 40 core`（Compose 会再跑一次 migrate，已执行过的迁移不会重跑）。替换时旧 core 最多有 40 秒排空在途请求（见"停止与排空"）；
   - 在新 core 容器内轮询 `/v1/health`，并用镜像内的 Redis 客户端按该容器的 `MARKET_REDIS_URL` 握手、认证、选择数据库并执行 `PING`。Redis 探针自身最多运行 2.5 秒，两个检查共用从 `up` 返回后起算的墙钟预算，默认 180 秒。两项通过后启用本次 `compose.prod.market.yaml`，把 `BAFANG_CORE_IMAGE`、`BAFANG_CORE_TAG` 写回 `.env.production`，之后手动执行 `dc` 也会使用新版本。
   - 新 core 创建、启动或检查失败时，打印 core 与迁移日志，停止 core（带 `-t 40`），用部署前的 Compose 文件和 `bafang-core:rollback` 重建容器。回滚复检默认上限 120 秒，始终检查 `/v1/health`。旧部署有行情覆盖文件且旧 core 镜像包含 `src/market/redis-probe.ts` 时，还要在旧容器内运行该探针，验证 core 能连接 Redis。首次启用行情前的版本，以及明确缺少探针的过渡版本，只需通过 HTTP 检查。探针或探针文件检查命令持续失败时，记录 `rollback-failed`。回滚通过后将镜像写回 `.env.production` 并以非零退出。成功部署和成功回滚都会核对持久配置与运行容器的镜像 ID。
4. 每次结果追加到部署目录的 `deploy-history.log`（`deployed` / `redis-failed` / `migrate-failed` / `failed` / `rolled-back` / `rollback-failed`，回滚行记"原标签@镜像 ID"）。

标签 `rollback` 保留给回滚目标，不能用作部署标签。VPS 上需要 Docker Compose v2.17 及以上（`up --wait-timeout`）和 `timeout` 命令（coreutils 或 busybox，常见发行版自带）。

自动回滚使用部署前的 Compose 文件和镜像，保留 Redis 命名卷与 PostgreSQL：新版本的迁移已经执行过，旧版本要在新结构上运行。新版本的迁移与旧版本不兼容时，用这次的部署前备份按"数据库备份与恢复"的**恢复**流程处理：core 全程停止，恢复到新的空库、核验后改名切换，最后用旧标签 `up -d --no-build core`。

CD 传输镜像和行情覆盖文件。基础 Compose、反代覆盖文件、PostgreSQL 初始化脚本、Caddy 配置和 `.env.production` 沿用 VPS 上的副本。VPS 上的副本有本地改动时，同步要保留这些改动（见"升级"）。升级到改动了这些文件或新增配置的版本（例如数据库角色拆分新增的 `POSTGRES_PASSWORD`、`PG_MIGRATION_USER` / `PG_MIGRATION_PASSWORD`，或本票新增的 `CORE_HOST_BIND` 入口形态）之前，先在 VPS 上把文件和配置同步好，并按该版本文档做好一次性的准备，再合并或触发 CD；否则新镜像会以旧配置运行：迁移失败时停在旧版本，迁移通过但健康检查不过时自动回滚。同步文件同"首次部署"第 2 步：

```bash
rsync -R compose.prod.yaml compose.prod.reverse-proxy.yaml docker/postgres/initdb/ docker/caddy/Caddyfile .env.production.example vps:/srv/bafang-core/
```

这条命令整份覆盖 VPS 上的同名文件。VPS 副本有本地改动时改为先同步到旁边的目录，对比合并后再放回：

```bash
rsync -R compose.prod.yaml compose.prod.reverse-proxy.yaml docker/postgres/initdb/ docker/caddy/Caddyfile .env.production.example vps:/srv/bafang-core/incoming/
# 在 VPS 的部署目录里：
diff -u compose.prod.yaml incoming/compose.prod.yaml
diff -u compose.prod.reverse-proxy.yaml incoming/compose.prod.reverse-proxy.yaml
diff -u docker/caddy/Caddyfile incoming/docker/caddy/Caddyfile
diff -ru docker/postgres/initdb incoming/docker/postgres/initdb
# 把仓库的改动合进现有文件（保留本地改动），然后：
dc config --quiet && rm -rf incoming
```

`remote-update.sh` 用 Compose 自己解释的 `CORE_HOST_BIND`（`compose.prod.yaml` 的 `x-bafang` 探针，不是自己解析 dotenv）判断入口形态：设了非空 `CORE_HOST_BIND` 就自动叠加 `compose.prod.reverse-proxy.yaml`，所以 CD 在两种入口形态下都能升级与回滚，无需在 VPS 上额外配置。

### 首页行情 Redis

`redis` 只加入 `market` 内部网络，只有 core 同时连接该网络和应用网络。Compose 不发布 Redis 端口，无需更改 VPS 防火墙，也无需为现有 `.env.production` 新增 Redis 配置。

Redis 将快照写入 `market_redis_data`，容器重启及 core 版本切换共用此卷。用 `dc exec -T core node --import tsx src/market/redis-probe.ts` 检查 core 到 Redis 的连通性，从 HTTP 响应的 `tradeDate` 和 `quoteTime` 确认行情时间。家数和榜单在 Redis 无可用快照时返回 502，指数以缺失项返回。Redis 运行期故障期间，`/v1/health` 仍反映 PostgreSQL 连通性，个人接口独立工作。

后台按沪港各自的交易日历采集。盘中每分钟刷新，午休保留当天有效快照。缺收盘快照时补采最近应有的交易日。收盘后前 30 分钟每分钟重试，其后每逢 15 分钟整点重试，进程首次遇到待补时可立即尝试。港股含半日市，收市后至少发起一次采集，允许采用收市竞价最后两分钟的有效报价。各模块收齐后停止补采，保留真实行情时间，行业报表只有交易日时 `quoteTime` 仍为 `null`。

启动时只让后台首轮采集等 Redis 握手，最多 1.5 秒。Redis 命令最多等 1 秒，包含已发命令等待回复的时间。客户端断线后自动重连，后台按调度继续。Redis 可能已经执行超时命令，采集只在确认取得租约后开始，过期租约的持有者无法发布或释放新租约。

### 开通

前提：已按"首次部署"在 VPS 上完成一次手动部署，`.env.production` 已填好，服务正常。

1. **部署用户。** 在 VPS 上准备一个能执行 `docker` 的用户（加入 `docker` 组；该组等同 root 权限，这个用户只用于部署），对部署目录有读写权限。

2. **SSH 密钥。** 在自己的机器上生成一对专用密钥，公钥追加到部署用户的 `~/.ssh/authorized_keys`：

   ```bash
   ssh-keygen -t ed25519 -N '' -C bafang-core-cd -f bafang-core-cd
   ssh-copy-id -i bafang-core-cd.pub deploy@<VPS 地址>
   ```

3. **主机密钥。** 取 VPS 的 known_hosts 行，并和 VPS 上 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的指纹核对一致：

   ```bash
   ssh-keyscan -p 22 <VPS 地址> > bafang-core-cd.known_hosts
   ssh-keygen -lf bafang-core-cd.known_hosts
   ```

   SSH 端口不是 22 时，`ssh-keyscan` 输出的主机名形如 `[地址]:端口`，原样保留。

4. **配置 Actions secrets 与变量**（仓库 Settings → Secrets and variables → Actions，或用 `gh`）。`DEPLOY_SSH_USER` 是仓库变量（不是 secret：作为 secret 时 GitHub 会把日志里所有 "deploy" 字样打码，干扰排障），其余是 secret：

   | Secret                   | 必填 | 说明                                         |
   | ------------------------ | ---- | -------------------------------------------- |
   | `DEPLOY_SSH_HOST`        | 是   | VPS 地址                                     |
   | `DEPLOY_SSH_KEY`         | 是   | 第 2 步的私钥全文（`bafang-core-cd`）        |
   | `DEPLOY_SSH_KNOWN_HOSTS` | 是   | 第 3 步的 known_hosts 内容；严格校验主机密钥 |
   | `DEPLOY_SSH_PORT`        | 否   | 默认 22                                      |
   | `DEPLOY_PATH`            | 否   | 部署目录的绝对路径，默认 `/srv/bafang-core`  |

   | 变量              | 必填 | 说明              |
   | ----------------- | ---- | ----------------- |
   | `DEPLOY_SSH_USER` | 是   | 第 1 步的部署用户 |

   ```bash
   gh secret set DEPLOY_SSH_HOST --body '<VPS 地址>'
   gh variable set DEPLOY_SSH_USER --body deploy
   gh secret set DEPLOY_SSH_KEY < bafang-core-cd
   gh secret set DEPLOY_SSH_KNOWN_HOSTS < bafang-core-cd.known_hosts
   ```

   配置完删除本地私钥文件。从旧配置迁移时：先 `gh variable set DEPLOY_SSH_USER --body deploy`，CD 会先读变量、回退到旧 secret；确认运行无误后再 `gh secret delete DEPLOY_SSH_USER` 删除旧 secret（这个版本兼容旧 secret，下个版本起不再读它）。

5. **打开开关。** secrets 配齐后设置仓库变量（Settings → Secrets and variables → Actions 的 Variables 页，不是 Secrets）：

   ```bash
   gh variable set CD_ENABLED --body true
   ```

   `CD_ENABLED=true` 但缺少任一必填 secret 时，CD 在 `deploy` 第一步以"CD 缺少 secrets"失败并列出缺少的名称，不构建、不连接 VPS。要暂停自动部署，把变量改成 `false` 或删除（`gh variable delete CD_ENABLED`）。

6. **首次运行。** Actions → CD → Run workflow，看 Deploy 步骤日志依次出现"当前版本""已备份数据库""健康检查通过"，再按"首次部署"第 7 步从公网验证。

### 自托管 runner

GitHub 托管的 runner 在境外，`docker save | ssh` 到国内 VPS 的速度可能只有几十 KiB/s，镜像（压缩后约 55 MiB）在 `deploy` job 的 30 分钟期限内传不完。这时把 `deploy` job 放到一台到 VPS 带宽充足的自托管 runner 上（构建机或开发机），`gate` job 仍在 GitHub 托管 runner 上运行。

1. **runner 机器。** 需要 Docker（运行 runner 的用户能执行 `docker build`）、`ssh`、`gzip`、`bash`，并能访问 github.com。建议用一个专用的系统用户运行 runner，不要用日常登录、存有其他凭据的用户：job 能读到运行用户的主目录。该用户加入 `docker` 组即等同于这台机器的 root 权限。

2. **注册。** 在仓库 Settings → Actions → Runners → New self-hosted runner 取得下载命令，或用 `gh` 取注册令牌（1 小时有效）：

   ```bash
   gh api -X POST repos/<owner>/<repo>/actions/runners/registration-token --jq .token
   ./config.sh --url https://github.com/<owner>/<repo> --token <令牌> --name <名称> --labels bafang-cd --unattended
   sudo ./svc.sh install <运行用户> && sudo ./svc.sh start
   ```

3. **切换。** 设置仓库变量 `CD_RUNNER` 为第 2 步的标签：

   ```bash
   gh variable set CD_RUNNER --body bafang-cd
   ```

   删除该变量（`gh variable delete CD_RUNNER`）即回到 GitHub 托管 runner。runner 离线时 `deploy` job 会排队等待，直到 runner 上线或超出 GitHub 的排队期限（24 小时）后失败；排队期间不会部署。

4. **公开仓库的风险。** 公开仓库里，fork 提交的 PR 可以在自己的 workflow 里指定同一标签，从而在这台 runner 上执行代码。至少把 Settings → Actions → General → "Fork pull request workflows from outside collaborators" 设为 **Require approval for all outside collaborators**（`gh api -X PUT repos/<owner>/<repo>/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors`），审批前先看清 PR 改了哪些 workflow。

### 自托管 runner 维护

CD 的 `deploy` job 放在长驻自托管 runner 上运行时，那台机器会累积本项目构建产生的镜像层与 builder 缓存；部署前备份保存在 VPS 的部署目录中（见"手动回滚"）。维护要**只清理本项目资产**（镜像按 `bafang-core` 标签精确选择，构建缓存只巡检），不要碰机器上其他项目或其他用途的镜像与卷：

1. **磁盘占用巡检。** 定期看磁盘与 Docker 占用，重点盯镜像层和 builder 缓存：

   ```bash
   df -h
   docker system df
   docker images bafang-core          # 本项目镜像与各标签
   ```

2. **清理旧镜像。** 只按标签精确删除能确认属于本项目的镜像（仓库名 `bafang-core`），保留当前版本、上一个版本和 `rollback`（与"手动回滚"的一致）：

   ```bash
   docker images bafang-core --format '{{.Repository}}:{{.Tag}} {{.ID}}'
   docker rmi bafang-core:<旧标签>   # 逐个删，只删上面列出的 bafang-core 标签
   ```

   **不要**用 `docker image prune`、`docker builder prune` 或 `docker system prune`：悬空镜像和构建缓存没有本项目标签，全局 prune 会删到共享 daemon 上其他项目的对象。构建缓存只巡检不清理：

   ```bash
   docker builder du   # 只看占用；确认有可靠的按项目隔离手段后再单独清理
   ```

3. **检查残留的临时私钥。** CD 的 "Configure SSH" 步骤把部署私钥写到 `$RUNNER_TEMP/ssh/key`，正常结束由 "Remove SSH key" 步骤删掉；runner 被掉电或强杀时这两个步骤不会跑，私钥可能残留。异常退出后检查并清理 runner 工作目录下的临时目录（形如 `<runner>/_work/_temp/ssh/`）：

   ```bash
   find /path/to/actions-runner/_work/_temp -maxdepth 2 -name ssh -type d 2>/dev/null
   # 确认是本项目 CD 残留后删除（key、known_hosts 都是这次运行临时生成的）
   rm -rf /path/to/actions-runner/_work/_temp/ssh
   ```

   只删本项目的 `_temp/ssh`，不要动 runner 其他临时文件或正在进行的 job。

### 手动回滚

自动回滚之外，要退回更早的版本时：

- **重新运行旧版本的 CD。** 在 Actions 里打开那个版本对应的 CD 运行，选 Re-run jobs：它按原提交重新构建、部署，同样有健康检查和自动回滚（GitHub 只允许重新运行 30 天内的运行）。
- **在 VPS 上直接切换。** 部署过的镜像都留在 VPS 上，`deploy-history.log` 里能找到之前 `deployed` 的标签：

  ```bash
  tail deploy-history.log
  docker images bafang-core          # 确认目标标签还在
  dc stop core
  # 把 .env.production 里的 BAFANG_CORE_TAG 改为目标标签
  dc up -d --no-build core
  dc exec -T core wget -q -T 5 -O - http://127.0.0.1:3000/v1/health
  ```

  目标版本与当前数据库结构不兼容时，按"数据库备份与恢复"的恢复流程，把对应的 `backups/pre-deploy-*.dump` 恢复到新库再切换，期间 core 保持停止。

镜像与部署前备份会一直累积，定期清理：`docker images bafang-core` 查看后用 `docker rmi bafang-core:<标签>` 删除旧标签（保留当前版本、上一个版本和 `rollback`），`backups/pre-deploy-*.dump` 按需保留最近几份。

### 在构建机上手动执行

`scripts/deploy/deploy.sh` 可以脱离 Actions 执行，参数全部来自环境变量（见脚本开头的说明），镜像须已在本机：

```bash
TAG=$(git rev-parse --short=12 HEAD)
docker build -t bafang-core:$TAG .
docker pull redis:8.4.10-alpine
docker tag redis:8.4.10-alpine bafang-market-redis:8.4.10
DEPLOY_SSH_HOST=<VPS 地址> DEPLOY_SSH_USER=deploy DEPLOY_TAG=$TAG scripts/deploy/deploy.sh
```
