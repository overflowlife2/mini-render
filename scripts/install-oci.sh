#!/usr/bin/env bash
set -euo pipefail

# Mini-Render OCI (Ubuntu ARM64/AMD64 & Oracle Linux) One-Click Installer
# Usage: curl / clone repo and run: sudo bash scripts/install-oci.sh

echo "============================================================"
echo "  Mini-Render OCI Installer (ARM64 & AMD64)"
echo "============================================================"

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Please run as root (e.g. sudo bash scripts/install-oci.sh)"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

ARCH="$(uname -m)"
echo "[1/6] Detected architecture: ${ARCH}"

# Detect OS
OS_ID="unknown"
if [ -f /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  OS_ID="${ID:-unknown}"
fi
echo "[1/6] Detected OS: ${OS_ID} (${PRETTY_NAME:-unknown})"

# 2. Swap setup for low-RAM instances (e.g. OCI E2.1.Micro 1GB RAM)
TOTAL_MEM_KB="$(awk '/MemTotal/ {print $2}' /proc/meminfo)"
SWAP_TOTAL_KB="$(awk '/SwapTotal/ {print $2}' /proc/meminfo)"
if [ "${TOTAL_MEM_KB}" -le 2200000 ] && [ "${SWAP_TOTAL_KB}" -eq 0 ]; then
  echo "[2/6] Low RAM detected ($((TOTAL_MEM_KB / 1024)) MB) and no swap. Creating 2GB /swapfile..."
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  if ! grep -q '/swapfile' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  echo "[2/6] 2GB swap enabled."
else
  echo "[2/6] Memory/Swap check OK (RAM: $((TOTAL_MEM_KB / 1024)) MB, Swap: $((SWAP_TOTAL_KB / 1024)) MB)."
fi

# 3. Install Docker Engine + Compose v2 if missing
if ! command -v docker >/dev/null 2>&1; then
  echo "[3/6] Installing Docker Engine for ${ARCH}..."
  if [ "${OS_ID}" = "ubuntu" ] || [ "${OS_ID}" = "debian" ]; then
    apt-get update -y
    apt-get install -y ca-certificates curl gnupg lsb-release openssl
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/${OS_ID}/gpg" | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    chmod a+r /etc/apt/keyrings/docker.gpg
    DPKG_ARCH="$(dpkg --print-architecture)"
    echo \
      "deb [arch=${DPKG_ARCH} signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/${OS_ID} \
      ${VERSION_CODENAME:-$(lsb_release -cs)} stable" > /etc/apt/sources.list.d/docker.list
    apt-get update -y
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    systemctl enable --now docker
  elif [ "${OS_ID}" = "ol" ] || [ "${OS_ID}" = "rhel" ] || [ "${OS_ID}" = "rocky" ]; then
    dnf -y install dnf-plugins-core openssl
    dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo || true
    dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    systemctl enable --now docker
  else
    curl -fsSL https://get.docker.com | sh
    systemctl enable --now docker
  fi
else
  echo "[3/6] Docker already installed: $(docker --version)"
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "ERROR: Docker Compose v2 plugin is required ('docker compose'). Please install docker-compose-plugin."
  exit 1
fi

# 4. Open OCI OS-level firewall (Ubuntu iptables REJECT trap & Oracle Linux firewalld)
echo "[4/6] Configuring OS firewall for HTTP (80) and HTTPS/HTTP3 (443)..."
if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http
  firewall-cmd --permanent --add-service=https
  firewall-cmd --permanent --add-port=443/udp
  firewall-cmd --reload
  echo "[4/6] firewalld updated."
elif command -v iptables >/dev/null 2>&1; then
  # OCI Ubuntu images come with a REJECT all rule in /etc/iptables/rules.v4
  insert_before_reject() {
    local proto="$1"
    local port="$2"
    if ! iptables -C INPUT -p "${proto}" --dport "${port}" -m state --state NEW -j ACCEPT 2>/dev/null; then
      local reject_line
      reject_line="$(iptables -L INPUT --line-numbers -n | awk '/REJECT/ {print $1; exit}')"
      if [ -n "${reject_line}" ]; then
        iptables -I INPUT "${reject_line}" -p "${proto}" --dport "${port}" -m state --state NEW -j ACCEPT
      else
        iptables -A INPUT -p "${proto}" --dport "${port}" -m state --state NEW -j ACCEPT
      fi
    fi
  }
  insert_before_reject tcp 80
  insert_before_reject tcp 443
  insert_before_reject udp 443

  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save || true
  elif [ -d /etc/iptables ]; then
    iptables-save > /etc/iptables/rules.v4 || true
  fi
  echo "[4/6] iptables rules updated and persisted."
fi

# 5. Generate .env with secure random keys if not present
if [ ! -f "${REPO_ROOT}/.env" ]; then
  echo "[5/6] Generating .env with cryptographically random secrets..."
  cp "${REPO_ROOT}/.env.example" "${REPO_ROOT}/.env"
  GEN_MASTER_KEY="$(openssl rand -hex 32)"
  GEN_JWT_SECRET="$(openssl rand -hex 32)"
  GEN_SETUP_TOKEN="$(openssl rand -hex 24)"
  GEN_PG_PASS="$(openssl rand -hex 18)"
  GEN_REDIS_PASS="$(openssl rand -hex 18)"

  sed -i "s|^MASTER_KEY=.*|MASTER_KEY=${GEN_MASTER_KEY}|" "${REPO_ROOT}/.env"
  sed -i "s|^JWT_SECRET=.*|JWT_SECRET=${GEN_JWT_SECRET}|" "${REPO_ROOT}/.env"
  sed -i "s|^SETUP_TOKEN=.*|SETUP_TOKEN=${GEN_SETUP_TOKEN}|" "${REPO_ROOT}/.env"
  sed -i "s|^PG_ADMIN_PASSWORD=.*|PG_ADMIN_PASSWORD=${GEN_PG_PASS}|" "${REPO_ROOT}/.env"
  sed -i "s|^REDIS_PASSWORD=.*|REDIS_PASSWORD=${GEN_REDIS_PASS}|" "${REPO_ROOT}/.env"
  chmod 600 "${REPO_ROOT}/.env"
  echo "[5/6] .env created."
else
  echo "[5/6] Existing .env found, keeping current secrets."
  if grep -qE '^CADDY_ADMIN_URL=http://caddy:2019/?$' "${REPO_ROOT}/.env"; then
    echo "[5/6] Migrating legacy CADDY_ADMIN_URL to unix:///var/run/caddy/admin.sock in .env..."
    sed -i "s|^CADDY_ADMIN_URL=http://caddy:2019/\?$|CADDY_ADMIN_URL=unix:///var/run/caddy/admin.sock|" "${REPO_ROOT}/.env"
  fi
fi

mkdir -p "${REPO_ROOT}/data"

# 6. Build and launch stack
echo "[6/6] Building and starting Mini-Render stack (ARM64/AMD64)..."
docker compose up -d --build

PUBLIC_IP="$(curl -fsS --max-time 5 https://api.ipify.org || echo '<YOUR_OCI_PUBLIC_IP>')"

cat <<EOF

============================================================
  Mini-Render is running!
============================================================
  1. Open an SSH tunnel BEFORE opening TCP 80/443 in OCI VCN:
       ssh -L 3000:127.0.0.1:3000 ubuntu@${PUBLIC_IP}
     Then open http://127.0.0.1:3000/ in your local browser.

  2. Retrieve the one-time Setup Token on the server:
       docker compose -f ${REPO_ROOT}/docker-compose.yml exec -T mini-render node -e 'const fs=require("fs");const v=(process.env.SETUP_TOKEN||"").trim();console.log(v&&!v.startsWith("change-me-")?v:fs.readFileSync("/data/setup-token","utf8").trim())'

  3. AFTER creating the initial admin account, open Ingress Rules
     in OCI Console -> VCN -> Security Lists for:
       TCP 80, TCP 443, and UDP 443 from 0.0.0.0/0.
============================================================
EOF
