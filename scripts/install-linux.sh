#!/usr/bin/env bash
# =============================================================================
# Mobius IDE — Linux One-Line Fast Installer & Auto-Updater
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/2441630833/Mobius/main/scripts/install-linux.sh | bash
#
# Flags / Options:
#   curl -fsSL .../install-linux.sh | bash -s -- --force   # Force re-download & reinstall
#   MOBIUS_FORCE=1 curl -fsSL .../install-linux.sh | bash  # Force via environment variable
# =============================================================================

set -e

REPO="2441630833/Mobius"
APP_NAME="mobius"

GREEN='\033[0;32m'
CYAN='\033[0;36m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'

FORCE=false
CHECK_ONLY=false
DOWNLOAD_ONLY=false
DOWNLOAD_DIR="${MOBIUS_DOWNLOAD_DIR:-}"
DIRECT_URL="${MOBIUS_DIRECT_URL:-}"
RESUME_CACHE_DIR="${MOBIUS_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/mobius/install}"

while [ "$#" -gt 0 ]; do
    case "$1" in
        --force|-f)
            FORCE=true
            ;;
        --check)
            CHECK_ONLY=true
            ;;
        --download-only)
            DOWNLOAD_ONLY=true
            ;;
        --download-dir)
            shift
            DOWNLOAD_DIR="${1:-}"
            ;;
        --download-dir=*)
            DOWNLOAD_DIR="${1#*=}"
            ;;
        --direct-url)
            shift
            DIRECT_URL="${1:-}"
            ;;
        --direct-url=*)
            DIRECT_URL="${1#*=}"
            ;;
    esac
    shift
done

if [ "${MOBIUS_FORCE:-0}" = "1" ]; then
    FORCE=true
fi
if [ "${MOBIUS_CHECK:-0}" = "1" ]; then
    CHECK_ONLY=true
fi
if [ "${MOBIUS_DOWNLOAD_ONLY:-0}" = "1" ]; then
    DOWNLOAD_ONLY=true
fi

file_size_bytes() {
    local f="$1"
    if [ ! -f "$f" ]; then
        echo 0
        return
    fi
    wc -c < "$f" | tr -d '[:space:]'
}

compute_sha256() {
    local f="$1"
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$f" | awk '{print tolower($1)}'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$f" | awk '{print tolower($1)}'
    elif command -v openssl >/dev/null 2>&1; then
        openssl dgst -sha256 "$f" | awk '{print tolower($NF)}'
    elif command -v python3 >/dev/null 2>&1; then
        python3 -c 'import hashlib,sys; h=hashlib.sha256(); f=open(sys.argv[1],"rb"); [h.update(c) for c in iter(lambda:f.read(65536),b"")]; print(h.hexdigest().lower())' "$f"
    elif command -v node >/dev/null 2>&1; then
        node -e 'const fs=require("fs"),c=require("crypto"),h=c.createHash("sha256");fs.createReadStream(process.argv[1]).on("data",d=>h.update(d)).on("end",()=>console.log(h.digest("hex").toLowerCase()));' "$f"
    else
        echo ""
    fi
}

verify_downloaded_file() {
    local file="$1"
    local expected_sha="$2"
    local expected_size="$3"

    if [ ! -s "$file" ]; then
        return 1
    fi

    if [ -n "$expected_size" ] && [ "$expected_size" -gt 0 ] 2>/dev/null; then
        local actual_size
        actual_size=$(file_size_bytes "$file")
        if [ "$actual_size" != "$expected_size" ]; then
            echo -e "${YELLOW}!${NC} Size mismatch: got ${actual_size} bytes, expected ${expected_size} bytes" >&2
            return 1
        fi
    fi

    if [ -n "$expected_sha" ]; then
        local actual_sha
        actual_sha=$(compute_sha256 "$file")
        if [ -z "$actual_sha" ]; then
            echo -e "${YELLOW}!${NC} No sha256 tool available; skipping SHA-256 verification" >&2
        elif [ "$actual_sha" != "$(echo "$expected_sha" | tr '[:upper:]' '[:lower:]')" ]; then
            echo -e "${YELLOW}!${NC} SHA-256 mismatch: got ${actual_sha}, expected ${expected_sha}" >&2
            return 1
        fi
    fi

    return 0
}

lookup_asset_field() {
    local asset_name="$1"
    local field="$2"
    if [ -z "${LATEST_RELEASE_JSON:-}" ] || [ -z "$asset_name" ]; then
        return 0
    fi
    if command -v python3 >/dev/null 2>&1; then
        printf '%s' "$LATEST_RELEASE_JSON" | python3 -c '
import json, sys
name, field = sys.argv[1], sys.argv[2]
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for asset in data.get("assets") or []:
    if asset.get("name") == name:
        val = asset.get(field)
        if isinstance(val, str) and val.startswith("sha256:"):
            val = val[len("sha256:"):]
        if val is not None:
            print(val)
        break
' "$asset_name" "$field" 2>/dev/null || true
    elif command -v node >/dev/null 2>&1; then
        printf '%s' "$LATEST_RELEASE_JSON" | node -e '
const fs = require("fs");
const [name, field] = process.argv.slice(1);
try {
    const data = JSON.parse(fs.readFileSync(0, "utf8"));
    const asset = (data.assets || []).find(a => a && a.name === name);
    if (asset && asset[field] != null) {
        let val = String(asset[field]);
        if (val.startsWith("sha256:")) val = val.slice(7);
        console.log(val);
    }
} catch {}
' "$asset_name" "$field" 2>/dev/null || true
    fi
}

download_single_url() {
    local url="$1"
    local part_file="$2"
    local expected_sha="$3"
    local expected_size="$4"
    local max_attempts="${MOBIUS_DOWNLOAD_RETRIES:-6}"
    local speed_time="${MOBIUS_SPEED_TIME:-20}"
    local speed_limit="${MOBIUS_SPEED_LIMIT:-4096}"
    local attempt=1
    local use_http11=false

    while [ "$attempt" -le "$max_attempts" ]; do
        local cur_size
        cur_size=$(file_size_bytes "$part_file")
        if [ -n "$expected_size" ] && [ "$expected_size" -gt 0 ] 2>/dev/null && [ "$cur_size" -eq "$expected_size" ]; then
            if verify_downloaded_file "$part_file" "$expected_sha" "$expected_size"; then
                return 0
            fi
            rm -f "$part_file"
            cur_size=0
        fi

        if [ "$attempt" -gt 1 ]; then
            local wait_sec=$((attempt <= 4 ? attempt * 2 : 8))
            echo -e "${YELLOW}!${NC} Retry ${attempt}/${max_attempts} (resuming at ${cur_size} bytes) in ${wait_sec}s..."
            sleep "$wait_sec"
        fi

        local curl_args=(
            -# -f -L
            --connect-timeout 15
            --speed-time "$speed_time"
            --speed-limit "$speed_limit"
            -C -
            -o "$part_file"
        )
        if [ "$use_http11" = true ]; then
            curl_args+=(--http1.1)
        fi

        local rc=0
        curl "${curl_args[@]}" "$url" || rc=$?

        if [ "$rc" -eq 0 ]; then
            if verify_downloaded_file "$part_file" "$expected_sha" "$expected_size"; then
                return 0
            fi
            echo -e "${YELLOW}!${NC} Downloaded file failed verification; discarding partial file."
            rm -f "$part_file"
            return 1
        fi

        # If server returned 416 or partial file overshot expected size, reset partial file.
        if [ "$rc" -eq 33 ] || { [ -n "$expected_size" ] && [ "$expected_size" -gt 0 ] 2>/dev/null && [ "$(file_size_bytes "$part_file")" -gt "$expected_size" ]; }; then
            rm -f "$part_file"
        fi

        # Switch to HTTP/1.1 after any transfer error (curl 56/92/18/28 often come from HTTP/2 stream resets).
        if [ "$rc" -eq 56 ] || [ "$rc" -eq 92 ] || [ "$rc" -eq 18 ] || [ "$rc" -eq 28 ] || [ "$rc" -eq 35 ]; then
            use_http11=true
        fi

        attempt=$((attempt + 1))
    done

    return 1
}

download_asset() {
    local primary_url="$1"
    local dest_file="$2"
    local expected_sha="$3"
    local expected_size="$4"
    local asset_name="${primary_url##*/}"
    local part_file="${dest_file}.part"

    if [ ! -f "$part_file" ] && [ -f "$RESUME_CACHE_DIR/$asset_name.part" ]; then
        mv -f "$RESUME_CACHE_DIR/$asset_name.part" "$part_file" 2>/dev/null || true
    fi

    local urls=()
    if [ -n "${MOBIUS_GITHUB_MIRROR:-}" ]; then
        local m="${MOBIUS_GITHUB_MIRROR%/}"
        urls+=("${m}/${primary_url}")
    fi
    urls+=("$primary_url")

    # Only fall back to community GitHub mirrors when a SHA-256 digest is available
    # to cryptographically verify the downloaded artifact.
    if [ -n "$expected_sha" ] && [ "${MOBIUS_NO_MIRROR:-0}" != "1" ]; then
        case "$primary_url" in
            https://github.com/*)
                local default_mirrors="${MOBIUS_FALLBACK_MIRRORS:-https://ghfast.top https://gh-proxy.com}"
                for m in $default_mirrors; do
                    m="${m%/}"
                    if [ "$m" != "${MOBIUS_GITHUB_MIRROR:-}" ]; then
                        urls+=("${m}/${primary_url}")
                    fi
                done
                ;;
        esac
    fi

    for candidate in "${urls[@]}"; do
        if [ "$candidate" != "$primary_url" ]; then
            echo -e "${CYAN}→${NC} Trying mirror: $candidate"
        fi
        if download_single_url "$candidate" "$part_file" "$expected_sha" "$expected_size"; then
            mv -f "$part_file" "$dest_file"
            rm -f "$RESUME_CACHE_DIR/$asset_name.part" 2>/dev/null || true
            return 0
        fi
    done

    return 1
}

echo -e "\n${CYAN}${BOLD}=== Mobius: Linux Fast Installer & Auto-Updater ===${NC}\n"

# 1. Detect Architecture
ARCH="$(uname -m)"
case "$ARCH" in
    x86_64|amd64)
        LINUX_ARCH="amd64"
        TAR_ARCH="x64"
        ARCH_DESC="x86_64 (amd64 / x64)"
        ;;
    aarch64|arm64)
        LINUX_ARCH="arm64"
        TAR_ARCH="arm64"
        ARCH_DESC="AArch64 (arm64)"
        ;;
    *)
        echo -e "${RED}[ERROR] Unsupported architecture: $ARCH. Mobius supports x86_64 and arm64.${NC}"
        exit 1
        ;;
esac

# 2. Determine Package Format
IS_DEB=false
if command -v dpkg >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    IS_DEB=true
    DPKG_ARCH=$(dpkg --print-architecture 2>/dev/null || true)
    if [ "$DPKG_ARCH" = "arm64" ] || [ "$DPKG_ARCH" = "aarch64" ]; then
        LINUX_ARCH="arm64"
        TAR_ARCH="arm64"
        ARCH_DESC="AArch64 (arm64)"
    elif [ "$DPKG_ARCH" = "amd64" ] || [ "$DPKG_ARCH" = "x86_64" ]; then
        LINUX_ARCH="amd64"
        TAR_ARCH="x64"
        ARCH_DESC="x86_64 (amd64 / x64)"
    fi
    echo -e "${GREEN}✓${NC} Detected Debian/Ubuntu system (.deb, arch: ${BOLD}${LINUX_ARCH}${NC})"
else
    echo -e "${GREEN}✓${NC} Detected architecture: ${ARCH_DESC}"
fi

# 3. Detect Existing Installation
IS_INSTALLED=false
INSTALLED_VER=""
INSTALLED_TAG=""

if command -v mobius >/dev/null 2>&1; then
    IS_INSTALLED=true
    INSTALLED_VER=$(mobius --version 2>/dev/null | head -n 1 || true)
fi

INSTALLED_ROOT=""
if [ -f "/opt/mobius/.mobius-installed-tag" ]; then
    INSTALLED_ROOT="/opt/mobius"
    INSTALLED_TAG=$(cat "/opt/mobius/.mobius-installed-tag" 2>/dev/null | tr -d '[:space:]' || true)
elif [ -f "/usr/share/mobius/.mobius-installed-tag" ]; then
    INSTALLED_ROOT="/usr/share/mobius"
    INSTALLED_TAG=$(cat "/usr/share/mobius/.mobius-installed-tag" 2>/dev/null | tr -d '[:space:]' || true)
elif [ -d "/usr/share/mobius" ]; then
    INSTALLED_ROOT="/usr/share/mobius"
elif [ -d "/opt/mobius" ]; then
    INSTALLED_ROOT="/opt/mobius"
fi

valid_linux_install() {
    local root="$1"
    [ -n "$root" ] && [ -f "$root/resources/app/package.json" ] && [ -f "$root/resources/app/out/main.js" ]
}

if [ "$IS_INSTALLED" = true ]; then
    echo -e "${GREEN}✓${NC} Detected local installation: $(command -v mobius)"
    echo -e "  - Current Version: ${INSTALLED_VER:-Installed} ${INSTALLED_TAG:+[$INSTALLED_TAG]}"
fi

# 4. Fetch Latest Release Information
LATEST_RELEASE_JSON=""
LATEST_TAG="${MOBIUS_RELEASE_TAG:-}"
DOWNLOAD_URL=""

if [ -n "$DIRECT_URL" ]; then
    DOWNLOAD_URL="$DIRECT_URL"
    LATEST_TAG="${LATEST_TAG:-custom}"
    FORCE=true
else
    echo -e "${CYAN}→${NC} Fetching release information from GitHub..."

    # Step 4a: Retrieve latest release metadata from GitHub API or HTTP redirect
    if command -v curl >/dev/null 2>&1; then
        # First try latest release endpoint
        API_RESPONSE=$(curl -fsSL --connect-timeout 10 --max-time 20 -H "User-Agent: Mobius-Installer-Linux" "https://api.github.com/repos/${REPO}/releases/latest" 2>/dev/null || true)
        if echo "$API_RESPONSE" | grep -q '"tag_name"'; then
            LATEST_RELEASE_JSON="$API_RESPONSE"
            LATEST_TAG=$(echo "$API_RESPONSE" | grep -o '"tag_name": *"[^"]*"' | head -n 1 | cut -d'"' -f4 || true)
        fi
    fi

    # Fallback: resolve release tag via HTTP redirect header if API is rate-limited or fails
    if [ -z "$LATEST_TAG" ]; then
        REDIRECT_LOC=$(curl -sSI --connect-timeout 10 --max-time 20 "https://github.com/${REPO}/releases/latest" 2>/dev/null | grep -i "^location:" | head -n 1 | tr -d '\r\n' || true)
        if [ -n "$REDIRECT_LOC" ]; then
            LATEST_TAG=$(echo "$REDIRECT_LOC" | sed -e 's/.*tag\///' | tr -d ' /')
        fi
    fi

    if [ -z "$LATEST_TAG" ]; then
        LATEST_TAG="v1.0.6"
    fi

    # Step 4b: Find asset URL for the target architecture
    # Priority 1: Match from latest release JSON
    if [ -n "$LATEST_RELEASE_JSON" ]; then
        if [ "$IS_DEB" = true ]; then
            DOWNLOAD_URL=$(echo "$LATEST_RELEASE_JSON" | grep -o "https://[^\"]*${LINUX_ARCH}\.deb" | head -n 1 || true)
        else
            DOWNLOAD_URL=$(echo "$LATEST_RELEASE_JSON" | grep -o "https://[^\"]*linux-${TAR_ARCH}\.tar\.gz" | head -n 1 || true)
        fi
    fi

    # Priority 2: Probe direct asset URL for LATEST_TAG if not obtained via API
    if [ -z "$DOWNLOAD_URL" ]; then
        if [ "$IS_DEB" = true ]; then
            CANDIDATE_URL="https://github.com/${REPO}/releases/download/${LATEST_TAG}/mobius_1.126.0_${LINUX_ARCH}.deb"
        else
            CANDIDATE_URL="https://github.com/${REPO}/releases/download/${LATEST_TAG}/mobius-1.126.0-linux-${TAR_ARCH}.tar.gz"
        fi
        HTTP_CODE=$(curl -s --connect-timeout 10 --max-time 20 -o /dev/null -w "%{http_code}" -I -L "$CANDIDATE_URL" 2>/dev/null || true)
        if [ "$HTTP_CODE" = "200" ]; then
            DOWNLOAD_URL="$CANDIDATE_URL"
        fi
    fi

    # Priority 3: Fallback query across all recent releases to locate the newest release containing this arch
    if [ -z "$DOWNLOAD_URL" ]; then
        ALL_RELEASES=$(curl -fsSL --connect-timeout 10 --max-time 20 -H "User-Agent: Mobius-Installer-Linux" "https://api.github.com/repos/${REPO}/releases" 2>/dev/null || true)
        if [ -n "$ALL_RELEASES" ]; then
            if [ "$IS_DEB" = true ]; then
                DOWNLOAD_URL=$(echo "$ALL_RELEASES" | grep -o "https://[^\"]*${LINUX_ARCH}\.deb" | head -n 1 || true)
            else
                DOWNLOAD_URL=$(echo "$ALL_RELEASES" | grep -o "https://[^\"]*linux-${TAR_ARCH}\.tar\.gz" | head -n 1 || true)
            fi
            if [ -n "$DOWNLOAD_URL" ]; then
                RELEASE_TAG_FROM_URL=$(echo "$DOWNLOAD_URL" | grep -o 'releases/download/[^/]*' | cut -d'/' -f3 || true)
                if [ -n "$RELEASE_TAG_FROM_URL" ]; then
                    LATEST_TAG="$RELEASE_TAG_FROM_URL"
                fi
            fi
        fi
    fi
fi

# Step 4c: Strict Architecture Safety Check (NEVER cross-install or mismatch)
if [ -z "$DOWNLOAD_URL" ]; then
    echo -e "\n${RED}${BOLD}[错误] 未能找到适用于 ${LINUX_ARCH} (${TAR_ARCH}) 架构的安装包！${NC}"
    echo -e "当前系统检测架构: ${YELLOW}${LINUX_ARCH} (${TAR_ARCH})${NC}"
    echo -e "GitHub 最新发布版本: ${CYAN}${LATEST_TAG}${NC}"
    echo -e "原因说明: GitHub Release 尚未包含针对 ${BOLD}${LINUX_ARCH}${NC} 架构的构建文件。"
    echo -e "请查看 GitHub Releases 页面: ${CYAN}https://github.com/${REPO}/releases${NC}"
    echo -e "待 GitHub Action 编译完成后即可重新执行本脚本一键安装。"
    exit 1
fi

echo -e "${GREEN}✓${NC} Remote Release: ${BOLD}${LATEST_TAG}${NC}"
echo -e "${CYAN}→${NC} Download URL: $DOWNLOAD_URL"

# 5. Check If Already Up to Date
NEEDS_UPDATE=false
if [ "$IS_INSTALLED" = false ]; then
    NEEDS_UPDATE=true
elif [ "$FORCE" = true ]; then
    NEEDS_UPDATE=true
elif ! valid_linux_install "$INSTALLED_ROOT"; then
    echo -e "${YELLOW}!${NC} Local Mobius installation is missing core runtime files (resources/app/out/main.js); repairing..."
    NEEDS_UPDATE=true
else
    if [ -n "$INSTALLED_TAG" ] && [ "$INSTALLED_TAG" = "$LATEST_TAG" ]; then
        NEEDS_UPDATE=false
    else
        NEEDS_UPDATE=true
    fi
fi

if [ "$CHECK_ONLY" = true ]; then
    if [ "$NEEDS_UPDATE" = true ]; then
        echo -e "\n${YELLOW}[Update Available] Latest: ${LATEST_TAG}${NC}"
    else
        echo -e "\n${GREEN}[Up to Date] Mobius is already up to date (${LATEST_TAG}).${NC}"
    fi
    exit 0
fi

if [ "$NEEDS_UPDATE" = false ]; then
    echo -e "\n${GREEN}${BOLD}✓ 本地 Mobius 已是最新版本 (${LATEST_TAG})！无需重复下载。${NC}"
    echo -e "  - 启动命令: ${CYAN}mobius${NC}"
    echo -e "  - 若需强制重新下载安装/修复，可运行:"
    echo -e "    ${YELLOW}curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install-linux.sh | bash -s -- --force${NC}\n"
    exit 0
fi

# 6. Download (resumable, retried, checksum-verified) BEFORE touching the running app
if [ "$IS_INSTALLED" = true ]; then
    echo -e "\n${CYAN}=== 正在准备同步更新 Mobius ===${NC}"
    echo -e "准备从 ${INSTALLED_VER:-已安装} (${INSTALLED_TAG:-未知}) 升级至最新版本 ${BOLD}${LATEST_TAG}${NC}..."
fi

if [ -n "$DOWNLOAD_DIR" ]; then
    mkdir -p "$DOWNLOAD_DIR"
    TEMP_DIR="$(cd "$DOWNLOAD_DIR" && pwd)"
else
    TEMP_DIR="$(mktemp -d -t mobius-install-XXXXXX)"
    trap 'rm -rf "$TEMP_DIR"' EXIT
fi

if [ "$IS_DEB" = true ]; then
    DEST_FILE="$TEMP_DIR/mobius.deb"
else
    DEST_FILE="$TEMP_DIR/mobius.tar.gz"
fi

ASSET_NAME="${DOWNLOAD_URL##*/}"
EXPECTED_SHA256="${MOBIUS_EXPECTED_SHA256:-}"
EXPECTED_SIZE="${MOBIUS_EXPECTED_SIZE:-}"
if [ -z "$EXPECTED_SHA256" ]; then
    EXPECTED_SHA256=$(lookup_asset_field "$ASSET_NAME" digest)
fi
if [ -z "$EXPECTED_SIZE" ]; then
    EXPECTED_SIZE=$(lookup_asset_field "$ASSET_NAME" size)
fi

echo -e "\n${CYAN}→${NC} Downloading package (${LATEST_TAG}): $DOWNLOAD_URL"
if [ -n "$EXPECTED_SHA256" ]; then
    echo -e "  - SHA-256: ${EXPECTED_SHA256}"
fi
if ! download_asset "$DOWNLOAD_URL" "$DEST_FILE" "$EXPECTED_SHA256" "$EXPECTED_SIZE"; then
    echo -e "\n${RED}${BOLD}[错误] 安装包下载失败（网络连接被中断或速度过慢）。已安装的 Mobius 未被改动。${NC}"
    echo -e "可以直接重新运行本命令，已下载的部分会自动续传；或指定 GitHub 加速镜像后重试："
    echo -e "    ${YELLOW}curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install-linux.sh | MOBIUS_GITHUB_MIRROR=https://ghfast.top/ bash${NC}"
    echo -e "也可手动下载 ${CYAN}${DOWNLOAD_URL}${NC} 后执行: ${YELLOW}sudo apt install ./${ASSET_NAME}${NC}"
    # Keep the partial file for resume on the next run.
    if [ -z "$DOWNLOAD_DIR" ] && [ -f "$DEST_FILE.part" ]; then
        mkdir -p "$RESUME_CACHE_DIR" 2>/dev/null && mv -f "$DEST_FILE.part" "$RESUME_CACHE_DIR/$ASSET_NAME.part" 2>/dev/null || true
    fi
    exit 1
fi

if [ "$IS_DEB" = true ]; then
    if command -v dpkg-deb >/dev/null 2>&1 && ! dpkg-deb --info "$DEST_FILE" >/dev/null 2>&1; then
        echo -e "${RED}[错误] 下载的 .deb 文件已损坏，已取消安装。请重新运行本命令。${NC}"
        rm -f "$DEST_FILE"
        exit 1
    fi
else
    if ! tar -tzf "$DEST_FILE" >/dev/null 2>&1; then
        echo -e "${RED}[错误] 下载的 tar.gz 文件已损坏，已取消安装。请重新运行本命令。${NC}"
        rm -f "$DEST_FILE"
        exit 1
    fi
fi
echo -e "${GREEN}✓${NC} Package downloaded and verified: $DEST_FILE"

if [ "$DOWNLOAD_ONLY" = true ]; then
    echo -e "${GREEN}[Download-only] Skipping installation.${NC}"
    exit 0
fi

# 7. Install. dpkg replaces files of a running program safely (unlink + rename),
# so the .deb path never kills Mobius — killing it would also kill this script
# when the update is started from Mobius' integrated terminal.
NEEDS_RESTART=false
if [ "$IS_INSTALLED" = true ] && pgrep -x "mobius" >/dev/null 2>&1; then
    NEEDS_RESTART=true
fi

if [ "$IS_DEB" = true ]; then
    echo -e "${CYAN}→${NC} Installing via apt / dpkg..."
    if [ "$EUID" -ne 0 ]; then SUDO="sudo"; else SUDO=""; fi
    if ! $SUDO apt-get install -y --allow-downgrades "$DEST_FILE"; then
        echo -e "${YELLOW}!${NC} apt-get install failed, falling back to dpkg -i + apt-get install -f"
        if ! { $SUDO dpkg -i "$DEST_FILE" || $SUDO apt-get install -f -y; }; then
            echo -e "${RED}[错误] 安装 .deb 失败，请检查上方 apt/dpkg 输出。${NC}"
            exit 1
        fi
    fi
    INSTALLED_PKG_VER=$(dpkg-query -W -f='${Status} ${Version}' mobius 2>/dev/null || true)
    case "$INSTALLED_PKG_VER" in
        "install ok installed"*) ;;
        *)
            echo -e "${RED}[错误] dpkg 未将 mobius 标记为已安装 (${INSTALLED_PKG_VER:-unknown})。${NC}"
            exit 1
            ;;
    esac
    if ! valid_linux_install "/usr/share/mobius"; then
        echo -e "${RED}[错误] 安装后缺少核心文件 /usr/share/mobius/resources/app/out/main.js，请重新运行本命令修复。${NC}"
        exit 1
    fi
    echo "$LATEST_TAG" | $SUDO tee "/usr/share/mobius/.mobius-installed-tag" >/dev/null 2>&1 || true
else
    if [ "$NEEDS_RESTART" = true ] && [ "${TERM_PROGRAM:-}" != "vscode" ]; then
        echo -e "${YELLOW}!${NC} 检测到 Mobius 正在运行，正在关闭以防止文件锁定..."
        killall "mobius" 2>/dev/null || true
        sleep 1
        NEEDS_RESTART=false
    fi
    INSTALL_DIR="/opt/mobius"
    STAGE_EXTRACT_DIR="${INSTALL_DIR}.staging.$$"
    BACKUP_DIR="${INSTALL_DIR}.backup.$$"
    if [ "$EUID" -ne 0 ]; then SUDO="sudo"; else SUDO=""; fi
    echo -e "${CYAN}→${NC} Extracting to staging directory before atomic swap into ${INSTALL_DIR}..."
    $SUDO rm -rf "$STAGE_EXTRACT_DIR" "$BACKUP_DIR"
    $SUDO mkdir -p "$STAGE_EXTRACT_DIR"
    $SUDO tar -xzf "$DEST_FILE" -C "$STAGE_EXTRACT_DIR" --strip-components=1
    if ! valid_linux_install "$STAGE_EXTRACT_DIR"; then
        $SUDO rm -rf "$STAGE_EXTRACT_DIR"
        echo -e "${RED}[错误] 解压后的安装包缺少核心文件 resources/app/out/main.js，已中止安装并保留原版本。${NC}"
        exit 1
    fi
    if [ -d "$INSTALL_DIR" ]; then
        $SUDO mv "$INSTALL_DIR" "$BACKUP_DIR"
    fi
    if ! $SUDO mv "$STAGE_EXTRACT_DIR" "$INSTALL_DIR"; then
        if [ -d "$BACKUP_DIR" ] && [ ! -e "$INSTALL_DIR" ]; then
            $SUDO mv "$BACKUP_DIR" "$INSTALL_DIR" || true
        fi
        $SUDO rm -rf "$STAGE_EXTRACT_DIR"
        echo -e "${RED}[错误] 切换新版本目录失败，已回滚原安装。${NC}"
        exit 1
    fi
    $SUDO rm -rf "$BACKUP_DIR"
    $SUDO ln -sf "$INSTALL_DIR/bin/mobius" /usr/local/bin/mobius
    echo "$LATEST_TAG" | $SUDO tee "$INSTALL_DIR/.mobius-installed-tag" >/dev/null 2>&1 || true

    # Ensure desktop file exists for tarball
    if [ ! -f /usr/share/applications/mobius.desktop ]; then
        DESKTOP_CONTENT="[Desktop Entry]\nName=Mobius\nComment=Mobius Agentic Development Environment\nExec=/usr/local/bin/mobius %F\nIcon=mobius\nType=Application\nStartupNotify=true\nStartupWMClass=mobius\nCategories=Development;IDE;\nMimeType=text/plain;inode/directory;"
        if [ "$EUID" -ne 0 ]; then
            echo -e "$DESKTOP_CONTENT" | sudo tee /usr/share/applications/mobius.desktop >/dev/null 2>&1 || true
        else
            echo -e "$DESKTOP_CONTENT" | tee /usr/share/applications/mobius.desktop >/dev/null 2>&1 || true
        fi
    fi
fi

# 7. Setup Desktop Shortcut if Desktop directory exists
COPIED_TO_DESKTOP=""
TARGET_USER="${SUDO_USER:-$USER}"
if [ -n "$TARGET_USER" ]; then
    TARGET_HOME=$(getent passwd "$TARGET_USER" 2>/dev/null | cut -d: -f6)
fi
TARGET_HOME="${TARGET_HOME:-$HOME}"

DESKTOP_DIR=""
for candidate in "$TARGET_HOME/Desktop" "$TARGET_HOME/桌面"; do
    if [ -d "$candidate" ]; then
        DESKTOP_DIR="$candidate"
        break
    fi
done

if [ -n "$DESKTOP_DIR" ] && [ -f "/usr/share/applications/mobius.desktop" ]; then
    DESKTOP_FILE="$DESKTOP_DIR/mobius.desktop"
    if [ "$EUID" -ne 0 ]; then
        cp -f "/usr/share/applications/mobius.desktop" "$DESKTOP_FILE" 2>/dev/null || true
        chmod +x "$DESKTOP_FILE" 2>/dev/null || true
        if command -v gio >/dev/null 2>&1; then
            gio set "$DESKTOP_FILE" metadata::trusted true 2>/dev/null || true
        fi
    else
        cp -f "/usr/share/applications/mobius.desktop" "$DESKTOP_FILE" 2>/dev/null || true
        chmod +x "$DESKTOP_FILE" 2>/dev/null || true
        if [ -n "$SUDO_USER" ]; then
            chown "$SUDO_USER:$SUDO_USER" "$DESKTOP_FILE" 2>/dev/null || true
            if command -v gio >/dev/null 2>&1; then
                sudo -u "$SUDO_USER" gio set "$DESKTOP_FILE" metadata::trusted true 2>/dev/null || true
            fi
        fi
    fi
    if [ -f "$DESKTOP_FILE" ]; then
        COPIED_TO_DESKTOP="$DESKTOP_FILE"
    fi
fi

if [ "$IS_INSTALLED" = true ]; then
    echo -e "\n${GREEN}${BOLD}[Success] Mobius 已成功同步更新至最新版本 (${LATEST_TAG})！${NC}"
    echo -e "您的扩展插件、用户配置与工作区数据均完整保留。"
    if [ "$NEEDS_RESTART" = true ]; then
        echo -e "${YELLOW}!${NC} 检测到后台仍有旧版本 Mobius 在运行，请关闭并重新打开 Mobius 以使用新版本。"
    fi
else
    echo -e "\n${GREEN}${BOLD}[Success] Mobius has been installed successfully (${LATEST_TAG})!${NC}"
fi

echo -e "\n${GREEN}${BOLD}=== 启动方式 / How to Launch ===${NC}"
echo -e "1. ${BOLD}终端运行${NC}: 输入 ${CYAN}mobius${NC} 回车即可启动图形界面 (或 ${CYAN}mobius . &${NC} 在后台打开当前目录)"
echo -e "2. ${BOLD}系统应用菜单${NC}: 按键盘 ${CYAN}Super / Win${NC} 键，搜索 ${CYAN}Mobius${NC} 点击图标打开（可右键选择「添加到收藏夹」固定至 Dock 侧边栏）"
if [ -n "$COPIED_TO_DESKTOP" ]; then
    echo -e "3. ${BOLD}桌面图标${NC}: 已自动放置快捷图标至桌面 (${CYAN}$COPIED_TO_DESKTOP${NC})"
    echo -e "   - 若双击提示未受信任，请在桌面上右键该图标点击「${YELLOW}允许启动 / Allow Launching${NC}」即可正常双击打开"
else
    echo -e "3. ${BOLD}桌面图标${NC}: 如需在桌面背景放置图标，可运行:"
    echo -e "   ${CYAN}cp /usr/share/applications/mobius.desktop ~/Desktop/ && chmod +x ~/Desktop/mobius.desktop${NC}"
    echo -e "   (然后在桌面上右键点击图标选择「${YELLOW}允许启动 / Allow Launching${NC}」)"
fi
echo ""
