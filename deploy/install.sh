#!/usr/bin/env bash
# FxGuard 部署脚本（隔离式安装）
#
# 设计原则：只新增，不改动，不重启别人的东西。
#   - 独立目录      /opt/fxguard
#   - 独立 systemd   fxguard.service（只 restart 自己）
#   - 独立数据库     自己的库 + 自己的账号（最小权限，只授权本库）
#   - Nginx         只新增 conf.d/fxguard.conf；`nginx -t` 通过才 reload，失败自动删掉
#
# 两种对外方式：
#   --domain www.xx.com  → Node 只监听 127.0.0.1，Nginx 用 server_name 反代（推荐，可配 HTTPS）
#   （不给域名）          → Node 直接监听 0.0.0.0:<port>，不动 Nginx
#
# 用法（服务器上，root）：
#   bash install.sh --port 8200 [--domain fx.example.com]
#
# 幂等：重复执行不会重复建库、不会覆盖已有 .env。

set -Eeuo pipefail

APP_DIR="/opt/fxguard"
SVC_NAME="fxguard"
APP_PORT=""
DOMAIN=""
DB_NAME="fxguard"
DB_USER="fxguard_app"
DB_HOST="127.0.0.1"
DB_PORT="3306"

log()  { printf '\033[36m[%s]\033[0m %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '\033[33m[警告]\033[0m %s\n' "$*"; }
die()  { printf '\033[31m[失败]\033[0m %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)   APP_PORT="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --db-name) DB_NAME="$2"; shift 2 ;;
    --db-user) DB_USER="$2"; shift 2 ;;
    *) die "未知参数：$1" ;;
  esac
done

[[ -n "$APP_PORT" ]] || die "必须用 --port 指定端口（先用 ss -lntp 确认没被占用）"
[[ "$(id -u)" -eq 0 ]] || die "请用 root 执行"

# ---------------------------------------------------------------- 0. 决定对外方式
USE_NGINX=0
if [[ -n "$DOMAIN" ]]; then
  if command -v nginx >/dev/null 2>&1; then
    USE_NGINX=1
  else
    warn "指定了域名但没装 Nginx，退化为直接暴露端口"
  fi
fi

if [[ "$USE_NGINX" -eq 1 ]]; then
  BIND_HOST_VAL="127.0.0.1"
  log "模式：Nginx 反代（Node 只听本机）"
else
  BIND_HOST_VAL="0.0.0.0"
  log "模式：直接暴露端口 ${APP_PORT}"
fi

# ---------------------------------------------------------------- 1. 环境预检
log "环境预检"

command -v node >/dev/null 2>&1 || die "没找到 node（需要 Node.js >= 18）"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" -ge 18 ]] || die "Node.js 版本过低（需要 >= 18，当前 $(node -v)）"
log "Node $(node -v)"

# 端口占用：只允许"本服务自己已占用"的情况
if ss -lntp 2>/dev/null | grep -qE "[:.]${APP_PORT} "; then
  if systemctl is-active --quiet "$SVC_NAME" 2>/dev/null; then
    warn "端口 ${APP_PORT} 已被本服务占用（重复部署），继续"
  else
    echo "--- 占用 ${APP_PORT} 的进程 ---" >&2
    ss -lntp 2>/dev/null | grep -E "[:.]${APP_PORT} " >&2 || true
    die "端口 ${APP_PORT} 被其他程序占用，请换一个"
  fi
fi

# 目录安全：已存在但不是我们的，绝不覆盖
if [[ -d "$APP_DIR" && ! -f "$APP_DIR/server.js" ]]; then
  die "$APP_DIR 已存在且不是 fxguard，停止以免误删他人文件。请人工确认后再执行。"
fi

# ---------------------------------------------------------------- 2. 数据库（隔离）
log "准备数据库（独立库 ${DB_NAME} / 独立账号 ${DB_USER}）"

MYSQL_ROOT_OK=0
if command -v mysql >/dev/null 2>&1 && mysql -uroot -e 'SELECT 1' >/dev/null 2>&1; then
  MYSQL_ROOT_OK=1
fi

if [[ "$MYSQL_ROOT_OK" -eq 1 ]]; then
  # 复用已有 .env 里的密码，否则新生成
  if [[ -f "$APP_DIR/.env" ]] && grep -q '^DB_PASS=' "$APP_DIR/.env"; then
    DB_PASS="$(grep '^DB_PASS=' "$APP_DIR/.env" | head -1 | cut -d= -f2-)"
  fi
  if [[ -z "${DB_PASS:-}" ]]; then
    DB_PASS="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
  fi

  mysql -uroot <<SQL
CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\`
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASS}';
ALTER USER '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASS}';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON \`${DB_NAME}\`.* TO '${DB_USER}'@'localhost';
FLUSH PRIVILEGES;
SQL
  log "库与账号就绪（只授权 ${DB_NAME}，不影响同实例上的其他库）"
else
  warn "无法用 root 免密连接 MySQL，跳过自动建库。"
  warn "请手动执行后重跑，或确认已有 .env 的库凭据可用："
  cat >&2 <<SQL
  CREATE DATABASE \\\`${DB_NAME}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
  CREATE USER '${DB_USER}'@'localhost' IDENTIFIED BY '<自己定一个强密码>';
  GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,ALTER,INDEX,REFERENCES ON \\\`${DB_NAME}\\\`.* TO '${DB_USER}'@'localhost';
SQL
  if [[ ! -f "$APP_DIR/.env" ]]; then
    die "既连不上 MySQL 又没有 .env，无法继续"
  fi
fi

# ---------------------------------------------------------------- 3. 代码与配置
log "安装代码到 ${APP_DIR}"
mkdir -p "$APP_DIR"
if [[ -f /tmp/fxguard-pkg.tar.gz ]]; then
  tar xzf /tmp/fxguard-pkg.tar.gz -C "$APP_DIR"
  log "代码解包完成"
else
  warn "/tmp/fxguard-pkg.tar.gz 不存在，假定代码已就位"
fi
[[ -f "$APP_DIR/server.js" ]] || die "$APP_DIR/server.js 不存在"

if [[ ! -d "$APP_DIR/node_modules/mysql2" ]]; then
  log "安装依赖"
  ( cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund ) || die "npm install 失败"
fi

ENV_FILE="$APP_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  log "生成 .env"
  cat > "$ENV_FILE" <<EOF
NODE_ENV=production
PORT=${APP_PORT}
BIND_HOST=${BIND_HOST_VAL}
DB_HOST=${DB_HOST}
DB_PORT=${DB_PORT}
DB_USER=${DB_USER}
DB_PASS=${DB_PASS:-}
DB_NAME=${DB_NAME}

LLM_API_KEY=
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_MODEL=deepseek-chat

# 纯 HTTP 联调期间取消注释；配好 HTTPS 后请注释掉
COOKIE_INSECURE=1
EOF
  chmod 600 "$ENV_FILE"
  log ".env 已生成（600）"
else
  # 只补缺失项，不改用户已有设置
  grep -q '^BIND_HOST=' "$ENV_FILE" || echo "BIND_HOST=${BIND_HOST_VAL}" >> "$ENV_FILE"
  grep -q '^PORT=' "$ENV_FILE" || echo "PORT=${APP_PORT}" >> "$ENV_FILE"
  grep -q '^BIND_HOST=' "$ENV_FILE" || true
  chmod 600 "$ENV_FILE" || true
  log ".env 已存在，保留原值（补齐 BIND_HOST/PORT 缺项）"
fi

# ---------------------------------------------------------------- 4. systemd（独立单元）
log "配置 systemd 单元 ${SVC_NAME}.service"
cat > "/etc/systemd/system/${SVC_NAME}.service" <<EOF
[Unit]
Description=FxGuard - FX hedging assistant (isolated unit)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=${APP_DIR}/.env
ExecStart=$(command -v node) ${APP_DIR}/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=full
ReadWritePaths=${APP_DIR}

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SVC_NAME" >/dev/null 2>&1 || true
systemctl restart "$SVC_NAME"
sleep 2

if ! systemctl is-active --quiet "$SVC_NAME"; then
  echo "--- 最近日志 ---" >&2
  journalctl -u "$SVC_NAME" -n 30 --no-pager >&2 || true
  die "服务启动失败"
fi
log "服务已启动"

HEALTH_OK=0
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/healthz" >/dev/null 2>&1; then HEALTH_OK=1; break; fi
  sleep 1
done
if [[ "$HEALTH_OK" -eq 1 ]]; then
  log "健康检查：$(curl -fsS "http://127.0.0.1:${APP_PORT}/healthz" 2>/dev/null || true)"
else
  warn "健康检查未通过（多半是数据库连不上）。看：journalctl -u ${SVC_NAME} -n 50 --no-pager"
fi

# ---------------------------------------------------------------- 5. Nginx（只 add）
if [[ "$USE_NGINX" -eq 1 ]]; then
  log "配置 Nginx 反代（新增 conf.d/fxguard.conf，不改既有站点）"
  NGX_DIR="/etc/nginx/conf.d"
  [[ -d "$NGX_DIR" ]] || NGX_DIR="/etc/nginx/sites-enabled"
  [[ -d "$NGX_DIR" ]] || die "找不到 Nginx 配置目录"
  TARGET="$NGX_DIR/fxguard.conf"

  nginx -T > "/tmp/nginx-backup-$(date +%s).conf" 2>/dev/null || true

  cat > "$TARGET" <<EOF
# FxGuard —— 部署脚本生成，独立于同机其他站点
server {
    listen 80;
    server_name ${DOMAIN};

    client_max_body_size 4m;

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
EOF

  if nginx -t 2>/tmp/nginx-test.log; then
    systemctl reload nginx
    log "Nginx 校验通过并已 reload"
  else
    rm -f "$TARGET"
    die "Nginx 校验失败，已删除 ${TARGET} 且未 reload：
$(cat /tmp/nginx-test.log)"
  fi
fi

# ---------------------------------------------------------------- 6. 收尾
echo
log "完成"
if [[ -n "$DOMAIN" ]]; then
  URL="http://${DOMAIN}/login.html"
else
  URL="http://<公网IP>:${APP_PORT}/login.html"
fi
cat <<EOF

访问：${URL}
（外网访问需在云安全组放行对应端口）

只影响本服务的命令：
  systemctl status  ${SVC_NAME}
  systemctl restart ${SVC_NAME}
  journalctl -u ${SVC_NAME} -n 100 --no-pager

升级：重传 /tmp/fxguard-pkg.tar.gz 后重跑本脚本（幂等，不会动数据库其他库）。

注意：本脚本已默认写入 COOKIE_INSECURE=1 以便先用 HTTP 跑通。
     配好 HTTPS 后，请把 ${APP_DIR}/.env 里那一行删掉并 restart，
     否则会话 Cookie 不带 Secure。
EOF
