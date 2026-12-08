#!/usr/bin/env bash
set -euo pipefail

DIR="${1:-/opt/tjgd-agent}"
DIR="${DIR%$'\r'}"
ENV_FILE="$DIR/.env"
APP_NET="tjgd-agent-net"
MQTT_NET="tjgd-internal"
PG_CONTAINER="tjgd-agent-pg"
APP_CONTAINER="tjgd-agent-app"
NGINX_CONTAINER="tjgd-agent-nginx"
APP_IMAGE="tjgd-agent-app:latest"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: 缺少 $ENV_FILE，请先按手册初始化云端配置文件。" >&2
  exit 1
fi

if ! docker network inspect "$MQTT_NET" >/dev/null 2>&1; then
  echo "ERROR: 缺少 Docker 内部网络 $MQTT_NET，请先按手册步骤 2.2 创建并挂载 tjgd-emqx。" >&2
  exit 1
fi

# 仅按字面提取简单键值，避免 source .env 破坏 GATEWAY_DEVICES 中的 JSON 双引号
read_env_value() {
  local key="$1"
  local line
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%$'\r'}"
  # 若用户手动套了成对首尾引号则去除
  if [[ "$line" == \"*\" && "$line" == *\" ]]; then
    line="${line:1:${#line}-2}"
  elif [[ "$line" == \'*\' && "$line" == *\' ]]; then
    line="${line:1:${#line}-2}"
  fi
  printf '%s' "$line"
}

POSTGRES_PASSWORD="$(read_env_value POSTGRES_PASSWORD)"
PUBLIC_PORT="$(read_env_value PUBLIC_PORT)"
PUBLIC_PORT="${PUBLIC_PORT:-18080}"

if [ -z "$POSTGRES_PASSWORD" ]; then
  echo "ERROR: $ENV_FILE 中缺少 POSTGRES_PASSWORD。" >&2
  exit 1
fi

mkdir -p "$DIR/pgdata" "$DIR/logs/turns"

# 1. 幂等创建应用专属内网
if ! docker network inspect "$APP_NET" >/dev/null 2>&1; then
  docker network create "$APP_NET" >/dev/null
fi

# 2. 启动或复用 PostgreSQL 容器（不破坏已有数据）
if docker ps -a --format '{{.Names}}' | grep -qx "$PG_CONTAINER"; then
  if [ "$(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER")" != "true" ]; then
    echo "[up.sh] 启动已有数据库容器 $PG_CONTAINER ..."
    docker start "$PG_CONTAINER" >/dev/null
  else
    echo "[up.sh] 数据库容器 $PG_CONTAINER 已在运行，保持不变。"
  fi
else
  echo "[up.sh] 首次创建并启动数据库容器 $PG_CONTAINER (memory limit: 256m) ..."
  docker run -d \
    --name "$PG_CONTAINER" \
    --restart unless-stopped \
    --memory=256m \
    --network "$APP_NET" \
    --network-alias pg \
    -e POSTGRES_USER=agent \
    -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
    -e POSTGRES_DB=tjgd_agent_live \
    -v "$DIR/pgdata:/var/lib/postgresql/data" \
    postgres:16-alpine >/dev/null
fi

echo "[up.sh] 等待 PostgreSQL 就绪..."
PG_READY=0
for _ in $(seq 1 30); do
  if docker exec "$PG_CONTAINER" pg_isready -q -U agent -d tjgd_agent_live 2>/dev/null; then
    PG_READY=1
    break
  fi
  sleep 2
done
if [ "$PG_READY" != "1" ]; then
  echo "ERROR: PostgreSQL 未在 60 秒内就绪，请检查 docker logs $PG_CONTAINER" >&2
  exit 1
fi

# 3. 构建智能体镜像（复用依赖层缓存）
echo "[up.sh] 构建镜像 $APP_IMAGE ..."
docker build -t "$APP_IMAGE" -f "$DIR/Dockerfile" "$DIR/app"

# 4. 重建并启动智能体容器（先 create + 双网挂载再 start，避免启动竞态）
if docker ps -a --format '{{.Names}}' | grep -qx "$APP_CONTAINER"; then
  docker rm -f "$APP_CONTAINER" >/dev/null
fi

echo "[up.sh] 启动应用容器 $APP_CONTAINER (memory limit: 384m) ..."
docker create \
  --name "$APP_CONTAINER" \
  --restart unless-stopped \
  --memory=384m \
  --network "$APP_NET" \
  --env-file "$ENV_FILE" \
  -e HOST=0.0.0.0 \
  -e PORT=8080 \
  -e DEV_REBUILD_UI=0 \
  -e TURN_LOG_DIR=/data/turns \
  -v "$DIR/logs/turns:/data/turns" \
  "$APP_IMAGE" >/dev/null

docker network connect "$MQTT_NET" "$APP_CONTAINER"
docker start "$APP_CONTAINER" >/dev/null

# 5. 重建并启动 Nginx 反向代理容器（刷新配置并避免上游容器 IP 缓存）
if docker ps -a --format '{{.Names}}' | grep -qx "$NGINX_CONTAINER"; then
  docker rm -f "$NGINX_CONTAINER" >/dev/null
fi

echo "[up.sh] 启动反向代理 $NGINX_CONTAINER (0.0.0.0:${PUBLIC_PORT} -> 80, memory limit: 64m) ..."
docker run -d \
  --name "$NGINX_CONTAINER" \
  --restart unless-stopped \
  --memory=64m \
  --network "$APP_NET" \
  -p "0.0.0.0:${PUBLIC_PORT}:80" \
  -v "$DIR/nginx.conf:/etc/nginx/conf.d/default.conf:ro" \
  nginx:alpine >/dev/null

# 6. 等待应用 /health/ready 就绪
echo "[up.sh] 等待应用健康检查 (/health/ready)..."
APP_READY=0
for _ in $(seq 1 30); do
  if docker exec "$APP_CONTAINER" node -e "fetch('http://127.0.0.1:8080/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    APP_READY=1
    break
  fi
  sleep 2
done

if [ "$APP_READY" != "1" ]; then
  echo "ERROR: 应用未在 60 秒内就绪，最近日志如下：" >&2
  docker logs --tail=50 "$APP_CONTAINER" >&2 || true
  exit 1
fi

# 7. 清理无标签的悬空旧构建镜像层（不影响任何运行中或有标签的业务镜像）
docker image prune -f >/dev/null 2>&1 || true

echo "[up.sh] READY: 所有容器已就绪 (http://47.93.132.27:${PUBLIC_PORT})"
