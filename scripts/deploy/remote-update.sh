#!/bin/sh
# 在 VPS 上切换 core 到指定镜像标签；健康检查不过则回滚到切换前的镜像。说明见 docs/deployment.md 的"持续部署"。
#
#   sh remote-update.sh <部署目录> <镜像名> <标签> [部署检查秒数] [回滚复检秒数]
#
# 通常由 scripts/deploy/deploy.sh 经 `ssh … sh -s -- … < remote-update.sh` 执行，脚本本身不需要放到 VPS 上。
# 前提：部署目录有 compose.prod.yaml、.env.production 和暂存的行情覆盖文件，core 与 Redis 镜像已导入。
# 部署在已有反向代理之后时，目录里还要有 compose.prod.reverse-proxy.yaml，且 .env.production 设了非空的
# CORE_HOST_BIND；本脚本检测到 CORE_HOST_BIND 后会自动叠加该覆盖文件。
#
# 流程：
#   0. 在改动任何现场前，用 Compose 一次性解析并固定入口形态（是否叠加 compose.prod.reverse-proxy.yaml）
#      和新旧服务清单；先验证 Redis 已从本地镜像启动并健康。
#   1. 记录当前 core 容器实际运行的镜像 ID（不可变），打上本地标签 <镜像名>:rollback 作为回滚目标。
#      不用标签字符串：同一标签重新 docker load 后会指向新镜像，旧容器却还在用原来的镜像
#   2. 确保 postgres 运行并健康，以超级用户 postgres 备份业务库到 backups/pre-deploy-<时间>-<标签>.dump；
#      数据库起不来或备份失败都拒绝部署，core 不切换
#   3. 先用新镜像单独跑一次性迁移服务 migrate（`run --rm migrate`），以它的退出码为准。
#      迁移失败：旧 core 容器没有动过、继续服务，记录失败并以非零退出，不回滚。
#      不能直接 `up core` 了事：Compose 会先删掉旧 core、建好新容器，再跑 migrate，迁移失败时旧版本已经停了
#   4. 迁移成功后用环境变量覆盖 BAFANG_CORE_IMAGE / BAFANG_CORE_TAG 执行 `up -d --no-build -t 40 core`
#      （Compose 会再跑一次 migrate，已执行过的迁移不会重跑；旧 core 有 40 秒排空在途请求）
#   5. 在新 core 容器内轮询 /v1/health 和实际 MARKET_REDIS_URL，部署检查的墙钟上限默认 180 秒。
#      截止时间从 up 返回后起算，旧 core 排空的时间不占用检查预算
#   6. 通过：启用行情覆盖文件，并把新镜像名、标签写回 .env.production
#      core 创建/启动失败或健康检查不过：打印日志，停止 core（同样 40 秒宽限），用 <镜像名>:rollback 重建容器并复检（默认 120 秒），
#      旧部署已启用行情且旧镜像包含探针时，复检也要求 core 到 Redis 可用，
#      通过后把 .env.production 写成 <镜像名>:rollback，然后以非零退出
#   成功部署和成功回滚后都核对：.env.production 展开出的镜像 ID 必须等于运行中 core 的镜像 ID
# 自动回滚只换镜像、不恢复数据库：新版本的迁移已经执行，旧版本与新结构不兼容时按部署文档手动恢复备份。
# 每次结果追加到部署目录的 deploy-history.log。
#
# 脚本经 stdin 传给远端 shell：流程包在 main 里、最后一行才调用，shell 读完整个脚本才开始执行；
# docker 命令另外显式接 /dev/null，避免 docker compose exec 等子进程读走 stdin。
set -eu

# 等待 postgres 健康的上限（秒）
DB_READY_TIMEOUT=120

# 停止旧 core 的宽限（秒），与 compose.prod.yaml 的 stop_grace_period 一致：core 排空最多 30 秒，
# 超过宽限 Docker 才 SIGKILL。VPS 上的 base Compose 副本可能没有 stop_grace_period，
# 所以每次停止或替换 core 都显式带这个超时，不依赖 Compose 默认的 10 秒。
CORE_STOP_TIMEOUT=40

log() { printf '[deploy] %s\n' "$*"; }

fail() {
  printf '[deploy] 错误：%s\n' "$*" >&2
  exit 1
}

# 全局固定值：main 一开始（任何现场变更前）由 resolve_entry 解析一次，贯穿整次部署；
# 之后 dc()/wait_healthy() 只执行、不再重复探测，避免切换后某次探测失败绕过回滚或误报。
compose_files=
base_files=
rollback_files=
rollback_redis=none
has_migrate=
MARKET_INCOMING=.compose.prod.market.incoming.yaml
MARKET_ACTIVE=compose.prod.market.yaml

# 在首次改动现场前解析并固定：入口形态（compose 文件列表）与服务清单（是否含 migrate 服务）。
# 判定失败（Compose config 退出非零、探针字段缺失、服务清单读取失败）返回非零，由 main 直接终止；
# 空 CORE_HOST_BIND 是「有效空绑定」= 默认形态（不叠加覆盖文件、core 不映射端口），不算失败。
resolve_entry() {
  cfg=$(docker compose -f compose.prod.yaml --env-file .env.production config --format json) || return 1
  printf '%s\n' "$cfg" | grep -q '"core-host-bind"[[:space:]]*:[[:space:]]*"[^"]*"' || return 1
  bind=$(printf '%s\n' "$cfg" | grep -o '"core-host-bind"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n1 |
    sed 's/.*"\([^"]*\)"[[:space:]]*$/\1/')
  if [ -n "$bind" ]; then
    compose_files='-f compose.prod.yaml -f compose.prod.reverse-proxy.yaml'
  else
    compose_files='-f compose.prod.yaml'
  fi
  base_files=$compose_files
  rollback_files=$base_files
  if [ -f "$MARKET_ACTIVE" ]; then
    rollback_files="$rollback_files -f $MARKET_ACTIVE"
    rollback_redis=redis-if-present
  fi
  # shellcheck disable=SC2086 # Compose 文件参数由本脚本固定
  docker compose $rollback_files --env-file .env.production config --quiet || return 1
  compose_files="$compose_files -f $MARKET_INCOMING"
  # 不输出渲染后的配置（其中有数据库和登录凭据）。
  # shellcheck disable=SC2086 # $compose_files 是待展开的 -f 参数
  services=$(docker compose $compose_files --env-file .env.production config --services) || return 1
  printf '%s\n' "$services" | grep -qx redis || return 1
  if printf '%s\n' "$services" | grep -qx migrate; then
    has_migrate=1
  else
    has_migrate=
  fi
}

# dc：只执行，不再做任何探测（入口形态与服务清单已由 resolve_entry 固定）。
dc() {
  # shellcheck disable=SC2086 # $compose_files 是待展开的 -f 参数
  docker compose $compose_files --env-file .env.production "$@" </dev/null;
}

now() { date +%s; }

min() { if [ "$1" -lt "$2" ]; then echo "$1"; else echo "$2"; fi; }

# record <镜像> <结果>：一行"时间 镜像 结果"。
record() { printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >>deploy-history.log; }

# 打印失败排查用的日志：core，以及存在时的一次性迁移服务 migrate。
show_logs() {
  if [ -n "$has_migrate" ]; then
    dc logs --no-color --tail 80 migrate core || true
  else
    dc logs --no-color --tail 80 core || true
  fi
}

# 切换到 <镜像名>:<标签>：Compose 发现镜像变化会删除旧容器、用该镜像新建 core 容器；
# core depends_on 一次性迁移服务 migrate，up 会先用同一镜像跑完迁移。
# 替换运行中的旧容器时同样按 CORE_STOP_TIMEOUT 等它排空。
switch_to() {
  BAFANG_CORE_IMAGE=$1 BAFANG_CORE_TAG=$2 dc up -d --no-build -t "$CORE_STOP_TIMEOUT" core
}

# wait_healthy <秒数> <none|redis|redis-if-present>：从调用时起算墙钟截止时间。单次请求（含 docker compose exec 开销，由 timeout 限住）
# 和间隔都不超过剩余时间，总耗时不超过上限（另加进程收尾的少许误差）。
probe_core() {
  left=$((deadline - $(now)))
  [ "$left" -gt 0 ] || return 1
  # timeout 只能执行外部命令，所以这里展开已固定的 compose_files。
  # shellcheck disable=SC2086
  timeout "$(min 10 "$left")" docker compose $compose_files --env-file .env.production \
    exec -T core "$@" </dev/null 2>/dev/null
}

check_core_redis() {
  case "$1" in
    none) return 0 ;;
    redis-if-present)
      # 只有容器内的命令成功并确认文件缺失时，才允许跳过旧镜像的探针。
      probe_file=$(probe_core sh -c 'if [ -f src/market/redis-probe.ts ]; then echo present; else echo missing; fi') || return 1
      case "$probe_file" in
        missing) return 0 ;;
        present) ;;
        *) return 1 ;;
      esac ;;
  esac
  probe_core node --import tsx src/market/redis-probe.ts >/dev/null
}

wait_healthy() {
  deadline=$(($(now) + $1))
  while :; do
    if probe_core wget -q -T 5 -O /dev/null "http://127.0.0.1:3000/v1/health" >/dev/null &&
      check_core_redis "$2"; then
      return 0
    fi
    left=$((deadline - $(now)))
    [ "$left" -gt 0 ] || return 1
    sleep "$(min 3 "$left")"
  done
}

# 把 KEY=VALUE 写回 .env.production：已有该行则替换，否则追加；原地覆盖以保留文件权限。
# env 文件可以没有末尾换行，追加前先补一个，新键才会独立成行、不改动原末行的值。
persist() {
  tmp=$(mktemp)
  if grep -q "^$1=" .env.production; then
    sed "s|^$1=.*|$1=$2|" .env.production >"$tmp"
  else
    cat .env.production >"$tmp"
    if [ -s "$tmp" ] && [ -n "$(tail -c 1 "$tmp")" ]; then
      printf '\n' >>"$tmp"
    fi
    printf '%s=%s\n' "$1" "$2" >>"$tmp"
  fi
  cat "$tmp" >.env.production
  rm -f "$tmp"
}

# 先让 postgres 运行并通过健康检查，再以超级用户 postgres 备份业务库（容器内的 BAFANG_DATABASE，取自 PGDATABASE）。
# 不用 core 的运行角色或迁移角色：备份要完整包含属主、授权与默认权限。
# .env.production 里 KEY 的值（persist 保证每个 KEY 只有一行）。
env_value() { sed -n "s/^$1=//p" .env.production | tail -n 1; }

# 核对持久配置：.env.production 展开出的 core 镜像必须与实际运行的 core 容器是同一个镜像 ID，
# 否则之后手动执行 `dc up` 会换成别的镜像。只比较 ID，不比较标签名。
check_persisted() {
  target_ref="$(env_value BAFANG_CORE_IMAGE):$(env_value BAFANG_CORE_TAG)"
  target_id=$(docker image inspect -f '{{.Id}}' "$target_ref" </dev/null 2>/dev/null || true)
  running_id=$(docker inspect -f '{{.Image}}' "$(dc ps -q core)" </dev/null 2>/dev/null || true)
  if [ -z "$running_id" ] || [ "$target_id" != "$running_id" ]; then
    fail ".env.production 指向 $target_ref（${target_id:-不存在}），与运行中的 core 镜像 ${running_id:-（无）} 不一致，请手动修正"
  fi
  log ".env.production 指向 $target_ref，与运行中的 core 镜像一致（$running_id）"
}

backup_database() {
  log "确保 postgres 运行并健康（最多 ${DB_READY_TIMEOUT}s）"
  dc up -d --no-build --wait --wait-timeout "$DB_READY_TIMEOUT" postgres ||
    fail "postgres 未能启动或 ${DB_READY_TIMEOUT}s 内未就绪，拒绝部署，core 未切换"
  mkdir -p backups
  file="backups/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ)-$tag.dump"
  # shellcheck disable=SC2016 # 变量在 postgres 容器里展开
  if ! dc exec -T postgres sh -c 'pg_dump -U postgres -d "$BAFANG_DATABASE" -Fc' >"$file"; then
    rm -f "$file"
    fail "部署前备份数据库失败，拒绝部署，core 未切换"
  fi
  chmod 600 "$file"
  log "已备份数据库到 $file"
}

main() {
  [ "$#" -ge 3 ] || fail "用法：remote-update.sh <部署目录> <镜像名> <标签> [部署检查秒数] [回滚复检秒数]"
  deploy_path=$1
  image=$2
  tag=$3
  health_timeout=${4:-180}
  rollback_timeout=${5:-120}

  case "$health_timeout" in '' | *[!0-9]* | 0) fail "部署检查秒数必须是正整数：$health_timeout" ;; esac
  case "$rollback_timeout" in '' | *[!0-9]* | 0) fail "回滚复检秒数必须是正整数：$rollback_timeout" ;; esac
  # 镜像名、标签会写回 .env.production，只接受常规字符；标签 rollback 留给回滚目标。
  case "$image" in '' | *[!A-Za-z0-9._/-]*) fail "镜像名含非法字符：$image" ;; esac
  case "$tag" in
    '' | *[!A-Za-z0-9._-]*) fail "标签含非法字符：$tag" ;;
    rollback) fail "标签 rollback 保留给回滚目标" ;;
  esac
  rollback_ref="$image:rollback"

  cd "$deploy_path" || fail "部署目录不存在：$deploy_path"
  [ -f compose.prod.yaml ] || fail "$deploy_path 下缺少 compose.prod.yaml"
  [ -f "$MARKET_INCOMING" ] || fail "缺少暂存的行情 Compose 覆盖文件 $MARKET_INCOMING"
  [ -f .env.production ] || fail "$deploy_path 下缺少 .env.production（见 docs/deployment.md 的首次部署）"

  # 在改动任何现场前，一次性解析并固定入口形态与服务清单；失败立即终止，不碰容器/标签/环境文件。
  resolve_entry || fail "无法解析 Compose 配置（入口形态或服务清单判定失败），拒绝部署，未改动任何容器"

  docker image inspect "$image:$tag" </dev/null >/dev/null 2>&1 || fail "VPS 上没有镜像 $image:$tag"

  # 回滚目标：当前 core 容器（含已停止的）实际运行的镜像 ID。
  prev_id=
  prev_ref=
  cid=$(dc ps -a -q core)
  if [ -n "$cid" ]; then
    prev_ref=$(docker inspect -f '{{.Config.Image}}' "$cid" </dev/null)
    prev_id=$(docker inspect -f '{{.Image}}' "$cid" </dev/null)
    docker image inspect "$prev_id" </dev/null >/dev/null 2>&1 ||
      fail "当前版本的镜像 $prev_id 已不在本机，无法保证回滚，停止部署"
    docker tag "$prev_id" "$rollback_ref" </dev/null
    log "当前版本：$prev_ref（$prev_id），已标记为回滚目标 $rollback_ref"
  else
    log "当前没有 core 容器，本次失败时无法回滚"
  fi

  log "从已导入的镜像启动 Redis，等待健康（最多 ${DB_READY_TIMEOUT}s）"
  if ! dc up -d --no-build --pull never --wait --wait-timeout "$DB_READY_TIMEOUT" redis; then
    dc logs --no-color --tail 30 redis || true
    record "$image:$tag" redis-failed
    fail "Redis 未就绪，core 未切换"
  fi

  backup_database

  # 先单独迁移：失败时旧 core 不受影响，继续服务。
  if [ -n "$has_migrate" ]; then
    log "用 $image:$tag 执行数据库迁移（旧版本 core 继续服务）"
    migrate_status=0
    BAFANG_CORE_IMAGE=$image BAFANG_CORE_TAG=$tag dc run --rm -T migrate || migrate_status=$?
    if [ "$migrate_status" -ne 0 ]; then
      record "$image:$tag" migrate-failed
      state=
      [ -n "$cid" ] && state=$(docker inspect -f '{{.State.Status}}' "$cid" </dev/null 2>/dev/null || echo 已不存在)
      fail "迁移失败（migrate 退出码 $migrate_status），未切换；旧 core 容器 ${prev_ref:-（无）}：${state:-（无）}"
    fi
  fi

  log "切换到 $image:$tag，健康检查上限 ${health_timeout}s"
  if switch_to "$image" "$tag"; then
    if wait_healthy "$health_timeout" redis && mv -f "$MARKET_INCOMING" "$MARKET_ACTIVE"; then
      compose_files="$base_files -f $MARKET_ACTIVE"
      persist BAFANG_CORE_IMAGE "$image"
      persist BAFANG_CORE_TAG "$tag"
      check_persisted
      record "$image:$tag" deployed
      log "健康检查通过，已部署 $image:$tag"
      return 0
    fi
    log "新版本 $image:$tag 在 ${health_timeout}s 内未通过 PostgreSQL 与 core 到 Redis 的检查，最近日志："
  else
    log "切换到 $image:$tag 失败（core 未能创建或启动），最近日志："
  fi
  show_logs
  record "$image:$tag" failed
  dc stop -t "$CORE_STOP_TIMEOUT" core || true

  [ -n "$prev_id" ] || fail "没有可回滚的旧版本，core 已停止，请手动处理"

  compose_files=$rollback_files
  log "回滚到 $rollback_ref（$prev_id，只换镜像，不恢复数据库），复检上限 ${rollback_timeout}s"
  if switch_to "$image" rollback && wait_healthy "$rollback_timeout" "$rollback_redis"; then
    record "$prev_ref@$prev_id" rolled-back
    # 回滚成功后始终把 .env.production 写成实际运行的回滚身份：原来写的标签可能已被
    # 同名新镜像覆盖（包括前几次失败部署留下的情况），之后手动执行 Compose 会起坏镜像。
    persist BAFANG_CORE_IMAGE "$image"
    persist BAFANG_CORE_TAG rollback
    check_persisted
    fail "部署 $image:$tag 失败，已回滚到原镜像 $prev_id（原标签 $prev_ref，现以 $rollback_ref 运行）并通过健康检查"
  fi
  record "$prev_ref@$prev_id" rollback-failed
  show_logs
  fail "部署 $image:$tag 失败，回滚到原镜像 $prev_id（原标签 $prev_ref）后 ${rollback_timeout}s 内仍未通过健康检查，请立即手动处理"
}

main "$@"
