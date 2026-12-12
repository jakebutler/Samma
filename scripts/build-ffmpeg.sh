#!/usr/bin/env bash
# Build on the target Mac. The output directory also holds the corresponding source.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:-"$root/dist/ffmpeg"}
mkdir -p "$out"
out=$(cd "$out" && pwd)
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) arch=arm64 ;;
  Darwin-x86_64) arch=x64 ;;
  *) echo "Expected a macOS arm64 or x64 builder" >&2; exit 1 ;;
esac
name=ffmpeg-darwin-$arch
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
jobs=$(sysctl -n hw.ncpu)
export MACOSX_DEPLOYMENT_TARGET=12.0
export PKG_CONFIG_LIBDIR="$work/deps/lib/pkgconfig"
unset PKG_CONFIG_PATH

fetch() {
  local archive="$out/${1##*/}"
  if [[ ! -f "$archive" ]]; then
    curl --fail --location --retry 3 --output "$archive" "$1"
  fi
  echo "$2  $archive" | shasum -a 256 --check
  tar xf "$archive"
}
fetch https://ffmpeg.org/releases/ffmpeg-8.1.4.tar.xz 8155bdaf6640bfcec206d543a152832d1737a225eb64edf7d9e4f912f0f04bac
fetch https://downloads.xiph.org/releases/opus/opus-1.5.2.tar.gz 65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1
fetch https://deb.debian.org/debian/pool/main/l/lame/lame_3.100.orig.tar.gz ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e

build_library() (
  cd "$1"
  shift
  ./configure --prefix="$work/deps" --enable-static --disable-shared "$@"
  make -j"$jobs"
  make install
)
build_library opus-1.5.2 --disable-doc --disable-extra-programs
# LAME's config.guess predates Apple Silicon.
build_library lame-3.100 --build="$(opus-1.5.2/config.guess)" --disable-frontend --disable-decoder

cd ffmpeg-8.1.4
flags=(
  --disable-everything --disable-autodetect --disable-network --disable-devices
  --disable-avdevice --disable-ffplay --disable-ffprobe --disable-doc --disable-debug
  --enable-static --disable-shared --enable-ffmpeg --extra-version=LGPL-2.1-or-later
  --extra-cflags=-I../deps/include --extra-ldflags=-L../deps/lib
  --enable-libmp3lame --enable-libopus
  --enable-protocol=file
  --enable-demuxer=wav,w64,mp3,aac,ac3,aiff,au,ogg,flac,wv,ape,mov,matroska,amr,asf,caf,avi,mpegps,mpegts
  --enable-parser=aac,aac_latm,ac3,flac,mpegaudio,opus,vorbis
  --enable-decoder=aac,aac_latm,ac3,eac3,alac,amrnb,amrwb,ape,flac,mp1float,mp2float,mp3float,opus,vorbis,wavpack
  --enable-decoder=wmav1,wmav2,wmapro,wmalossless,wmavoice,adpcm_ima_wav,adpcm_ima_qt,adpcm_ms
  --enable-decoder=pcm_u8,pcm_s8,pcm_alaw,pcm_mulaw,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be
  --enable-encoder=pcm_s16le,libmp3lame,libopus
  --enable-filter=aresample,aformat,apad,concat
  --enable-muxer=wav,pcm_s16le,mp3,segment,webm,opus,ogg,ipod,mp4,mov,adts,null
  --enable-bsf=aac_adtstoasc
)
if [[ "$arch" == x64 ]]; then flags+=(--disable-x86asm); fi
printf './configure' > "$out/$name.configure.txt"
printf ' %s' "${flags[@]}" >> "$out/$name.configure.txt"
printf '\n' >> "$out/$name.configure.txt"
./configure "${flags[@]}"
grep -F 'FFMPEG_LICENSE "LGPL version 2.1 or later"' config.h
make -j"$jobs" ffmpeg
cp ffmpeg "$out/$name"
lipo "$out/$name" -verify_arch "$(uname -m)"
otool -L "$out/$name"
if otool -L "$out/$name" | tail -n +2 | grep -Ev '^[[:space:]]+(/usr/lib/|/System/Library/)'; then
  echo 'Unexpected dynamic dependency' >&2
  exit 1
fi
node "$root/scripts/verify-ffmpeg.js" "$out/$name"
