FROM debian:stable-slim

# python3 and python3-cryptography are for test/verify_vectors.py, the deliberately independent second
# implementation check (AGENTS.md). They come from apt so the project needs no pip or virtualenv.

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        jq \
        python3 \
        python3-cryptography \
        sudo \
    && rm -rf /var/lib/apt/lists/*

# actionlint checks .github/workflows/*.yml: syntax, expressions, action inputs and, through shellcheck, the
# shell in each `run:` step. Neither is in Debian at a current version, so both come from their GitHub
# releases, pinned and checked by SHA-256. actionlint's sums are from its published checksums file;
# shellcheck publishes none, so its sums were recorded on 2026-12-15 from the release downloads.
# To update: change the versions and sums here and in .devcontainer/versions.json
# (.devcontainer/check-versions.sh reports when they fall behind).
ARG ACTIONLINT_VERSION=1.7.12
ARG ACTIONLINT_SHA256_AMD64=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
ARG ACTIONLINT_SHA256_ARM64=325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6
ARG SHELLCHECK_VERSION=0.12.0
ARG SHELLCHECK_SHA256_AMD64=11b3672390576d2dc9d7172d52d51a90f917100b07e0f840a1a96bcc6bc9294e
ARG SHELLCHECK_SHA256_ARM64=67c620344c90f87fe229844d537bc45499c9e6bb93efeb136d0ccf05b6f51aed

RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
        amd64) al_sum="$ACTIONLINT_SHA256_AMD64"; sc_arch=x86_64; sc_sum="$SHELLCHECK_SHA256_AMD64" ;; \
        arm64) al_sum="$ACTIONLINT_SHA256_ARM64"; sc_arch=aarch64; sc_sum="$SHELLCHECK_SHA256_ARM64" ;; \
        *) echo "no actionlint/shellcheck build pinned for $arch" >&2; exit 1 ;; \
    esac; \
    tmp="$(mktemp -d)"; \
    curl -fsSL -o "$tmp/actionlint.tar.gz" \
        "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/actionlint_${ACTIONLINT_VERSION}_linux_${arch}.tar.gz"; \
    echo "$al_sum  $tmp/actionlint.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/actionlint.tar.gz" -C /usr/local/bin actionlint; \
    curl -fsSL -o "$tmp/shellcheck.tar.gz" \
        "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.linux.${sc_arch}.tar.gz"; \
    echo "$sc_sum  $tmp/shellcheck.tar.gz" | sha256sum -c -; \
    tar -xzf "$tmp/shellcheck.tar.gz" -C "$tmp"; \
    install -m 0755 "$tmp/shellcheck-v${SHELLCHECK_VERSION}/shellcheck" /usr/local/bin/shellcheck; \
    rm -rf "$tmp"
