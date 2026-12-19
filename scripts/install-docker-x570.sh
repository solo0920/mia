#!/usr/bin/env bash
# MIA x570 開發主機 Docker CE + Compose plugin + NVIDIA Container Toolkit 安裝腳本
# 用法：sudo bash scripts/install-docker-x570.sh
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "需要 root 權限，請執行：sudo bash $0" >&2
  exit 1
fi

if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  echo "==> 作業系統：${PRETTY_NAME:-unknown}"
fi

ARCH="$(dpkg --print-architecture)"
CODENAME="${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}"
if [[ -z "$ARCH" || -z "$CODENAME" ]]; then
  echo "錯誤：無法判斷架構或 Ubuntu codename" >&2
  exit 1
fi
echo "==> 架構：${ARCH}，Ubuntu codename：${CODENAME}"

export DEBIAN_FRONTEND=noninteractive

echo "==> 移除可能衝突的 Ubuntu Docker 套件（若存在）"
for pkg in docker.io docker-doc docker-compose docker-compose-v2 podman-docker containerd runc; do
  apt-get remove -y "$pkg" >/dev/null 2>&1 || true
done

echo "==> 設定 Docker CE 官方 apt 來源（download.docker.com）"
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg
install -m 0755 -d /etc/apt/keyrings /etc/apt/sources.list.d
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
cat > /etc/apt/sources.list.d/docker.list <<EOF
deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${CODENAME} stable
EOF

echo "==> 安裝 Docker CE、CLI、containerd.io、Buildx 與 Compose plugin"
apt-get update
apt-get install -y --no-install-recommends \
  docker-ce \
  docker-ce-cli \
  containerd.io \
  docker-buildx-plugin \
  docker-compose-plugin

systemctl enable --now docker

echo "==> 安裝 NVIDIA Container Toolkit（NVIDIA 官方 apt 來源）"
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
  | gpg --dearmor --yes -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
  > /etc/apt/sources.list.d/nvidia-container-toolkit.list
apt-get update
apt-get install -y nvidia-container-toolkit

echo "==> 設定 Docker NVIDIA runtime 並重啟 Docker"
nvidia-ctk runtime configure --runtime=docker
systemctl restart docker

for _ in $(seq 1 30); do
  if docker info >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if ! docker info >/dev/null 2>&1; then
  echo "錯誤：Docker daemon 未啟動" >&2
  systemctl status docker --no-pager >&2 || true
  exit 1
fi

echo "==> 版本資訊"
dpkg-query -W -f='${Package} ${Version}\n' docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin 2>/dev/null || true
docker --version
docker compose version
nvidia-ctk --version

TARGET_USER="${SUDO_USER:-solo}"
if id "$TARGET_USER" >/dev/null 2>&1; then
  usermod -aG docker "$TARGET_USER"
  echo "已將 ${TARGET_USER} 加入 docker 群組；重新登入後可直接執行 docker，或先使用：sg docker -c 'docker ps'"
fi

if command -v nvidia-smi >/dev/null 2>&1; then
  echo "==> 驗證 Docker GPU（下載小型 CUDA base image 測試）"
  if docker run --rm --gpus all nvidia/cuda:12.1.1-base-ubuntu22.04 nvidia-smi -L; then
    echo "✅ Docker GPU 驗證成功"
  else
    echo "⚠️ Docker CE 已安裝，但 GPU 容器驗證失敗：請確認 NVIDIA 驅動與 nvidia-container-toolkit 設定（/etc/docker/daemon.json）。" >&2
    exit 1
  fi
else
  echo "⚠️ 找不到 nvidia-smi，略過 GPU 容器驗證。"
fi

echo "✅ 完成：Docker CE + Compose plugin + NVIDIA Container Toolkit 已安裝"
