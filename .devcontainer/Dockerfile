# Dev container for soroban-budget-action (#191): the tools CI and the examples use, at the
# versions they use, so a contributor can build, test and compare dist/ without installing them.
#
# Pinned so that two people building it get the same tools: the image by digest, each download by
# version and SHA-256. Dependabot proposes new image digests (the docker entry in
# .github/dependabot.yml); bump the versions below by hand, with their checksums from the release.

# Node 24 (the Action's runtime, runs.using: node24) on Debian bookworm, multi-arch index digest.
FROM mcr.microsoft.com/devcontainers/javascript-node:24-bookworm@sha256:3c8ce4987c62687416c86d803e2bef2a193ed25b370ed4378992c3b154dd65d5

# jq builds fixture entries in examples/build-fixture.sh; ShellCheck checks that script; the
# Stellar CLI binary links libdbus-1 (for the system keyring).
RUN apt-get update \
 && apt-get install -y --no-install-recommends jq shellcheck libdbus-1-3 \
 && rm -rf /var/lib/apt/lists/*

# Rust with the wasm32v1-none target, to build the contracts the examples measure. rustup-init
# 1.29.4 from static.rust-lang.org; checksums from its .sha256 files.
ARG RUSTUP_VERSION=1.29.4
ARG RUST_VERSION=1.100.1
ARG RUSTUP_SHA256_X86_64=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13
ARG RUSTUP_SHA256_AARCH64=62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sum="$RUSTUP_SHA256_X86_64" ;; \
      aarch64) sum="$RUSTUP_SHA256_AARCH64" ;; \
      *) echo "no rustup-init checksum for $arch" >&2; exit 1 ;; \
    esac; \
    curl --proto '=https' --tlsv1.2 -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/${arch}-unknown-linux-gnu/rustup-init"; \
    echo "$sum  /tmp/rustup-init" | sha256sum -c -; \
    chmod +x /tmp/rustup-init; \
    /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "$RUST_VERSION" --target wasm32v1-none; \
    rm /tmp/rustup-init; \
    chmod -R a+w "$RUSTUP_HOME" "$CARGO_HOME"; \
    rustc --version; cargo --version

# Stellar CLI 28.1.0, the version the examples install (stellar/stellar-cli@v28.1.0). Checksums
# are the release assets' digests on GitHub.
ARG STELLAR_CLI_VERSION=28.1.0
ARG STELLAR_SHA256_X86_64=c1680deee94301d33ada7a17f98411e642a4248c727afbd2e43050d345746462
ARG STELLAR_SHA256_AARCH64=b1e6ab53b0dd673400110fbd665a525cd0a969449943a2990a782f20cc7abe98
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sum="$STELLAR_SHA256_X86_64" ;; \
      aarch64) sum="$STELLAR_SHA256_AARCH64" ;; \
      *) echo "no Stellar CLI checksum for $arch" >&2; exit 1 ;; \
    esac; \
    file="stellar-cli-${STELLAR_CLI_VERSION}-${arch}-unknown-linux-gnu.tar.gz"; \
    curl --proto '=https' --tlsv1.2 -fsSLo "/tmp/$file" "https://github.com/stellar/stellar-cli/releases/download/v${STELLAR_CLI_VERSION}/$file"; \
    echo "$sum  /tmp/$file" | sha256sum -c -; \
    tar -xzf "/tmp/$file" -C /usr/local/bin stellar; \
    rm "/tmp/$file"; \
    stellar --version
