#!/usr/bin/env bash
# Punto 9: despliegue on-premise de AeroControl Ops en una VM Ubuntu Server 22.04/24.04.
# Uso (dentro de la VM, desde la carpeta del proyecto):  sudo bash deploy/setup-ubuntu.sh
# Instala Node.js 24 + MySQL 8, crea la base y un usuario propio, genera el certificado HTTPS
# y deja la app como servicio systemd en https://<IP-de-la-VM> (puerto 443, con redirección desde 80).
set -euo pipefail

APP_DIR=/opt/aerocontrol
APP_USER=aerocontrol
DB_NAME=aerocontrol_ops
DB_USER=aerocontrol_app
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ $EUID -ne 0 ]]; then
  echo "Ejecuta este script con sudo: sudo bash deploy/setup-ubuntu.sh" >&2
  exit 1
fi

VM_IP="$(hostname -I | awk '{print $1}')"
echo "==> Servidor on-premise en IP ${VM_IP}"

echo "==> 1/7 Paquetes del sistema"
apt-get update -y
apt-get install -y ca-certificates curl gnupg ufw rsync mysql-server

if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]]; then
  echo "==> 2/7 Node.js 24 LTS (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
else
  echo "==> 2/7 Node.js $(node -v) ya instalado"
fi

echo "==> 3/7 Base de datos MySQL y usuario de aplicación (sin root)"
systemctl enable --now mysql
if [[ -f "${APP_DIR}/.env" ]] && grep -q '^DB_PASSWORD=' "${APP_DIR}/.env"; then
  DB_PASS="$(grep '^DB_PASSWORD=' "${APP_DIR}/.env" | cut -d= -f2-)"
else
  DB_PASS="$(openssl rand -base64 24 | tr -d '/+=' | cut -c1-24)"
fi
mysql --protocol=socket -uroot <<SQL
CREATE DATABASE IF NOT EXISTS ${DB_NAME} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASS}';
ALTER USER '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASS}';
GRANT ALL PRIVILEGES ON ${DB_NAME}.* TO '${DB_USER}'@'localhost';
FLUSH PRIVILEGES;
SQL

echo "==> 4/7 Copia de la aplicación a ${APP_DIR}"
id -u "${APP_USER}" >/dev/null 2>&1 || useradd --system --home "${APP_DIR}" --shell /usr/sbin/nologin "${APP_USER}"
mkdir -p "${APP_DIR}"
rsync -a --delete --exclude node_modules --exclude .git --exclude certs --exclude .env --exclude docs "${SRC_DIR}/" "${APP_DIR}/"
cd "${APP_DIR}"
npm install --omit=dev --no-audit --no-fund

echo "==> 5/7 Variables de entorno de producción"
cat > "${APP_DIR}/.env" <<ENV
NODE_ENV=production
HOST=0.0.0.0
PORT=443
HTTP_REDIRECT_PORT=80
PUBLIC_HTTPS_PORT=443
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=${DB_USER}
DB_PASSWORD=${DB_PASS}
DB_NAME=${DB_NAME}
REQUIRE_ENCRYPTED_CREDENTIALS=1
HEADERS_TIMEOUT_MS=10000
REQUEST_TIMEOUT_MS=15000
ENV
chmod 600 "${APP_DIR}/.env"

echo "==> 6/7 Certificado TLS para ${VM_IP}"
node scripts/generate-cert.mjs --force "${VM_IP}" aerocontrol.local
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}"
chmod 600 "${APP_DIR}/certs/server.key"

echo "==> 7/7 Servicio systemd y firewall"
install -m 644 "${APP_DIR}/deploy/aerocontrol.service" /etc/systemd/system/aerocontrol.service
systemctl daemon-reload
systemctl enable --now aerocontrol
systemctl restart aerocontrol
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

sleep 3
if curl -ks -o /dev/null -w '%{http_code}' "https://127.0.0.1/" | grep -q 200; then
  echo ""
  echo "AeroControl Ops en producción: https://${VM_IP}"
  echo "Logs: sudo journalctl -u aerocontrol -f"
else
  echo "El servicio no respondió. Revisa: sudo journalctl -u aerocontrol -n 80" >&2
  exit 1
fi
