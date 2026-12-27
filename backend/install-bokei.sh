#!/bin/sh
# Installs the pinned line counter. The one place its version and checksums live:
# the Dockerfiles and CI run this, and ENGINE_VERSION in src/analyzer/engine.rs
# is tested against it. Usage: sh install-bokei.sh PREFIX  (PREFIX/bin/bokei)
set -eu

BOKEI_VERSION=0.2.0

case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) target=linux-x86_64 sha256=945726e382575f405f67cee418044593627f76adae037246d10faf59cd864643 ;;
    Linux-aarch64 | Linux-arm64) target=linux-arm64 sha256=94693b688edda4a1bcc2a7a502d5f09c9eb81ef6a099f35c78a54d9b78b0a5ff ;;
    Darwin-arm64) target=macos-arm64 sha256=41428bb7c98ae16b81eaa85b98603196dc7ec1cf501b0f1c6cbb9fab1cc7e7c3 ;;
    *) echo "no bokei $BOKEI_VERSION build for $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

prefix=${1:?usage: install-bokei.sh PREFIX}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl --fail --silent --show-error --location --retry 3 --max-time 120 \
    -o "$work/bokei.tar.gz" \
    "https://github.com/huanglizhuo/blood-tokei/releases/download/v$BOKEI_VERSION/bokei-$target.tar.gz"

if command -v sha256sum >/dev/null 2>&1; then
    echo "$sha256  $work/bokei.tar.gz" | sha256sum -c -
else
    echo "$sha256  $work/bokei.tar.gz" | shasum -a 256 -c -
fi

tar -xzf "$work/bokei.tar.gz" -C "$work"
mkdir -p "$prefix/bin" "$prefix/share/licenses/bokei"
install -m 0755 "$work/bokei-$target/bokei" "$prefix/bin/bokei"
install -m 0644 "$work/bokei-$target"/LICENCE-* "$prefix/share/licenses/bokei/"
