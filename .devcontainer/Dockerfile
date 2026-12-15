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
