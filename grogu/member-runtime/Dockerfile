FROM ubuntu@sha256:cd04f18ea6639206fcecf4c148bde909cd08098e1d0569117c2af59242059558 AS base

COPY ubuntu.sources /etc/apt/sources.list.d/ubuntu.sources
COPY apt-releases.sha256 /tmp/apt-releases.sha256
RUN test "$(dpkg --print-architecture)" = arm64 \
    && rm -f /etc/apt/sources.list \
    && printf 'Acquire::Languages "none";\nAcquire::IndexTargets::deb::DEP-11::DefaultEnabled "false";\n' > /etc/apt/apt.conf.d/99member-build

FROM base AS plan
RUN --mount=type=bind,source=artifacts/apt-repo,target=/opt/artifacts/apt-repo \
    (cd /opt/artifacts/apt-repo/dists && sha256sum --check /tmp/apt-releases.sha256) \
    && apt-get update \
    && apt-get --print-uris --yes --no-install-recommends install \
       bash python3 ca-certificates fonts-liberation libatomic1 \
       libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
       libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 \
       libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
       libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 python3-venv xauth xvfb xz-utils unzip > /apt-plan.txt

FROM scratch AS apt-plan
COPY --from=plan /apt-plan.txt /apt-plan.txt

FROM base AS system
RUN --mount=type=bind,source=artifacts/apt-repo,target=/opt/artifacts/apt-repo \
    (cd /opt/artifacts/apt-repo/dists && sha256sum --check /tmp/apt-releases.sha256) \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
       bash python3 ca-certificates fonts-liberation libatomic1 \
       libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
       libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 \
       libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
       libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 xauth xvfb \
    && dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\n' > /opt/system-packages.tsv \
    && rm -rf /var/lib/apt/lists/* \
    && rm /tmp/apt-releases.sha256

FROM system AS build
RUN --mount=type=bind,source=artifacts/apt-repo,target=/opt/artifacts/apt-repo \
    apt-get update \
    && apt-get install -y --no-install-recommends xz-utils unzip python3-venv
WORKDIR /tmp/artifacts
COPY artifacts.sha256 ./
RUN --mount=type=bind,source=artifacts/binaries,target=/tmp/artifacts/binaries \
    cd binaries && sha256sum --check ../artifacts.sha256 \
    && mkdir /tmp/node /opt/chromium \
    && tar -xJf node-v26.13.1-linux-arm64.tar.xz --strip-components=1 -C /tmp/node \
    && unzip -q chrome-linux-arm64.zip -d /opt/chromium
ENV PATH="/tmp/node/bin:${PATH}" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
WORKDIR /opt/member-runtime
COPY package.json package-lock.json requirements.txt ./
COPY browser-tool-catalog.json generate-browser-tool-catalog.mjs ./
RUN --mount=type=bind,source=artifacts/npm-cache,target=/tmp/npm-seed \
    --mount=type=bind,source=artifacts/wheels,target=/tmp/wheels \
    cp -a /tmp/npm-seed /tmp/npm-cache \
    && npm ci --offline --cache /tmp/npm-cache --omit=dev --ignore-scripts --no-audit --no-fund \
    && node generate-browser-tool-catalog.mjs --check \
    && python3 -m venv /tmp/build-python \
    && /tmp/build-python/bin/python -m pip install \
       --disable-pip-version-check --no-cache-dir --no-compile \
       --no-index --find-links /tmp/wheels \
       --require-hashes --only-binary=:all: --target /opt/python-site \
       -r requirements.txt \
    && find /opt/member-runtime /opt/python-site /opt/chromium /tmp/node/bin/node \
       ! -type l -perm /022 -exec chmod go-w {} +

FROM system AS runtime
LABEL ai.grogu.native-sdk-cache="1"
COPY --from=build /tmp/node/bin/node /usr/local/bin/node
COPY --from=build /opt/member-runtime /opt/member-runtime
COPY --from=build /opt/python-site /opt/python-site
COPY --from=build /opt/chromium /opt/chromium
COPY --chmod=0644 smoke.py smoke.mjs browser-process.mjs copilot-assistant-text.mjs copilot-base-tools.mjs copilot-turn.mjs copilot-turn-proof.mjs copilot-control-proof.mjs /opt/member-runtime/
COPY --chmod=0644 attachment-image-limits.mjs copilot-native-seats.mjs copilot-native-session.mjs copilot-native-sparky.mjs copilot-sdk-timing.mjs copilot-tool-details.mjs /opt/member-runtime/
COPY travel/ /opt/member-runtime/travel/
COPY automations/ /opt/member-runtime/automations/
COPY shopping/ /opt/member-runtime/shopping/
COPY system-admin/ /opt/member-runtime/system-admin/
COPY --chmod=0644 browser-window-manager.py browser-mcp-watchdog.mjs browser-script-telemetry.mjs browser-page-setup.mjs /opt/member-runtime/
RUN ! command -v python \
    && ln -s /usr/bin/python3 /usr/local/bin/python \
    && python --version \
    && groupadd --gid 10001 member \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /work/home --shell /bin/bash member \
    && mkdir /work \
    && chmod go-w /opt \
    && chmod 0555 /work
ENV HOME=/work/home TMPDIR=/work \
    PYTHONPATH=/opt/python-site PYTHONDONTWRITEBYTECODE=1 \
    OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
USER 10001:10001
WORKDIR /work
CMD ["/bin/bash"]
