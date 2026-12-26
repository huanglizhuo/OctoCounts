#!/bin/sh
# Installs the pinned line counter. The one place its version and checksums live:
# the Dockerfiles and CI run this, and ENGINE_VERSION in src/analyzer/engine.rs
# is tested against it. Usage: sh install-bokei.sh PREFIX  (PREFIX/bin/bokei)
set -eu

BOKEI_VERSION=0.1.0

case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) target=linux-x86_64 sha256=78085125ee53c8828d88ded0033de19e8bd99fdc195163e99705323eedfd40f2 ;;
    Linux-aarch64 | Linux-arm64) target=linux-arm64 sha256=92ea0379bab1adb8c2eab76f525689eb9d5b9ec2611748481fac98991f9a41c1 ;;
    Darwin-arm64) target=macos-arm64 sha256=23a6fb9cd40ac99c7cae88333ec3deb832a1887fa567ce58a7f382c8882687f3 ;;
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
