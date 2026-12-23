ARG NVIDIA_PYTORCH_BASE_IMAGE=swr.cn-southwest-2.myhuaweicloud.com/ictrek/nvidia-pytorch:arm_25.08-py3

FROM ${NVIDIA_PYTORCH_BASE_IMAGE} AS sd-cpp-builder
ARG GITHUB_ACCELERATOR=https://gh-proxy.com/
ARG SD_CPP_REF=addada676a2a1f23b49c69ad416185b72b74084d
ARG GGML_REF=a40bdf1511f543cf722e34be2378e80351c90835
ARG SD_CPP_CMAKE_ARGS="-DSD_CUDA=ON -DSD_WEBP=ON -DSD_WEBM=ON -DSD_USE_SYSTEM_WEBP=ON -DSD_CUDA_CUTLASS_PATH="
WORKDIR /tmp
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl build-essential cmake pkg-config tar libwebp-dev && rm -rf /var/lib/apt/lists/*
COPY docker/install_sd_cpp.sh /usr/local/bin/install_sd_cpp.sh
RUN chmod +x /usr/local/bin/install_sd_cpp.sh && SD_CPP_INSTALL_DIR=/opt/sd-cpp SD_CPP_SKIP_VERIFY=true /usr/local/bin/install_sd_cpp.sh

FROM ${NVIDIA_PYTORCH_BASE_IMAGE}
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    IMAGE_STUDIO_MOCK_WHEN_RUNTIME_MISSING=false
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates ffmpeg libgomp1 libwebp7 libwebpmux3 libwebpdemux2 && rm -rf /var/lib/apt/lists/*
COPY --from=sd-cpp-builder /opt/sd-cpp/bin/sd-cli /usr/local/bin/sd-cli
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
EXPOSE 5000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "5000"]
