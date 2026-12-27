FROM rust:1.100.1-bookworm AS builder
WORKDIR /app
# The line counter, fetched at its pinned version and checksum.
COPY install-bokei.sh ./
RUN sh install-bokei.sh /opt/bokei
COPY Cargo.toml Cargo.lock ./
COPY assets ./assets
COPY src ./src
# Release tag baked into the x-octocounts-build response header (see main.rs).
ARG OCTOCOUNTS_BUILD=dev
ENV OCTOCOUNTS_BUILD=$OCTOCOUNTS_BUILD
RUN cargo build --release --locked

FROM debian:bookworm-slim
# The OG renderer embeds DejaVu Sans Mono (see backend/assets/fonts), so the
# runtime image no longer needs fonts-dejavu-core or fontconfig.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder /opt/bokei/ /usr/local/
COPY --from=builder /app/target/release/octocount-service /usr/local/bin/octocount-service
ENV BIND_ADDR=0.0.0.0:8080
# Under mimalloc, transparent huge pages cost over 10% of CPU in kernel compaction.
ENV MIMALLOC_ALLOW_THP=0
EXPOSE 8080
CMD ["octocount-service"]
