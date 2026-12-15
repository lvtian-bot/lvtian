#!/usr/bin/env bash
# 绿天独立服务端 (Lvtian Server) Linux VPS 安装与升级二合一脚本
set -euo pipefail

DEFAULT_REPO="lvtian-bot/lvtian"
REPO="${LVTIAN_RELEASE_REPO:-${DEFAULT_REPO}}"
TARGET_VERSION=""
LOCAL_TARBALL=""
EXPLICIT_SHA256=""
SHA256_FILE=""
FORCE=0

DEPLOY_ROOT="${LVTIAN_DEPLOY_ROOT:-${HOME}/.local/opt/lvtian-server}"
CONFIG_DIR="${HOME}/.config/lvtian"
BIN_DIR="${LVTIAN_BIN_DIR:-${HOME}/.local/bin}"
SYSTEMD_USER_DIR="${LVTIAN_SYSTEMD_USER_DIR:-${HOME}/.config/systemd/user}"
UNIT="lvtian-server.service"

HEALTH_MAX_ATTEMPTS="${LVTIAN_HEALTH_MAX_ATTEMPTS:-30}"
HEALTH_INTERVAL_SEC="${LVTIAN_HEALTH_INTERVAL_SEC:-2}"

resolve_cli_lang() {
    local loc="${LC_ALL:-${LC_MESSAGES:-${LANG:-en}}}"
    if [[ "${loc,,}" =~ ^zh($|[-_.@]) ]]; then
        printf 'zh'
    else
        printf 'en'
    fi
}
CLI_LANG="$(resolve_cli_lang)"

msg() {
    if [ "${CLI_LANG}" = "zh" ]; then
        printf '%s' "$1"
    else
        printf '%s' "$2"
    fi
}

usage() {
    if [ "${CLI_LANG}" = "zh" ]; then
        cat <<'EOF'
用法: install.sh [选项]

面向 Linux VPS 的绿天独立服务端安装与原地升级脚本（自动识别首次安装或升级）。

选项:
  --version <版本>       指定安装/升级版本号（如 v0.4.1 或 0.4.1，默认获取最新正式版）
  --repo <owner/repo>    指定 GitHub 仓库（默认 lvtian-bot/lvtian）
  --tarball <路径>       使用本地 .tar.gz 发布包离线安装或升级
  --sha256 <64位哈希>    配合 --tarball 指定预期 SHA-256 校验值
  --sha256-file <路径>   配合 --tarball 指定 .sha256 校验文件
  --force                即使当前已是目标版本也强制重新安装并切换
  -h, --help             显示此帮助信息
EOF
    else
        cat <<'EOF'
Usage: install.sh [options]

Installer and in-place upgrader for Lvtian Server on Linux VPS (auto-detects fresh install or upgrade).

Options:
  --version <version>    Target version to install or upgrade (e.g. v0.4.1 or 0.4.1; defaults to latest release)
  --repo <owner/repo>    GitHub repository (default: lvtian-bot/lvtian)
  --tarball <path>       Use a local .tar.gz release archive for offline install or upgrade
  --sha256 <64-hex>      Expected SHA-256 digest when using --tarball
  --sha256-file <path>   Path to a .sha256 checksum file when using --tarball
  --force                Reinstall and switch even if already on the target version
  -h, --help             Show this help message
EOF
    fi
}

log_info() {
    printf '[Lvtian] %s\n' "$(msg "$1" "$2")"
}

log_warn() {
    if [ "${CLI_LANG}" = "zh" ]; then
        printf '[Lvtian][警告] %s\n' "$1" >&2
    else
        printf '[Lvtian][WARN] %s\n' "$2" >&2
    fi
}

die() {
    if [ "${CLI_LANG}" = "zh" ]; then
        printf '[Lvtian][错误] %s\n' "$1" >&2
    else
        printf '[Lvtian][ERROR] %s\n' "$2" >&2
    fi
    exit 1
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --version)
            [ "$#" -ge 2 ] || die "--version 缺少参数" "--version requires an argument"
            TARGET_VERSION="${2#v}"
            shift 2
            ;;
        --repo)
            [ "$#" -ge 2 ] || die "--repo 缺少参数" "--repo requires an argument"
            REPO="$2"
            shift 2
            ;;
        --tarball)
            [ "$#" -ge 2 ] || die "--tarball 缺少参数" "--tarball requires an argument"
            LOCAL_TARBALL="$2"
            shift 2
            ;;
        --sha256)
            [ "$#" -ge 2 ] || die "--sha256 缺少参数" "--sha256 requires an argument"
            EXPLICIT_SHA256="$2"
            shift 2
            ;;
        --sha256-file)
            [ "$#" -ge 2 ] || die "--sha256-file 缺少参数" "--sha256-file requires an argument"
            SHA256_FILE="$2"
            shift 2
            ;;
        --force)
            FORCE=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "未知参数: $1（使用 --help 查看用法）" "Unknown option: $1 (use --help for usage)"
            ;;
    esac
done

# 1. 基础环境与参数校验
if [ "$(uname -s)" != "Linux" ]; then
    die "本脚本仅支持 Linux 环境。" "This script only supports Linux."
fi
if [ "$(id -u)" -eq 0 ]; then
    die "请勿使用 root 运行本脚本；请以普通运行用户执行（服务以 systemd 用户级守护运行）。" "Do not run this script as root; run it as a non-root user (the service runs as a user systemd unit)."
fi
if [ -n "${LVTIAN_CONFIG_DIR:-}" ] && [ "${LVTIAN_CONFIG_DIR}" != "${CONFIG_DIR}" ]; then
    die "不支持通过 LVTIAN_CONFIG_DIR 自定义配置目录，服务端固定读取 ${CONFIG_DIR}（如需隔离环境请设置 HOME）。" "Customizing configuration directory via LVTIAN_CONFIG_DIR is not supported; the server always reads ${CONFIG_DIR} (set HOME to isolate environments)."
fi
if ! [[ "${REPO}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
    die "仓库名称格式无效: ${REPO}" "Invalid repository name format: ${REPO}"
fi
if [ -n "${TARGET_VERSION}" ] && ! [[ "${TARGET_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    die "版本号格式无效，应为 X.Y.Z（例如 0.4.1）: ${TARGET_VERSION}" "Invalid version format, expected X.Y.Z (e.g. 0.4.1): ${TARGET_VERSION}"
fi
if [ -n "${EXPLICIT_SHA256}" ] && ! [[ "${EXPLICIT_SHA256}" =~ ^[0-9a-fA-F]{64}$ ]]; then
    die "--sha256 必须是 64 位十六进制字符串" "--sha256 must be a 64-character hexadecimal string"
fi
if ! [[ "${HEALTH_MAX_ATTEMPTS}" =~ ^[1-9][0-9]*$ ]]; then
    die "LVTIAN_HEALTH_MAX_ATTEMPTS 必须是正整数: ${HEALTH_MAX_ATTEMPTS}" "LVTIAN_HEALTH_MAX_ATTEMPTS must be a positive integer: ${HEALTH_MAX_ATTEMPTS}"
fi
if ! [[ "${HEALTH_INTERVAL_SEC}" =~ ^[1-9][0-9]*$ ]]; then
    die "LVTIAN_HEALTH_INTERVAL_SEC 必须是正整数: ${HEALTH_INTERVAL_SEC}" "LVTIAN_HEALTH_INTERVAL_SEC must be a positive integer: ${HEALTH_INTERVAL_SEC}"
fi

for cmd in node npm tar sha256sum systemctl curl; do
    command -v "${cmd}" >/dev/null 2>&1 || die "缺少必需命令: ${cmd}" "Missing required command: ${cmd}"
done

NODE_BIN="$(command -v node)"
if ! [[ "${NODE_BIN}" =~ ^/[a-zA-Z0-9._/+@-]+$ ]] || [ ! -x "${NODE_BIN}" ]; then
    die "Node 可执行文件路径无效或不可执行: ${NODE_BIN}" "Node executable path is invalid or not executable: ${NODE_BIN}"
fi

RELEASES_DIR="${DEPLOY_ROOT}/releases"
DEPS_DIR="${DEPLOY_ROOT}/deps"
INCOMING_DIR="${DEPLOY_ROOT}/.incoming"
CURRENT_LINK="${DEPLOY_ROOT}/current"
CONFIG_FILE="${CONFIG_DIR}/config.json"
ENV_FILE="${CONFIG_DIR}/env"
UNIT_PATH="${SYSTEMD_USER_DIR}/${UNIT}"
LOCK_FILE="${DEPLOY_ROOT}/.install.lock"

mkdir -p "${DEPLOY_ROOT}" "${RELEASES_DIR}" "${DEPS_DIR}" "${INCOMING_DIR}"
chmod 700 "${INCOMING_DIR}"

if command -v flock >/dev/null 2>&1; then
    exec 9>"${LOCK_FILE}"
    flock -n 9 || die "检测到另一个绿天安装或升级进程正在运行，请稍后再试。" "Another Lvtian install or upgrade process is already running; please try again later."
fi

INCOMING_TAR=""
INCOMING_SHA_FILE=""
STAGE_RELEASE=""
STAGE_DEPS=""
TMP_LINK=""

cleanup() {
    [ -n "${INCOMING_TAR}" ] && rm -f "${INCOMING_TAR}" 2>/dev/null || true
    [ -n "${INCOMING_SHA_FILE}" ] && rm -f "${INCOMING_SHA_FILE}" 2>/dev/null || true
    [ -n "${TMP_LINK}" ] && rm -f "${TMP_LINK}" 2>/dev/null || true
    if [ -n "${STAGE_RELEASE}" ] && [ -d "${STAGE_RELEASE}" ]; then
        rm -rf "${STAGE_RELEASE}" 2>/dev/null || true
    fi
    if [ -n "${STAGE_DEPS}" ] && [ -d "${STAGE_DEPS}" ]; then
        rm -rf "${STAGE_DEPS}" 2>/dev/null || true
    fi
}
trap cleanup EXIT

# 2. 判定安装/升级状态与服务环境检查
IS_UPGRADE=0
PREVIOUS_TARGET=""
PREVIOUS_REAL=""
if [ -L "${CURRENT_LINK}" ]; then
    IS_UPGRADE=1
    PREVIOUS_TARGET="$(readlink "${CURRENT_LINK}")"
    PREVIOUS_REAL="$(readlink -f "${CURRENT_LINK}" || true)"
elif [ -e "${CURRENT_LINK}" ]; then
    die "${CURRENT_LINK} 已存在且不是软链接，拒绝覆盖。请先手动检查并清理。" "${CURRENT_LINK} already exists and is not a symlink; refusing to overwrite. Please inspect and clean it up manually."
fi

UNIT_LOAD_STATE="$(systemctl --user show "${UNIT}" -p LoadState --value 2>/dev/null || true)"
if [ "${UNIT_LOAD_STATE}" != "loaded" ]; then
    SYSTEM_UNIT="lvtian-server@${USER}.service"
    if systemctl is-active --quiet "${SYSTEM_UNIT}" 2>/dev/null; then
        die "检测到系统级单元 ${SYSTEM_UNIT} 正在运行，请先停止并迁移至用户级单元 ${UNIT}。" "System unit ${SYSTEM_UNIT} is running; stop it first and migrate to user unit ${UNIT}."
    fi
fi

SERVICE_NODE="${NODE_BIN}"
OLD_PID="0"
ACTIVE_STATE="inactive"

if [ "${UNIT_LOAD_STATE}" = "loaded" ]; then
    UNIT_WORKDIR="$(systemctl --user show "${UNIT}" -p WorkingDirectory --value 2>/dev/null || true)"
    UNIT_WORKDIR="${UNIT_WORKDIR%/}"
    if [ "${UNIT_WORKDIR}" != "${CURRENT_LINK}" ]; then
        die "systemd 单元 ${UNIT} 的 WorkingDirectory 为 '${UNIT_WORKDIR}'，与 '${CURRENT_LINK}' 不一致；请先修正或清理旧单元后再继续。" "systemd unit ${UNIT} WorkingDirectory '${UNIT_WORKDIR}' does not match '${CURRENT_LINK}'; fix or remove the old unit before continuing."
    fi

    EXEC_START_RAW="$(systemctl --user show "${UNIT}" -p ExecStart --value 2>/dev/null || true)"
    PARSED_NODE="$(printf '%s\n' "${EXEC_START_RAW}" | sed -n 's/.*path=\([^ ;]*\).*/\1/p' | head -n 1)"
    if [ -n "${PARSED_NODE}" ] && [ -x "${PARSED_NODE}" ]; then
        SERVICE_NODE="${PARSED_NODE}"
    fi
    OLD_PID="$(systemctl --user show "${UNIT}" -p MainPID --value 2>/dev/null || echo 0)"
    ACTIVE_STATE="$(systemctl --user show "${UNIT}" -p ActiveState --value 2>/dev/null || echo inactive)"
fi
SERVICE_NODE_DIR="$(dirname "${SERVICE_NODE}")"

PORT_DETECTED="1999"
HOST_DETECTED="127.0.0.1"
if [ -f "${CONFIG_FILE}" ]; then
    read -r PORT_DETECTED HOST_DETECTED < <("${SERVICE_NODE}" -e '
const fs = require("node:fs");
try {
    const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const port = Number(cfg?.port);
    const validPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 1999;
    const host = typeof cfg?.host === "string" && cfg.host.trim() ? cfg.host.trim() : "127.0.0.1";
    console.log(`${validPort} ${host}`);
} catch {
    console.log("1999 127.0.0.1");
}
' "${CONFIG_FILE}")
fi

case "${HOST_DETECTED}" in
    127.0.0.1|0.0.0.0)
        PROBE_HOST="127.0.0.1"
        PROBE_URL_HOST="127.0.0.1"
        ;;
    ::1|::)
        PROBE_HOST="::1"
        PROBE_URL_HOST="[::1]"
        ;;
    *)
        die "当前配置监听地址为 '${HOST_DETECTED}'，健康探针仅支持本机回环或通配监听地址（127.0.0.1 / 0.0.0.0 / ::1 / ::）。" "Configured listen host '${HOST_DETECTED}' is unsupported; health probe only supports loopback or wildcard hosts (127.0.0.1 / 0.0.0.0 / ::1 / ::)."
        ;;
esac

probe_health() {
    local expected_pid="${1:-}"
    local headers
    headers="$(curl -g --noproxy '*' -fsS --max-time 5 -D - -o /dev/null "http://${PROBE_URL_HOST}:${PORT_DETECTED}/health" 2>/dev/null | tr -d '\r')" || return 1
    if [ -n "${expected_pid}" ]; then
        printf '%s\n' "${headers}" | grep -Fxi "X-Lvtian-Upgrade-Drain: 1; pid=${expected_pid}" >/dev/null
        return $?
    fi
    return 0
}

if [[ "${OLD_PID}" =~ ^[1-9][0-9]*$ ]]; then
    if ! probe_health "${OLD_PID}"; then
        die "当前运行进程 (PID=${OLD_PID}) 未通过回环升级排空探针校验，暂缓操作（绝不强杀运行中的进程）。" "Running process (PID=${OLD_PID}) failed loopback upgrade-drain probe; aborting (never force-killing a live process)."
    fi
elif [ "${OLD_PID}" != "0" ] || { [ "${ACTIVE_STATE}" != "inactive" ] && [ "${ACTIVE_STATE}" != "failed" ]; }; then
    die "无法确认旧服务状态（PID=${OLD_PID}, ActiveState=${ACTIVE_STATE}），暂缓安装或升级。" "Unable to verify existing service state (PID=${OLD_PID}, ActiveState=${ACTIVE_STATE}); aborting install/upgrade."
fi

# 3. 获取并校验发布包
CURL_AUTH_ARGS=()
GH_API_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
if [ -n "${GH_API_TOKEN}" ]; then
    CURL_AUTH_ARGS=(-H "Authorization: Bearer ${GH_API_TOKEN}")
fi

curl_fetch() {
    curl --proto '=https' --tlsv1.2 --retry 2 --connect-timeout 15 --max-time 300 \
        -fsSL -A "lvtian-server-installer" ${CURL_AUTH_ARGS[@]+"${CURL_AUTH_ARGS[@]}"} "$@"
}

verify_sha256_against_file() {
    local tar_path="$1"
    local expected_name="$2"
    local sha_file="$3"
    local parsed_hash
    parsed_hash="$(CLI_LANG="${CLI_LANG}" "${SERVICE_NODE}" -e '
const fs = require("node:fs");
const path = require("node:path");
const isZh = process.env.CLI_LANG === "zh";
const content = fs.readFileSync(process.argv[1], "utf8").trim();
const expectedBase = process.argv[2];
const lines = content.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
if (lines.length !== 1) throw new Error(isZh ? "校验文件格式无效，必须仅含单行 SHA-256" : "Invalid checksum file format; expected a single SHA-256 line");
const match = /^([0-9a-fA-F]{64})(?:\s+\*?(.+))?$/.exec(lines[0]);
if (!match) throw new Error(isZh ? "无法从校验文件中解析出 64 位 SHA-256" : "Unable to parse a 64-character SHA-256 from checksum file");
const hash = match[1].toLowerCase();
const fileRef = match[2]?.trim();
if (fileRef && path.basename(fileRef) !== expectedBase) {
    throw new Error(isZh
        ? `校验文件目标文件名不匹配: expected=${expectedBase}, actual=${path.basename(fileRef)}`
        : `Checksum target filename mismatch: expected=${expectedBase}, actual=${path.basename(fileRef)}`);
}
console.log(hash);
' "${sha_file}" "${expected_name}")" || die "SHA-256 校验文件解析失败: ${sha_file}" "Failed to parse SHA-256 file: ${sha_file}"

    local actual_hash
    actual_hash="$(sha256sum "${tar_path}" | awk '{print tolower($1)}')"
    [ "${actual_hash}" = "${parsed_hash}" ] || die "发布包 SHA-256 校验失败: expected=${parsed_hash}, actual=${actual_hash}" "Release archive SHA-256 mismatch: expected=${parsed_hash}, actual=${actual_hash}"
    log_info "SHA-256 校验通过 (${actual_hash:0:12}...)" "SHA-256 verified (${actual_hash:0:12}...)"
}

INCOMING_TAR="${INCOMING_DIR}/lvtian-server-$$.tar.gz"
INCOMING_SHA_FILE="${INCOMING_DIR}/lvtian-server-$$.tar.gz.sha256"

if [ -n "${LOCAL_TARBALL}" ]; then
    [ -f "${LOCAL_TARBALL}" ] || die "找不到本地发布包: ${LOCAL_TARBALL}" "Local tarball not found: ${LOCAL_TARBALL}"
    cp -f "${LOCAL_TARBALL}" "${INCOMING_TAR}"
    TAR_BASENAME="$(basename "${LOCAL_TARBALL}")"

    if [ -n "${EXPLICIT_SHA256}" ]; then
        printf '%s  %s\n' "${EXPLICIT_SHA256,,}" "${TAR_BASENAME}" > "${INCOMING_SHA_FILE}"
        verify_sha256_against_file "${INCOMING_TAR}" "${TAR_BASENAME}" "${INCOMING_SHA_FILE}"
    elif [ -n "${SHA256_FILE}" ]; then
        [ -f "${SHA256_FILE}" ] || die "找不到校验文件: ${SHA256_FILE}" "Checksum file not found: ${SHA256_FILE}"
        verify_sha256_against_file "${INCOMING_TAR}" "${TAR_BASENAME}" "${SHA256_FILE}"
    elif [ -f "${LOCAL_TARBALL}.sha256" ]; then
        verify_sha256_against_file "${INCOMING_TAR}" "${TAR_BASENAME}" "${LOCAL_TARBALL}.sha256"
    else
        log_warn "未提供 --sha256 / --sha256-file，且未发现 ${LOCAL_TARBALL}.sha256，跳过哈希校验。" "Neither --sha256 nor --sha256-file was provided and ${LOCAL_TARBALL}.sha256 was not found; skipping checksum verification."
    fi
else
    TAR_URL=""
    SHA_URL=""
    TAR_BASENAME=""

    if [ -z "${TARGET_VERSION}" ]; then
        log_info "正在从 GitHub (${REPO}) 查询最新正式版本..." "Fetching latest release from GitHub (${REPO})..."
        RELEASE_JSON="$(curl_fetch -H "Accept: application/vnd.github+json" "https://api.github.com/repos/${REPO}/releases/latest")" \
            || die "查询 GitHub 最新 Release 失败，请检查网络或仓库 ${REPO} 是否存在已发布版本。" "Failed to query latest GitHub release; check network access or verify repository ${REPO} has published releases."

        read -r TARGET_VERSION TAR_URL SHA_URL TAR_BASENAME < <(CLI_LANG="${CLI_LANG}" "${SERVICE_NODE}" -e '
const isZh = process.env.CLI_LANG === "zh";
const data = JSON.parse(process.argv[1]);
const tag = typeof data?.tag_name === "string" ? data.tag_name.trim() : "";
const verMatch = /^v?(\d+\.\d+\.\d+)$/.exec(tag);
if (!verMatch) {
    console.error(isZh ? `最新 Release 标签格式不受支持: ${tag}` : `Unsupported latest release tag format: ${tag}`);
    process.exit(1);
}
const version = verMatch[1];
const tarName = `lvtian-server-${version}.tar.gz`;
const shaName = `${tarName}.sha256`;
const assets = Array.isArray(data?.assets) ? data.assets : [];
const tarAsset = assets.find(a => a && a.name === tarName);
const shaAsset = assets.find(a => a && a.name === shaName);
if (!tarAsset || typeof tarAsset.browser_download_url !== "string" || !tarAsset.browser_download_url.startsWith("https://")) {
    console.error(isZh ? `Release ${tag} 尚未包含服务端发布包 (${tarName})` : `Release ${tag} does not include server tarball (${tarName})`);
    process.exit(1);
}
if (!shaAsset || typeof shaAsset.browser_download_url !== "string" || !shaAsset.browser_download_url.startsWith("https://")) {
    console.error(isZh ? `Release ${tag} 缺少服务端校验文件 (${shaName})` : `Release ${tag} is missing checksum file (${shaName})`);
    process.exit(1);
}
console.log(`${version} ${tarAsset.browser_download_url} ${shaAsset.browser_download_url} ${tarName}`);
' "${RELEASE_JSON}") || die "解析最新 Release 元数据失败" "Failed to parse latest release metadata"
    else
        TAR_BASENAME="lvtian-server-${TARGET_VERSION}.tar.gz"
        TAR_URL="https://github.com/${REPO}/releases/download/v${TARGET_VERSION}/${TAR_BASENAME}"
        SHA_URL="${TAR_URL}.sha256"
    fi

    log_info "正在下载绿天服务端 v${TARGET_VERSION}..." "Downloading Lvtian Server v${TARGET_VERSION}..."
    curl_fetch -o "${INCOMING_TAR}" "${TAR_URL}" || die "下载服务端发布包失败: ${TAR_URL}" "Failed to download server tarball: ${TAR_URL}"
    if [ -n "${EXPLICIT_SHA256}" ]; then
        printf '%s  %s\n' "${EXPLICIT_SHA256,,}" "${TAR_BASENAME}" > "${INCOMING_SHA_FILE}"
        verify_sha256_against_file "${INCOMING_TAR}" "${TAR_BASENAME}" "${INCOMING_SHA_FILE}"
    else
        curl_fetch -o "${INCOMING_SHA_FILE}" "${SHA_URL}" || die "下载校验文件失败: ${SHA_URL}" "Failed to download checksum file: ${SHA_URL}"
        verify_sha256_against_file "${INCOMING_TAR}" "${TAR_BASENAME}" "${INCOMING_SHA_FILE}"
    fi
fi

# 4. 解压前进行严格归档路径安全检查，防止路径穿越
ARCHIVE_LIST="$(tar -tzf "${INCOMING_TAR}")" || die "发布包格式无效，无法读取归档列表" "Invalid release archive; unable to list tar entries"
CLI_LANG="${CLI_LANG}" "${SERVICE_NODE}" -e '
const isZh = process.env.CLI_LANG === "zh";
const entries = process.argv[1].split(/\r?\n/).filter(Boolean);
if (entries.length === 0) {
    console.error(isZh ? "发布包为空" : "Release archive is empty");
    process.exit(1);
}
for (const raw of entries) {
    if (raw.includes("\0")) {
        console.error(isZh ? "发布包包含非法空字符路径" : "Release archive contains NUL byte in path");
        process.exit(1);
    }
    const clean = raw.replace(/^\.\//, "");
    if (clean.startsWith("/") || clean.split("/").some(seg => seg === "..")) {
        console.error(isZh ? `发布包包含不安全路径: ${raw}` : `Release archive contains unsafe path: ${raw}`);
        process.exit(1);
    }
}
' "${ARCHIVE_LIST}" || exit 1

STAGE_RELEASE="${RELEASES_DIR}/.staging-$$"
mkdir -p "${STAGE_RELEASE}"
tar -xzf "${INCOMING_TAR}" -C "${STAGE_RELEASE}"

# 校验解压后不含指向目录外的符号链接，且包含全部必需文件
CLI_LANG="${CLI_LANG}" "${SERVICE_NODE}" -e '
const fs = require("node:fs");
const path = require("node:path");
const isZh = process.env.CLI_LANG === "zh";
const root = fs.realpathSync(process.argv[1]);
const stack = [root];
while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) {
            const target = fs.realpathSync(full);
            if (target !== root && !target.startsWith(root + path.sep)) {
                console.error(isZh
                    ? `发布包包含越界符号链接: ${full} -> ${target}`
                    : `Release archive contains symlink escaping release root: ${full} -> ${target}`);
                process.exit(1);
            }
        } else if (entry.isDirectory()) {
            stack.push(full);
        }
    }
}
' "${STAGE_RELEASE}" || exit 1

for req_file in \
    dist/index.js \
    dist/build-version.json \
    scripts/upgrade-notify.mjs \
    scripts/lvtian-server.service \
    scripts/install.sh \
    package.json \
    package-lock.json \
    release-meta.json; do
    [ -f "${STAGE_RELEASE}/${req_file}" ] || die "发布包缺少必需文件: ${req_file}" "Release archive is missing required file: ${req_file}"
done
[ -d "${STAGE_RELEASE}/prompts" ] || die "发布包缺少必需目录: prompts" "Release archive is missing required directory: prompts"

# Older release archives predate the runtime check.
if [ -f "${STAGE_RELEASE}/dist/checkNodeVersion.js" ]; then
    "${SERVICE_NODE}" "${STAGE_RELEASE}/dist/checkNodeVersion.js" || exit 1
else
    CLI_LANG="${CLI_LANG}" "${SERVICE_NODE}" -e '
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
    const text = process.env.CLI_LANG === "zh"
        ? `需要 Node.js >= 22.19.0，当前版本为 ${process.versions.node}`
        : `Node.js >= 22.19.0 is required, found ${process.versions.node}`;
    console.error(text);
    process.exit(1);
}
' || exit 1
fi

read -r PKG_VERSION PKG_SHA < <(CLI_LANG="${CLI_LANG}" "${SERVICE_NODE}" -e '
const fs = require("node:fs");
const path = require("node:path");
const isZh = process.env.CLI_LANG === "zh";
const stage = process.argv[1];
const expectedVersion = process.argv[2];
const meta = JSON.parse(fs.readFileSync(path.join(stage, "release-meta.json"), "utf8"));
const build = JSON.parse(fs.readFileSync(path.join(stage, "dist/build-version.json"), "utf8"));
if (meta.name !== "lvtian-server") throw new Error(isZh ? "release-meta.json name 无效" : "Invalid release-meta.json name");
if (typeof meta.version !== "string" || !/^\d+\.\d+\.\d+$/.test(meta.version)) {
    throw new Error(isZh ? `release-meta.json 版本号无效: ${String(meta.version)}` : `Invalid version in release-meta.json: ${String(meta.version)}`);
}
if (build.version !== meta.version) {
    throw new Error(isZh
        ? `release-meta.json (${meta.version}) 与 build-version.json (${build.version}) 不一致`
        : `Version mismatch between release-meta.json (${meta.version}) and build-version.json (${build.version})`);
}
if (expectedVersion && meta.version !== expectedVersion) {
    throw new Error(isZh
        ? `发布包版本 (${meta.version}) 与请求版本 (${expectedVersion}) 不一致`
        : `Archive version (${meta.version}) does not match requested version (${expectedVersion})`);
}
if (typeof meta.sha !== "string" || !/^[0-9a-f]{40}$/i.test(meta.sha)) {
    throw new Error(isZh ? "release-meta.json sha 无效" : "Invalid sha in release-meta.json");
}
console.log(`${meta.version} ${meta.sha.toLowerCase()}`);
' "${STAGE_RELEASE}" "${TARGET_VERSION}") || die "发布包元数据校验失败" "Release metadata verification failed"

# 若本机已在运行完全相同的版本且未指定 --force，幂等跳过（确保 CLI 存在）
install_cli_wrapper() {
    mkdir -p "${BIN_DIR}"
    local cli_path="${BIN_DIR}/lvtian-server"
    local cli_tmp="${BIN_DIR}/.lvtian-server.$$.tmp"
    "${SERVICE_NODE}" -e '
const fs = require("node:fs");
const [dest, deployRoot, configDir, binDir, systemdUserDir, unit, defaultNode, releaseRepo] = process.argv.slice(1);
const q = value => `\x27${String(value).replace(/\x27/g, "\x27\\\x27\x27")}\x27`;
const content = `#!/usr/bin/env bash
set -euo pipefail

DEPLOY_ROOT=${q(deployRoot)}
CONFIG_DIR=${q(configDir)}
BIN_DIR=${q(binDir)}
SYSTEMD_USER_DIR=${q(systemdUserDir)}
UNIT=${q(unit)}
DEFAULT_NODE=${q(defaultNode)}
RELEASE_REPO=${q(releaseRepo)}
CURRENT_LINK="\${DEPLOY_ROOT}/current"

CLI_LOCALE="\${LC_ALL:-\${LC_MESSAGES:-\${LANG:-en}}}"
if [[ "\${CLI_LOCALE,,}" =~ ^zh($|[-_.@]) ]]; then
    CLI_LANG="zh"
else
    CLI_LANG="en"
fi

resolve_node() {
    local exec_raw parsed
    exec_raw="$(systemctl --user show "\${UNIT}" -p ExecStart --value 2>/dev/null || true)"
    parsed="$(printf \x27%s\\n\x27 "\${exec_raw}" | sed -n \x27s/.*path=\\([^ ;]*\\).*/\\1/p\x27 | head -n 1)"
    if [ -n "\${parsed}" ] && [ -x "\${parsed}" ]; then
        printf \x27%s\x27 "\${parsed}"
    elif [ -x "\${DEFAULT_NODE}" ]; then
        printf \x27%s\x27 "\${DEFAULT_NODE}"
    else
        command -v node
    fi
}

cmd="\${1:-help}"
[ "$#" -gt 0 ] && shift

case "\${cmd}" in
    upgrade)
        [ -x "\${CURRENT_LINK}/scripts/install.sh" ] || {
            if [ "\${CLI_LANG}" = "zh" ]; then
                echo "未找到当前安装目录下的升级脚本: \${CURRENT_LINK}/scripts/install.sh" >&2
            else
                echo "Upgrade script not found in current installation: \${CURRENT_LINK}/scripts/install.sh" >&2
            fi
            exit 1
        }
        exec env \\
            LVTIAN_DEPLOY_ROOT="\${DEPLOY_ROOT}" \\
            LVTIAN_BIN_DIR="\${BIN_DIR}" \\
            LVTIAN_SYSTEMD_USER_DIR="\${SYSTEMD_USER_DIR}" \\
            LVTIAN_RELEASE_REPO="\${LVTIAN_RELEASE_REPO:-\${RELEASE_REPO}}" \\
            "\${CURRENT_LINK}/scripts/install.sh" "$@"
        ;;
    status)
        systemctl --user status "\${UNIT}" --no-pager || true
        if [ -f "\${CURRENT_LINK}/release-meta.json" ]; then
            if [ "\${CLI_LANG}" = "zh" ]; then
                echo "--- 安装版本 ---"
            else
                echo "--- Installed Version ---"
            fi
            cat "\${CURRENT_LINK}/release-meta.json"
        fi
        ;;
    keys)
        NODE_CMD="$(resolve_node)"
        exec "\${NODE_CMD}" "\${CURRENT_LINK}/dist/index.js" --show-keys
        ;;
    add-key)
        NODE_CMD="$(resolve_node)"
        exec "\${NODE_CMD}" "\${CURRENT_LINK}/dist/index.js" --add-key "$*"
        ;;
    remove-key)
        NODE_CMD="$(resolve_node)"
        exec "\${NODE_CMD}" "\${CURRENT_LINK}/dist/index.js" --remove-key "$*"
        ;;
    logs)
        if [ "$#" -eq 0 ]; then
            exec journalctl --user -u "\${UNIT}" -n 50 --no-pager
        fi
        exec journalctl --user -u "\${UNIT}" "$@"
        ;;
    start|stop|restart)
        exec systemctl --user "\${cmd}" "\${UNIT}"
        ;;
    help|--help|-h)
        if [ "\${CLI_LANG}" = "zh" ]; then
            cat <<\x27HELP\x27
绿天服务端 (lvtian-server) 管理命令

用法: lvtian-server <子命令> [参数]

子命令:
  upgrade [选项]   升级服务端（支持透传 --version / --repo / --tarball / --force 等）
  status           查看服务运行状态与当前安装版本
  keys             查看已授权设备公钥与配置信息
  add-key "<公钥>" 添加设备公钥到授权名单
  remove-key <目标> 按指纹/公钥/备注移除授权公钥
  logs [参数]      查看服务日志（默认最近 50 行，可接 -f 实时追踪）
  start|stop|restart  启动、停止或重启用户级 systemd 服务
  help             显示此帮助信息
HELP
        else
            cat <<\x27HELP\x27
Lvtian Server (lvtian-server) management CLI

Usage: lvtian-server <subcommand> [options]

Subcommands:
  upgrade [options]   Upgrade server (forwards --version / --repo / --tarball / --force, etc.)
  status              Show service status and installed release metadata
  keys                Show authorized public keys and connection info
  add-key "<pubkey>"  Add a device public key to authorized_keys
  remove-key <target> Remove an authorized key by fingerprint/key/comment
  logs [args]         Show service logs (default: last 50 lines; supports -f to follow)
  start|stop|restart  Start, stop, or restart the user systemd service
  help                Show this help message
HELP
        fi
        ;;
    *)
        if [ "\${CLI_LANG}" = "zh" ]; then
            echo "未知子命令: \${cmd}（运行 lvtian-server help 查看用法）" >&2
        else
            echo "Unknown subcommand: \${cmd} (run lvtian-server help for usage)" >&2
        fi
        exit 1
        ;;
esac
`;
fs.writeFileSync(dest, content, { encoding: "utf8", mode: 0o755 });
fs.chmodSync(dest, 0o755);
' "${cli_tmp}" "${DEPLOY_ROOT}" "${CONFIG_DIR}" "${BIN_DIR}" "${SYSTEMD_USER_DIR}" "${UNIT}" "${SERVICE_NODE}" "${REPO}"
    mv -f "${cli_tmp}" "${BIN_DIR}/lvtian-server"
}

if [ "${IS_UPGRADE}" -eq 1 ] && [ "${FORCE}" -eq 0 ] && [ -f "${CURRENT_LINK}/release-meta.json" ]; then
    SAME_TARGET="$("${SERVICE_NODE}" -e '
const fs = require("node:fs");
try {
    const cur = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    console.log(cur.version === process.argv[2] && String(cur.sha || "").toLowerCase() === process.argv[3] ? "1" : "0");
} catch {
    console.log("0");
}
' "${CURRENT_LINK}/release-meta.json" "${PKG_VERSION}" "${PKG_SHA}")"

    if [ "${SAME_TARGET}" = "1" ] && [[ "${OLD_PID}" =~ ^[1-9][0-9]*$ ]] && probe_health "${OLD_PID}"; then
        install_cli_wrapper
        log_info "当前已是目标版本 v${PKG_VERSION} (${PKG_SHA:0:7}) 且运行健康，无需重复升级（如需强装可传 --force）。" "Already running target version v${PKG_VERSION} (${PKG_SHA:0:7}) and healthy; no upgrade needed (pass --force to reinstall)."
        exit 0
    fi
fi

# 5. 按锁文件与 Node 运行时隔离安装或复用生产依赖
NODE_TAG="$("${SERVICE_NODE}" -p '`${process.versions.node.split(".")[0]}-${process.platform}-${process.arch}`')"
DEPS_HASH="$("${SERVICE_NODE}" -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const h = crypto.createHash("sha256");
h.update(fs.readFileSync(process.argv[1]));
h.update("\n" + process.argv[2]);
console.log(h.digest("hex").slice(0, 16));
' "${STAGE_RELEASE}/package-lock.json" "${NODE_TAG}")"
TARGET_DEPS_DIR="${DEPS_DIR}/${DEPS_HASH}"

if [ ! -d "${TARGET_DEPS_DIR}/node_modules" ]; then
    log_info "正在安装生产依赖 (${DEPS_HASH}, ${NODE_TAG})..." "Installing production dependencies (${DEPS_HASH}, ${NODE_TAG})..."
    STAGE_DEPS="${DEPS_DIR}/.staging-${DEPS_HASH}-$$"
    mkdir -p "${STAGE_DEPS}"
    cp "${STAGE_RELEASE}/package.json" "${STAGE_DEPS}/package.json"
    cp "${STAGE_RELEASE}/package-lock.json" "${STAGE_DEPS}/package-lock.json"
    (
        cd "${STAGE_DEPS}"
        PATH="${SERVICE_NODE_DIR}:${PATH}" npm ci --omit=dev --prefer-offline --no-audit --no-fund
    )
    if [ -d "${TARGET_DEPS_DIR}/node_modules" ]; then
        rm -rf "${STAGE_DEPS}"
    else
        rm -rf "${TARGET_DEPS_DIR}"
        mv "${STAGE_DEPS}" "${TARGET_DEPS_DIR}"
    fi
    STAGE_DEPS=""
else
    log_info "复用已有生产依赖 (${DEPS_HASH}, ${NODE_TAG})" "Reusing cached production dependencies (${DEPS_HASH}, ${NODE_TAG})"
fi

ln -s "../../deps/${DEPS_HASH}/node_modules" "${STAGE_RELEASE}/node_modules"
chmod 755 "${STAGE_RELEASE}/scripts/upgrade-notify.mjs" "${STAGE_RELEASE}/scripts/install.sh"

BASE_RELEASE_ID="v${PKG_VERSION}-$(date -u +%Y%m%d-%H%M%S)-${PKG_SHA:0:7}"
RELEASE_ID="${BASE_RELEASE_ID}"
if [ -e "${RELEASES_DIR}/${RELEASE_ID}" ]; then
    RELEASE_ID="${BASE_RELEASE_ID}-$$"
fi
RELEASE_DIR="${RELEASES_DIR}/${RELEASE_ID}"
mv "${STAGE_RELEASE}" "${RELEASE_DIR}"
STAGE_RELEASE=""

# 6. 准备配置目录（绝不覆盖已有配置）与 systemd 用户级单元
mkdir -p "${CONFIG_DIR}"
chmod 700 "${CONFIG_DIR}"

if [ ! -f "${ENV_FILE}" ]; then
    ENV_TMP="${ENV_FILE}.$$.tmp"
    if [ "${CLI_LANG}" = "zh" ]; then
        ENV_HEADER="# 绿天服务端环境变量配置（按需取消注释并填写）"
    else
        ENV_HEADER="# Lvtian Server environment variables (uncomment and configure as needed)"
    fi
    cat > "${ENV_TMP}" <<EOF
${ENV_HEADER}
# DEEPSEEK_API_KEY=sk-...
# LVTIAN_CHAT_SYNC_FIREBASE_PROJECT=
# GOOGLE_APPLICATION_CREDENTIALS=
EOF
    chmod 600 "${ENV_TMP}"
    mv "${ENV_TMP}" "${ENV_FILE}"
    log_info "已创建环境变量模板: ${ENV_FILE} (权限 0600)" "Created environment template: ${ENV_FILE} (mode 0600)"
fi

if [ ! -f "${UNIT_PATH}" ]; then
    mkdir -p "${SYSTEMD_USER_DIR}"
    UNIT_TMP="${UNIT_PATH}.$$.tmp"
    "${SERVICE_NODE}" -e '
const fs = require("node:fs");
const [src, dest, currentLink, envFile, nodeBin] = process.argv.slice(1);
let content = fs.readFileSync(src, "utf8");
content = content
    .replaceAll("WorkingDirectory=%h/.local/opt/lvtian-server/current", `WorkingDirectory=${currentLink}`)
    .replaceAll("EnvironmentFile=-%h/.config/lvtian/env", `EnvironmentFile=-${envFile}`)
    .replaceAll("ExecStart=/usr/bin/node %h/.local/opt/lvtian-server/current/dist/index.js", `ExecStart=${nodeBin} ${currentLink}/dist/index.js`);
fs.writeFileSync(dest, content, { encoding: "utf8", mode: 0o644 });
' "${RELEASE_DIR}/scripts/lvtian-server.service" "${UNIT_TMP}" "${CURRENT_LINK}" "${ENV_FILE}" "${SERVICE_NODE}"
    mv "${UNIT_TMP}" "${UNIT_PATH}"
    systemctl --user daemon-reload
    systemctl --user enable "${UNIT}"
    log_info "已安装并启用 systemd 用户级单元: ${UNIT_PATH}" "Installed and enabled systemd user unit: ${UNIT_PATH}"
fi

# 7. 原子切换 current、优雅排空旧进程、启动探活与回滚保护
switch_current_link() {
    local target="$1"
    TMP_LINK="${DEPLOY_ROOT}/.current.tmp.$$"
    rm -f "${TMP_LINK}"
    ln -s "${target}" "${TMP_LINK}"
    mv -Tf "${TMP_LINK}" "${CURRENT_LINK}"
    TMP_LINK=""
}

reject_incompatible_chat_version() {
    die "为保护聊天记录，已停止版本切换。请使用支持当前工作区会话库的绿天版本。" \
        "Version switching stopped to protect your chat history. Please use a Lvtian version that supports the current workspace’s chat database."
}

restore_previous_link() {
    # 两个旧版之间的升级没有工作区会话库，也没有新版维护命令。
    if [ -f "${RELEASE_DIR}/dist/chatDatabase.js" ] && ! "${SERVICE_NODE}" "${RELEASE_DIR}/dist/chatMaintenance.js" can-rollback "${PREVIOUS_REAL}"; then
        reject_incompatible_chat_version
    fi
    if [ -n "${PREVIOUS_TARGET}" ]; then
        switch_current_link "${PREVIOUS_TARGET}"
    else
        rm -f "${CURRENT_LINK}"
    fi
}

wait_for_health() {
    local expected_dir="$1"
    local avoid_pid="$2"
    local expected_real i pid cwd_real
    expected_real="$(readlink -f "${expected_dir}" 2>/dev/null || printf '%s' "${expected_dir}")"
    for i in $(seq 1 "${HEALTH_MAX_ATTEMPTS}"); do
        pid="$(systemctl --user show "${UNIT}" -p MainPID --value 2>/dev/null || echo 0)"
        if [[ "${pid}" =~ ^[1-9][0-9]*$ && "${pid}" != "${avoid_pid}" ]] && probe_health "${pid}"; then
            if cwd_real="$(readlink -f "/proc/${pid}/cwd" 2>/dev/null)" && [ -n "${cwd_real}" ]; then
                if [ "${cwd_real}" != "${expected_real}" ]; then
                    sleep "${HEALTH_INTERVAL_SEC}"
                    continue
                fi
            fi
            log_info "健康检查通过 (PID=${pid}, 版本 v${PKG_VERSION})。" "Health check passed (PID=${pid}, version v${PKG_VERSION})."
            return 0
        fi
        sleep "${HEALTH_INTERVAL_SEC}"
    done
    return 1
}

rollback_after_failure() {
    journalctl --user -u "${UNIT}" -n 50 --no-pager 2>/dev/null || true
    if [ "${IS_UPGRADE}" -eq 1 ] && [ -n "${PREVIOUS_TARGET}" ] && [ -n "${PREVIOUS_REAL}" ] && [ -d "${PREVIOUS_REAL}" ]; then
        log_warn "新版本健康检查失败，正在自动回滚至上一版本 (${PREVIOUS_TARGET})..." "Health check failed for new version; rolling back to previous version (${PREVIOUS_TARGET})..."
        restore_previous_link
        if systemctl --user restart "${UNIT}" && wait_for_health "${PREVIOUS_REAL}" "0"; then
            log_warn "已自动回滚并恢复上一版本运行；本次升级失败。" "Rolled back and restored previous version; upgrade failed."
        else
            log_warn "自动回滚重启未在预期时间内通过健康检查，请执行 lvtian-server logs 排查。" "Rollback restart did not become healthy in time; run 'lvtian-server logs' to inspect."
        fi
    else
        log_warn "首次安装健康检查失败，正在清理未就绪版本..." "Initial install health check failed; cleaning up unready release..."
        systemctl --user stop "${UNIT}" 2>/dev/null || true
        rm -f "${CURRENT_LINK}"
        rm -rf "${RELEASE_DIR}"
    fi
}

if [[ "${OLD_PID}" =~ ^[1-9][0-9]*$ ]]; then
    CURRENT_MAIN_PID="$(systemctl --user show "${UNIT}" -p MainPID --value 2>/dev/null || echo 0)"
    if [ "${CURRENT_MAIN_PID}" != "${OLD_PID}" ]; then
        rm -rf "${RELEASE_DIR}"
        die "准备切换期间旧进程已变动 (原 PID=${OLD_PID}, 当前 PID=${CURRENT_MAIN_PID})，已取消本次升级。" "Running process changed during preparation (was PID=${OLD_PID}, now PID=${CURRENT_MAIN_PID}); upgrade canceled."
    fi
fi

# 显式指定旧安装包时也要检查当前库，不能跳过自动回退保护。
if [ -n "${PREVIOUS_REAL}" ] && [ -f "${PREVIOUS_REAL}/dist/chatDatabase.js" ] &&
    ! "${SERVICE_NODE}" "${PREVIOUS_REAL}/dist/chatMaintenance.js" can-rollback "${RELEASE_DIR}"; then
    reject_incompatible_chat_version
fi

log_info "正在切换版本到 releases/${RELEASE_ID}..." "Switching current release to releases/${RELEASE_ID}..."
switch_current_link "releases/${RELEASE_ID}"

if [[ "${OLD_PID}" =~ ^[1-9][0-9]*$ ]]; then
    log_info "正在通知旧进程 (PID=${OLD_PID}) 安全排空..." "Requesting graceful drain of existing process (PID=${OLD_PID})..."
    if ! LVTIAN_UPGRADE_PID="${OLD_PID}" \
        LVTIAN_UPGRADE_HOST="${PROBE_HOST}" \
        LVTIAN_UPGRADE_PORT="${PORT_DETECTED}" \
        LVTIAN_UPGRADE_SERVER_DIR="${CURRENT_LINK}" \
        LVTIAN_UPGRADE_PREVIOUS_DIR="${PREVIOUS_REAL}" \
        "${SERVICE_NODE}" "${RELEASE_DIR}/scripts/upgrade-notify.mjs"; then
        log_warn "旧进程未在排空窗口内退出，已恢复版本指向原目录。" "Existing process did not drain within the window; restored symlink to previous release."
        restore_previous_link
        AFTER_PID="$(systemctl --user show "${UNIT}" -p MainPID --value 2>/dev/null || echo 0)"
        if [ "${AFTER_PID}" = "${OLD_PID}" ]; then
            rm -rf "${RELEASE_DIR}"
        fi
        exit 1
    fi
fi

if ! systemctl --user start "${UNIT}"; then
    rollback_after_failure
    die "启动服务端单元 (${UNIT}) 失败" "Failed to start service unit (${UNIT})"
fi

if ! wait_for_health "${RELEASE_DIR}" "${OLD_PID}"; then
    rollback_after_failure
    die "新版本在健康检查窗口内未就绪" "New version failed to pass health check within timeout"
fi

# 8. 安装 CLI 快捷命令并清理过旧版本与无用依赖
install_cli_wrapper

in_array() {
    local needle="$1"; shift
    local item
    for item in "$@"; do
        [ "${item}" = "${needle}" ] && return 0
    done
    return 1
}

CURRENT_REAL="$(readlink -f "${CURRENT_LINK}")"
mapfile -t ALL_RELEASES < <(find "${RELEASES_DIR}" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%T@ %p\n' 2>/dev/null | sort -rn | cut -d' ' -f2- || true)
KEEP_RELEASES=()
if [ -n "${CURRENT_REAL}" ] && [ -d "${CURRENT_REAL}" ]; then
    KEEP_RELEASES+=("${CURRENT_REAL}")
fi
COUNT=0
for rel in "${ALL_RELEASES[@]}"; do
    rel_real="$(readlink -f "${rel}")"
    if [ "${COUNT}" -lt 3 ]; then
        COUNT=$((COUNT + 1))
        if ! in_array "${rel_real}" "${KEEP_RELEASES[@]}"; then
            KEEP_RELEASES+=("${rel_real}")
        fi
        continue
    fi
    if in_array "${rel_real}" "${KEEP_RELEASES[@]}"; then
        continue
    fi
    rm -rf "${rel}"
done

KEEP_DEPS=()
for rel in "${KEEP_RELEASES[@]}"; do
    if [ -L "${rel}/node_modules" ]; then
        dep_nm="$(readlink -f "${rel}/node_modules" 2>/dev/null || true)"
        if [ -n "${dep_nm}" ]; then
            KEEP_DEPS+=("$(dirname "${dep_nm}")")
        fi
    fi
done
shopt -s nullglob
for dep_dir in "${DEPS_DIR}"/*; do
    [ -d "${dep_dir}" ] || continue
    dep_real="$(readlink -f "${dep_dir}")"
    if ! in_array "${dep_real}" "${KEEP_DEPS[@]}"; then
        rm -rf "${dep_dir}"
    fi
done
shopt -u nullglob

# 9. 打印完成汇总与后续指引
DISPLAY_HOST="${HOST_DETECTED}"
if [[ "${DISPLAY_HOST}" == *:* && "${DISPLAY_HOST}" != \[*\] ]]; then
    DISPLAY_HOST="[${DISPLAY_HOST}]"
fi

echo ""
echo "===================================================="
if [ "${CLI_LANG}" = "zh" ]; then
    if [ "${IS_UPGRADE}" -eq 1 ]; then
        echo "🎉 绿天服务端已升级至 v${PKG_VERSION} (${PKG_SHA:0:7})"
    else
        echo "🎉 绿天服务端 v${PKG_VERSION} (${PKG_SHA:0:7}) 安装完成"
    fi
    echo "===================================================="
    echo "安装目录:   ${CURRENT_LINK} -> releases/${RELEASE_ID}"
    echo "配置目录:   ${CONFIG_DIR}"
    echo "本地监听:   http://${DISPLAY_HOST}:${PORT_DETECTED}"
    echo "管理命令:   ${BIN_DIR}/lvtian-server"

    case ":${PATH}:" in
        *":${BIN_DIR}:"*) ;;
        *)
            echo "提示: 请将 ${BIN_DIR} 加入 PATH（例如在 ~/.bashrc 追加 export PATH=\"${BIN_DIR}:\$PATH\"）"
            ;;
    esac

    if [ "${IS_UPGRADE}" -eq 0 ]; then
        LINGER_STATE="$(loginctl show-user "${USER}" -p Linger --value 2>/dev/null || true)"
        echo ""
        echo "首次安装后续步骤:"
        echo "1. 添加设备公钥:   将手机/电脑公钥加入 ${CONFIG_DIR}/authorized_keys（或执行 ${BIN_DIR}/lvtian-server add-key \"<公钥>\"），查看列表: ${BIN_DIR}/lvtian-server keys"
        echo "2. 配置大模型密钥: 编辑 ${ENV_FILE} 填入 DEEPSEEK_API_KEY（或启动后在手机 App 内授权）并执行 lvtian-server restart"
        echo "3. 配置公网 HTTPS: 使用 Caddy 等反向代理将域名转发到 ${PROBE_URL_HOST}:${PORT_DETECTED}，云防火墙仅放行 22/80/443"
        if [ "${LINGER_STATE}" != "yes" ]; then
            echo "4. 开启退出不掉线: 请使用 sudo 执行: sudo loginctl enable-linger ${USER}"
        fi
    fi
else
    if [ "${IS_UPGRADE}" -eq 1 ]; then
        echo "🎉 Lvtian Server upgraded to v${PKG_VERSION} (${PKG_SHA:0:7})"
    else
        echo "🎉 Lvtian Server v${PKG_VERSION} (${PKG_SHA:0:7}) installation complete"
    fi
    echo "===================================================="
    echo "Install dir:   ${CURRENT_LINK} -> releases/${RELEASE_ID}"
    echo "Config dir:    ${CONFIG_DIR}"
    echo "Local listen:  http://${DISPLAY_HOST}:${PORT_DETECTED}"
    echo "CLI command:   ${BIN_DIR}/lvtian-server"

    case ":${PATH}:" in
        *":${BIN_DIR}:"*) ;;
        *)
            echo "Note: Add ${BIN_DIR} to PATH (e.g. append 'export PATH=\"${BIN_DIR}:\$PATH\"' to ~/.bashrc)"
            ;;
    esac

    if [ "${IS_UPGRADE}" -eq 0 ]; then
        LINGER_STATE="$(loginctl show-user "${USER}" -p Linger --value 2>/dev/null || true)"
        echo ""
        echo "Next steps after initial install:"
        echo "1. Add client key:     Add your mobile/desktop public key to ${CONFIG_DIR}/authorized_keys (or run ${BIN_DIR}/lvtian-server add-key \"<pubkey>\"); list keys with ${BIN_DIR}/lvtian-server keys"
        echo "2. Set model API key:  Edit ${ENV_FILE} to add DEEPSEEK_API_KEY (or authorize in the mobile app), then run lvtian-server restart"
        echo "3. Public HTTPS proxy: Forward your domain to ${PROBE_URL_HOST}:${PORT_DETECTED} via Caddy or another reverse proxy, allowing only ports 22/80/443 in the firewall"
        if [ "${LINGER_STATE}" != "yes" ]; then
            echo "4. Keep running after SSH logout: Run with sudo: sudo loginctl enable-linger ${USER}"
        fi
    fi
fi
echo "===================================================="
