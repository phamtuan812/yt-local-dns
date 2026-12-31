#!/usr/bin/env bash
# ==============================================================================
# YT-Local-DNS Linux VPS Installer (Ubuntu 20.04+/22.04+/24.04+, Debian 11+/12+)
# Installs Node.js 20 LTS, Python 3 + cryptography, generates isolated Root CA
# & iOS .mobileconfig profiles, configures UFW firewall, and runs systemd service.
#
# Usage:
#   sudo bash install-linux-vps.sh [--public-ip <IP>] [--admin-token <SECRET>]
# ==============================================================================
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "[FAIL] Please run as root (sudo bash install-linux-vps.sh ...)"
  exit 1
fi

REPO_URL="https://github.com/phamtuan812/yt-local-dns.git"
ROOT_DIR="/opt/yt-local-dns"
SERVICE_NAME="yt-local-dns"
PUBLIC_IP=""
ADMIN_TOKEN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-ip)
      PUBLIC_IP="${2:-}"
      shift 2
      ;;
    --admin-token)
      ADMIN_TOKEN="${2:-}"
      shift 2
      ;;
    *)
      echo "[WARN] Unknown argument: $1"
      shift
      ;;
  esac
done

echo "==== 1. Installing base dependencies (curl, git, python3, cryptography) ===="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git ca-certificates python3 python3-pip python3-cryptography >/dev/null

echo "==== 2. Installing Node.js 20 LTS ===="
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 18 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
echo "[ OK ] Node $(node -v) ready."

echo "==== 3. Cloning / Updating repo at ${ROOT_DIR} ===="
if [[ ! -d "${ROOT_DIR}/.git" ]]; then
  git clone "${REPO_URL}" "${ROOT_DIR}"
else
  git -C "${ROOT_DIR}" pull --ff-only
fi

echo "==== 4. Detecting Public IPv4 & Writing config.json ===="
if [[ -z "${PUBLIC_IP}" ]]; then
  for url in "https://api.ipify.org" "https://ifconfig.me/ip" "https://icanhazip.com"; do
    cand="$(curl -fsS --max-time 5 "${url}" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "${cand}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      PUBLIC_IP="${cand}"
      break
    fi
  done
fi
if [[ -z "${PUBLIC_IP}" ]]; then
  echo "[FAIL] Could not auto-detect public IPv4. Re-run with: --public-ip <YOUR_IP>"
  exit 1
fi

python3 - "${ROOT_DIR}" "${PUBLIC_IP}" "${ADMIN_TOKEN}" <<'PYEOF'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
pub_ip = sys.argv[2]
admin_tok = sys.argv[3]
cfg = json.loads((root / "config.example.json").read_text(encoding="utf-8"))
cfg["bindIp"] = "0.0.0.0"
cfg["publicIp"] = pub_ip
cfg["allowCellular"] = True
cfg["allowPublicRecursiveDns"] = False
cfg["portalAdminToken"] = admin_tok
(root / "config.json").write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
print(f"[ OK ] Wrote {root / 'config.json'} (publicIp={pub_ip}, adminProtected={bool(admin_tok)})")
PYEOF

echo "==== 5. Generating Root CA, Leaf TLS Cert & iOS .mobileconfig Profiles ===="
(cd "${ROOT_DIR}" && python3 gen_certs.py)

echo "==== 6. Freeing port 53 if systemd-resolved stub occupies it ===="
if ss -ulnp 2>/dev/null | grep -q ":53 .*systemd-resolve"; then
  mkdir -p /etc/systemd/resolved.conf.d
  cat >/etc/systemd/resolved.conf.d/99-yt-local-dns.conf <<'EOF'
[Resolve]
DNSStubListener=no
EOF
  systemctl restart systemd-resolved || true
  if [[ -L /etc/resolv.conf ]]; then
    ln -sf /run/systemd/resolve/resolv.conf /etc/resolv.conf || true
  fi
  echo "[ OK ] Disabled systemd-resolved stub listener on port 53."
fi

echo "==== 7. Configuring UFW Firewall (if installed) ===="
if command -v ufw >/dev/null 2>&1; then
  ufw allow 53/udp >/dev/null 2>&1 || true
  ufw allow 53/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw allow 853/tcp >/dev/null 2>&1 || true
  ufw allow 8088/tcp >/dev/null 2>&1 || true
  echo "[ OK ] UFW rules added for 53/udp, 53/tcp, 443/tcp, 853/tcp, 8088/tcp."
fi

echo "==== 8. Installing systemd service (${SERVICE_NAME}) ===="
NODE_BIN="$(command -v node)"
cat >"/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=YT-Local-DNS Split-DNS & YouTube Premium MITM Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${ROOT_DIR}
ExecStart=${NODE_BIN} ${ROOT_DIR}/server.js
Restart=always
RestartSec=3
LimitNOFILE=65535
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}" >/dev/null
systemctl restart "${SERVICE_NAME}"
sleep 2

if systemctl is-active --quiet "${SERVICE_NAME}"; then
  echo ""
  echo "========================================================="
  echo "[ OK ] ${SERVICE_NAME} is RUNNING!"
  echo "  Portal URL : http://${PUBLIC_IP}:8088"
  echo "  DoH / MITM : https://${PUBLIC_IP}:443"
  echo "  Logs       : journalctl -u ${SERVICE_NAME} -f"
  echo "  Status     : curl -s http://127.0.0.1:8088/status"
  echo "========================================================="
else
  echo "[FAIL] ${SERVICE_NAME} failed to start. Recent logs:"
  journalctl -u "${SERVICE_NAME}" -n 30 --no-pager
  exit 1
fi
