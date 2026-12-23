# Standalone MIA EEG Research Demo — CPU image
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    MIA_EEG_DEMO_DATA_ROOT=/data \
    MIA_EEG_DEMO_MAX_UPLOAD_MB=50

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY eeg_demo/requirements.txt /app/eeg_demo/requirements.txt
# CPU-only PyTorch wheel (no CUDA libraries or GPU runtime required).
RUN pip install --index-url https://download.pytorch.org/whl/cpu "torch>=2.4,<3" \
    && pip install -r /app/eeg_demo/requirements.txt

COPY backend /app/backend
COPY eeg_demo /app/eeg_demo

RUN useradd --create-home --uid 10001 mia \
    && mkdir -p /data \
    && chown -R mia:mia /app /data

USER mia

EXPOSE 8000

HEALTHCHECK --interval=20s --timeout=5s --start-period=20s --retries=5 \
    CMD ["python", "-c", "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4).status == 200 else 1)"]

CMD ["python", "-m", "uvicorn", "eeg_demo.server:app", "--host", "0.0.0.0", "--port", "8000"]
