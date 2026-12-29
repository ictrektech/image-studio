#!/bin/sh
set -eu

SD_CPP_REF="${SD_CPP_REF:-addada676a2a1f23b49c69ad416185b72b74084d}"
GGML_REF="${GGML_REF:-a40bdf1511f543cf722e34be2378e80351c90835}"
LIBWEBM_REF="${LIBWEBM_REF:-5bf12267eea773a32fcf4949de52b0add158a8d5}"
GITHUB_ACCELERATOR="${GITHUB_ACCELERATOR-https://gh-proxy.com/}"
# GitHub 镜像加速候选列表（空格分隔），按顺序快速探测，慢镜像自动跳过
SD_CPP_GITHUB_MIRRORS="${SD_CPP_GITHUB_MIRRORS:-https://ghfast.top/ https://ghproxy.net/}"
SD_CPP_INSTALL_DIR="${SD_CPP_INSTALL_DIR:-/opt/sd-cpp}"
# 只装 sd-cli，不构建 sd-server 的 pnpm 前端
SD_CPP_CMAKE_ARGS="${SD_CPP_CMAKE_ARGS:--DSD_WEBP=OFF -DSD_WEBM=OFF -DSD_SERVER_BUILD_FRONTEND=OFF -DSD_CUDA_CUTLASS_PATH=}"
SD_CPP_BUILD_JOBS="${SD_CPP_BUILD_JOBS:-$(nproc)}"
SD_CPP_SKIP_VERIFY="${SD_CPP_SKIP_VERIFY:-false}"
SD_CPP_DOWNLOAD_ATTEMPTS="${SD_CPP_DOWNLOAD_ATTEMPTS:-8}"
SD_CPP_MIRROR_SPEED_LIMIT="${SD_CPP_MIRROR_SPEED_LIMIT:-8192}"

work_dir="/tmp/sd-cpp-build"

mirror_url() {
  url="$1"
  mirror="$2"
  if [ -z "$mirror" ]; then
    printf '%s\n' "$url"
    return
  fi
  case "$mirror" in
    */) printf '%s%s\n' "$mirror" "$url" ;;
    *) printf '%s/%s\n' "$mirror" "$url" ;;
  esac
}

download() {
  url="$1"
  output="$2"
  mirrors="${GITHUB_ACCELERATOR:-} ${SD_CPP_GITHUB_MIRRORS:-}"

  # 第一轮：依次尝试各镜像，仅剔除连接失败或长时间接近停滞的镜像
  for mirror in $mirrors; do
    [ -n "$mirror" ] || continue
    full_url="$(mirror_url "$url" "$mirror")"
    echo "Downloading ${full_url} (mirror probe)" >&2
    status=0
    curl -L --fail --connect-timeout 15 --speed-time 60 --speed-limit "$SD_CPP_MIRROR_SPEED_LIMIT" \
      -C - -o "$output" "$full_url" || status=$?
    if [ -s "$output" ] && gzip -t "$output" 2>/dev/null; then
      return 0
    fi
    if [ "$status" -eq 0 ] || [ "$status" -eq 33 ]; then
      rm -f "$output"
    else
      echo "Mirror ${mirror} failed (curl exit ${status})" >&2
    fi
  done

  # 第二轮：镜像都慢或失败时，用不限速的持久重试（支持断点续传，最后尝试直连）
  attempt=1
  while [ "$attempt" -le "$SD_CPP_DOWNLOAD_ATTEMPTS" ]; do
    for mirror in $mirrors ""; do
      full_url="$(mirror_url "$url" "$mirror")"
      echo "Downloading ${full_url} (attempt ${attempt}/${SD_CPP_DOWNLOAD_ATTEMPTS})" >&2
      status=0
      curl -L --fail --connect-timeout 20 --speed-time 120 --speed-limit 256 \
        -C - -o "$output" "$full_url" || status=$?
      if [ -s "$output" ] && gzip -t "$output" 2>/dev/null; then
        return 0
      fi
      # 服务端不支持断点续传（33）或返回了不完整但状态成功的响应时，清空重下。
      if [ "$status" -eq 0 ] || [ "$status" -eq 33 ]; then
        rm -f "$output"
      else
        echo "Download interrupted (curl exit ${status}), will resume" >&2
      fi
    done

    attempt=$((attempt + 1))
    if [ "$attempt" -le "$SD_CPP_DOWNLOAD_ATTEMPTS" ]; then
      sleep 2
    fi
  done

  echo "Failed to download ${url} after ${SD_CPP_DOWNLOAD_ATTEMPTS} attempts" >&2
  return 1
}

rm -rf "$work_dir"
mkdir -p "$work_dir/src" "$SD_CPP_INSTALL_DIR/bin"

download "https://github.com/leejet/stable-diffusion.cpp/archive/${SD_CPP_REF}.tar.gz" "$work_dir/sd.tar.gz"
tar -xzf "$work_dir/sd.tar.gz" -C "$work_dir/src" --strip-components=1

rm -rf "$work_dir/src/ggml"
mkdir -p "$work_dir/src/ggml"
download "https://github.com/leejet/ggml/archive/${GGML_REF}.tar.gz" "$work_dir/ggml.tar.gz"
tar -xzf "$work_dir/ggml.tar.gz" -C "$work_dir/src/ggml" --strip-components=1

rm -rf "$work_dir/src/thirdparty/libwebm"
mkdir -p "$work_dir/src/thirdparty/libwebm"
download "https://github.com/webmproject/libwebm/archive/${LIBWEBM_REF}.tar.gz" "$work_dir/libwebm.tar.gz"
tar -xzf "$work_dir/libwebm.tar.gz" -C "$work_dir/src/thirdparty/libwebm" --strip-components=1

# shellcheck disable=SC2086
cmake -S "$work_dir/src" -B "$work_dir/build" -DCMAKE_BUILD_TYPE=Release $SD_CPP_CMAKE_ARGS
cmake --build "$work_dir/build" --config Release -j"$SD_CPP_BUILD_JOBS"
install -m 0755 "$work_dir/build/bin/sd-cli" "$SD_CPP_INSTALL_DIR/bin/sd-cli"
if [ "$SD_CPP_SKIP_VERIFY" != "true" ]; then
  "$SD_CPP_INSTALL_DIR/bin/sd-cli" --help >/dev/null
fi
