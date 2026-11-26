FROM debian:13-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

ARG CALIBRE_VERSION=9.19.0
ARG CALIBRE_SHA256=35c1cbda1a2548aceeb89cb0a4be47a36025b5dc102ac046f7eaf98ba46a452d

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl python3 xz-utils poppler-utils libegl1 libglx0 libopengl0 libxcb-cursor0 libxkbcommon0 \
    && rm -rf /var/lib/apt/lists/* \
    && curl --fail --location --proto '=https' --tlsv1.2 \
      "https://github.com/kovidgoyal/calibre/releases/download/v${CALIBRE_VERSION}/calibre-${CALIBRE_VERSION}-x86_64.txz" \
      --output /tmp/calibre.txz \
    && printf '%s  %s\n' "$CALIBRE_SHA256" /tmp/calibre.txz | sha256sum --check --strict \
    && mkdir -p /opt/calibre \
    && tar -xJf /tmp/calibre.txz -C /opt/calibre \
    && rm /tmp/calibre.txz \
    && useradd --system --uid 1000 --home-dir /nonexistent --shell /usr/sbin/nologin converter \
    && mkdir -p /jobs /work \
    && chown converter:converter /jobs /work

COPY --chown=converter:converter worker.py /app/worker.py
USER converter
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 HOME=/work/home TMPDIR=/work/tmp CALIBRE_CONFIG_DIRECTORY=/work/config
CMD ["python3", "/app/worker.py"]
