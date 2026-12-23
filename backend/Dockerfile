# MIA remote backend (FastAPI + MNE + PyTorch CUDA runtime)
# Build context: repository root (see docker-compose.yml)
FROM pytorch/pytorch:2.4.1-cuda12.1-cudnn9-runtime

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    MIA_BACKEND_HOST=0.0.0.0 \
    MIA_BACKEND_PORT=8787 \
    MIA_BACKEND_DEVICE=auto \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility

WORKDIR /app

COPY backend/requirements-server.txt /app/backend/requirements-server.txt
RUN pip install --no-cache-dir -r /app/backend/requirements-server.txt

COPY backend/server /app/backend/server
COPY backend/governance /app/backend/governance
COPY backend/eeg_dicom /app/backend/eeg_dicom
COPY backend/ai_platform /app/backend/ai_platform
COPY backend/pytorch_models /app/backend/pytorch_models
COPY backend/pytorch_workbench /app/backend/pytorch_workbench
COPY backend/training /app/backend/training
COPY backend/eeg_analysis /app/backend/eeg_analysis
COPY backend/eeg_offline_foundation /app/backend/eeg_offline_foundation
COPY backend/denoising /app/backend/denoising
COPY backend/deployment /app/backend/deployment
COPY backend/preprocessing_contract /app/backend/preprocessing_contract
COPY backend/interpretability /app/backend/interpretability
COPY backend/model_trust /app/backend/model_trust
COPY backend/eeg_patterns /app/backend/eeg_patterns
COPY backend/streaming /app/backend/streaming
COPY models /app/models
COPY datasets /app/datasets

RUN useradd --create-home --uid 10001 mia \
    && mkdir -p /data \
    && chown -R mia:mia /app /data

USER mia

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8787/health', timeout=4).status == 200 else 1)"]

CMD ["python", "-m", "uvicorn", "backend.server.app:app", "--host", "0.0.0.0", "--port", "8787"]
