# Standalone Task 0 image. No fleet/compose integration.
FROM python:3.12-slim
ARG GECKODRIVER_VERSION=0.37.1
# Mozilla's x86_64/amd64 asset is named linux64; ARM64 is linux-aarch64.
ARG GECKODRIVER_ARCH=linux64
RUN apt-get update && apt-get install -y --no-install-recommends \
    libgtk-3-0 libasound2 libx11-xcb1 libnss3 libdbus-glib-1-2 libxt6 \
    wget ca-certificates nodejs npm fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir "camoufox[geoip]==0.5.8"
RUN camoufox fetch
RUN wget -q "https://github.com/mozilla/geckodriver/releases/download/v${GECKODRIVER_VERSION}/geckodriver-v${GECKODRIVER_VERSION}-${GECKODRIVER_ARCH}.tar.gz" \
    -O /tmp/geckodriver.tar.gz \
    && tar -xzf /tmp/geckodriver.tar.gz -C /usr/local/bin \
    && rm /tmp/geckodriver.tar.gz \
    && chmod +x /usr/local/bin/geckodriver && geckodriver --version
WORKDIR /spike
RUN npm init -y >/dev/null 2>&1 && npm install --no-audit --no-fund --save-exact ws@8.18.3
# camoufox fetch lands the browser under a VERSIONED dir, not at .cache/camoufox/camoufox.
# Resolve the active version from config.json so the path survives browser updates.
RUN ACTIVE=$(python3 -c "import json;print(json.load(open('/root/.cache/camoufox/config.json'))['active_version'])") \
    && BIN="/root/.cache/camoufox/${ACTIVE}/camoufox-bin" \
    && test -x "$BIN" && echo "RESOLVED_CAMOUFOX_BIN=$BIN"
ENV CAMOUFOX_BIN=/root/.cache/camoufox/browsers/official/156.0.1-beta.36-72637885/camoufox-bin
COPY spike_bidi.mjs /spike/spike_bidi.mjs
CMD ["node", "/spike/spike_bidi.mjs"]
