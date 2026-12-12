#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Split the synthetic muxed fixture so hls.js must load the selected audio playlist.
for kind in audio video; do
  cat ../initialization-segment.mp4 ../media-segment.m4s |
    "${FFMPEG:-ffmpeg}" -nostdin -loglevel error -y -i pipe:0 -map "0:${kind:0:1}:0" \
      -c copy -f hls -hls_segment_type fmp4 -hls_time 11 -hls_playlist_type vod \
      -hls_fmp4_init_filename "$kind-init.mp4" -hls_segment_filename "$kind-segment%d.m4s" "$kind.m3u8"
done
