ARG BASE_IMAGE=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
ARG APT_SNAPSHOT=20261123T000000Z
ARG TREZOR_FIRMWARE_REPO=https://github.com/trezor/trezor-firmware.git
ARG TREZOR_FIRMWARE_COMMIT=4289e23b317e98ab6a5e8237723e0cd57f44934c
ARG TROPIC_TVL_REPO=https://github.com/tropicsquare/ts-tvl.git
ARG TROPIC_TVL_COMMIT=c28a7d8865866baf442d53e01559e6d3fa87b9e4

FROM ${BASE_IMAGE} AS builder
ARG APT_SNAPSHOT
ARG TREZOR_FIRMWARE_REPO
ARG TREZOR_FIRMWARE_COMMIT
ARG TROPIC_TVL_REPO
ARG TROPIC_TVL_COMMIT

RUN printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s\nSuites: trixie trixie-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n' "${APT_SNAPSHOT}" > /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Check-Valid-Until=false update -qq \
    && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Check-Valid-Until=false install -y --no-install-recommends -qq \
      ca-certificates \
      git \
      python3 \
      python3-pip \
      python3-venv \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.lock tropic-build.lock tropic-requirements.lock /tmp/

# The Safe 7 (T3W1) emulator needs the Tropic01 secure-element model next to it. The model server comes from
# ts-tvl at the commit this firmware pins as its vendor/ts-tvl submodule, with the firmware's own model config.
RUN python3 -m venv /opt/trezor-venv \
    && /opt/trezor-venv/bin/pip install --no-cache-dir --require-hashes --no-deps -r /tmp/requirements.lock \
    && mkdir -p /tmp/trezor-firmware /opt/tropic \
    && cd /tmp/trezor-firmware \
    && git init -q \
    && git fetch -q --depth 1 "${TREZOR_FIRMWARE_REPO}" "${TREZOR_FIRMWARE_COMMIT}" \
    && git -c advice.detachedHead=false checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${TREZOR_FIRMWARE_COMMIT}" \
    && test "$(git ls-tree HEAD vendor/ts-tvl | cut -f1 | cut -d' ' -f3)" = "${TROPIC_TVL_COMMIT}" \
    && cp tests/tropic_model/firmware_config/current.yml /opt/tropic/model-config.yml \
    && /opt/trezor-venv/bin/pip install --no-cache-dir --no-deps --no-build-isolation ./python \
    && mkdir -p /tmp/ts-tvl \
    && cd /tmp/ts-tvl \
    && git init -q \
    && git fetch -q --depth 1 "${TROPIC_TVL_REPO}" "${TROPIC_TVL_COMMIT}" \
    && git -c advice.detachedHead=false checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${TROPIC_TVL_COMMIT}" \
    && cp -R tvl /opt/tropic/tvl \
    && python3 -m venv /opt/tropic-venv \
    && /opt/tropic-venv/bin/pip install --no-cache-dir --require-hashes --no-deps -r /tmp/tropic-build.lock \
    && /opt/tropic-venv/bin/pip install --no-cache-dir --require-hashes --no-deps --no-build-isolation -r /tmp/tropic-requirements.lock \
    && rm -rf /tmp/trezor-firmware /tmp/ts-tvl /tmp/requirements.lock /tmp/tropic-build.lock /tmp/tropic-requirements.lock

FROM ${BASE_IMAGE}
ARG APT_SNAPSHOT

RUN printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s\nSuites: trixie trixie-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n' "${APT_SNAPSHOT}" > /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Check-Valid-Until=false update -qq \
    && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Check-Valid-Until=false install -y --no-install-recommends -qq \
      python3 \
      libsdl2-2.0-0 \
      libsdl2-image-2.0-0 \
      libsdl3-0 \
      libsdl3-image0 \
      libusb-1.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /trezor /tmp/trezor-profile /tmp/trezor-screens

COPY --from=builder /opt/trezor-venv /opt/trezor-venv
COPY --from=builder /opt/tropic-venv /opt/tropic-venv
COPY --from=builder /opt/tropic /opt/tropic
COPY agent.py /trezor/agent.py

ENV PATH="/opt/trezor-venv/bin:${PATH}"
ENV PYTHONUNBUFFERED=1
EXPOSE 5050

ENTRYPOINT ["/opt/trezor-venv/bin/python", "/trezor/agent.py"]
