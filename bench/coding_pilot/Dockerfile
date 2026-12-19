# Immutable lightweight Phase 1 Docker base image for Repo Wizard coding pilot.
# Build target: linux/amd64 (matches staged Linux amd64 /opt/solver/{codex,rw,rg} and rw-guest-helper).
# Phase 1 scope:
#   - NativeTasksAdapter: python + typescript (Node 24 native `node --test tests/*.test.ts`).
#   - AiderPolyglotAdapter: python only (`pytest`). JS/TS Polyglot requires upstream Aider
#     `npm-test.sh` unskipping (`xtest`/`xit`) + prewarmed per-exercise node_modules, and Java
#     requires offline Gradle cache prewarming; both are gated off until an extended image exists.
# Security invariant: NEVER pre-create /opt/solver, /opt/rw-transport, or /run/broker in this
# image. Those paths exist ONLY as read-only mounts or runtime /tmp dirs in solve containers so
# fresh grading containers pass strict zero-mount isolation checks.
# Build command (run after Challenge v9.0 finishes):
#   docker build --platform=linux/amd64 -t rw-coding-pilot:v1 -f bench/coding_pilot/Dockerfile bench/coding_pilot
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_INDEX=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    npm_config_offline=true \
    npm_config_update_notifier=false \
    npm_config_audit=false \
    npm_config_fund=false

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        procps \
        python3 \
        python3-pytest \
        ripgrep \
    && rm -rf /var/lib/apt/lists/*

# Prewarm TypeScript tooling while network is available at build time.
# Runtime solve and grade containers execute strictly under --network=none.
RUN npm_config_offline=false npm install -g --no-audit --no-fund \
        tsx@4.19.3 \
        typescript@5.8.2 \
        vitest@3.1.1 \
    && npm cache clean --force \
    && mkdir -p /workspace

# Verify offline toolchain readiness during build so image digests are self-certifying.
RUN python3 --version \
    && python3 -m pytest --version \
    && node --version \
    && tsx --version \
    && tsc --version \
    && vitest --version \
    && git --version \
    && rg --version

WORKDIR /workspace
CMD ["sleep", "3600"]
