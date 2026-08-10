#!/usr/bin/env bash
#
# Proma Remote Host — Debian 安装脚本
#
# 安装路径: ~/.local/share/proma-remote-host/releases/<version>
# current symlink 原子切换；保留上一版本供 rollback。
#
# 用法:
#   sudo ./install-debian.sh <release-dir>
#
# release-dir 必须包含:
#   - dist/index.mjs         (bundled Node.js ESM)
#   - node_modules/          (production dependencies)
#   - node                    (bundled Node.js 22.19.x runtime, optional)
#   - manifest.json
#

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "用法: $0 <release-dir>"
  exit 1
fi

RELEASE_DIR="$(realpath "$1")"
if [ ! -f "$RELEASE_DIR/manifest.json" ]; then
  echo "错误: $RELEASE_DIR/manifest.json 不存在"
  exit 1
fi

VERSION="$(node -e "console.log(require('$RELEASE_DIR/manifest.json').version)")"
if [ -z "$VERSION" ]; then
  echo "错误: 无法从 manifest.json 读取版本"
  exit 1
fi

PKG_ROOT="${HOME}/.local/share/proma-remote-host"
RELEASES_DIR="${PKG_ROOT}/releases"
VERSION_DIR="${RELEASES_DIR}/${VERSION}"
CURRENT_LINK="${PKG_ROOT}/current"
DATA_DIR="${HOME}/.local/share/proma-remote-host/data"
CONFIG_DIR="${HOME}/.config/proma-remote-host"

echo "=== Proma Remote Host v${VERSION} ==="
echo "安装目录: ${VERSION_DIR}"

# Step 1: Verify manifest
echo "[1/6] 验证 manifest..."
MANIFEST_SHA="$(node -e "console.log(require('$RELEASE_DIR/manifest.json').files['dist/index.mjs'].sha256)")"
ACTUAL_SHA="$(sha256sum "$RELEASE_DIR/dist/index.mjs" | cut -d' ' -f1)"
if [ "$MANIFEST_SHA" != "$ACTUAL_SHA" ]; then
  echo "错误: dist/index.mjs SHA-256 不匹配"
  echo "  期望: $MANIFEST_SHA"
  echo "  实际: $ACTUAL_SHA"
  exit 1
fi
echo "  SHA-256 校验通过"

# Step 2: Create directories
echo "[2/6] 创建目录..."
mkdir -p "$RELEASES_DIR" "$DATA_DIR" "$CONFIG_DIR"
chmod 0700 "$DATA_DIR" "$CONFIG_DIR"

# Step 3: Copy release
echo "[3/6] 安装 v${VERSION}..."
if [ -d "$VERSION_DIR" ]; then
  echo "  版本已存在，覆盖..."
  rm -rf "$VERSION_DIR"
fi
cp -r "$RELEASE_DIR" "$VERSION_DIR"

# Step 4: Create system users (if root)
echo "[4/6] 配置系统用户..."
if [ "$(id -u)" -eq 0 ]; then
  # Control plane user
  if ! id -u proma-host >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin proma-host
  fi
  # Runtime executor users
  for runtime in pi claude codex; do
    if ! id -u "proma-${runtime}" >/dev/null 2>&1; then
      useradd --system --no-create-home --shell /usr/sbin/nologin "proma-${runtime}"
    fi
  done
  # Set ownership
  chown -R proma-host:proma-host "$VERSION_DIR"
  chown -R proma-host:proma-host "$DATA_DIR"
  chown -R proma-host:proma-host "$CONFIG_DIR"
else
  echo "  (非 root 用户，跳过系统用户创建)"
fi

# Step 5: Install systemd services
echo "[5/6] 安装 systemd services..."
if [ "$(id -u)" -eq 0 ]; then
  # Install service files
  if [ -f "$VERSION_DIR/resources/proma-remote-host.service" ]; then
    cp "$VERSION_DIR/resources/proma-remote-host.service" /etc/systemd/system/
    cp "$VERSION_DIR/resources/proma-runtime@.service" /etc/systemd/system/
    if [ -f "$VERSION_DIR/resources/tmpfiles.d/proma-remote-host.conf" ]; then
      cp "$VERSION_DIR/resources/tmpfiles.d/proma-remote-host.conf" /etc/tmpfiles.d/
      systemd-tmpfiles --create /etc/tmpfiles.d/proma-remote-host.conf
    fi
    systemctl daemon-reload
    echo "  systemd services 已安装"
  fi
else
  echo "  (非 root 用户，跳过 systemd 安装)"
  echo "  手动运行: cp resources/*.service /etc/systemd/system/ && systemctl daemon-reload"
fi

# Step 6: Atomic symlink switch
echo "[6/6] 切换 current symlink..."
ln -sfn "$VERSION_DIR" "$CURRENT_LINK"
echo "  current → v${VERSION}"

echo ""
echo "=== 安装完成 ==="
echo "版本: ${VERSION}"
echo "数据目录: ${DATA_DIR}"
echo "配置目录: ${CONFIG_DIR}"
echo ""
if [ "$(id -u)" -eq 0 ]; then
  echo "启动服务:"
  echo "  systemctl enable --now proma-remote-host"
  echo ""
  echo "配对 token:"
  echo "  sudo -u proma-host ${CURRENT_LINK}/dist/index.mjs pair --json"
else
  echo "生成配对 token:"
  echo "  node ${CURRENT_LINK}/dist/index.mjs pair --json"
fi
echo ""
echo "回滚到上一版本:"
echo "  ln -sfn ${RELEASES_DIR}/<prev-version> ${CURRENT_LINK}"
echo "  systemctl restart proma-remote-host"
