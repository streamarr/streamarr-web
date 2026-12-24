#!/usr/bin/env bash
# Writes the muxed HLS fixture beside this script: ten seconds of black 720p H.264 and silent
# stereo AAC, as an fMP4 initialization segment and one media segment. Then writes the separate
# renditions that renditions/generate.sh splits from it. Needs an FFmpeg built with libx264.
set -euo pipefail
cd "$(dirname "$0")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Both tracks must start at zero, or hls.js seeks over the gap and can freeze WebKit on Linux (#304).
# FFmpeg's AAC encoder starts 1024 samples early, which would start the video 21 ms late. B-frames
# would start both tracks two frames late, so -bf 0 leaves them out.
drop_priming='noise=drop=not(n)'

"${FFMPEG:-ffmpeg}" -nostdin -loglevel error \
  -f lavfi -i color=black:size=1280x720:rate=1:duration=10 \
  -f lavfi -i anullsrc=sample_rate=48000:channel_layout=stereo -t 10 \
  -c:v libx264 -profile:v high -level 3.1 -pix_fmt yuv420p -bf 0 \
  -c:a aac -b:a 128k -bsf:a "$drop_priming" -map_metadata -1 \
  -fflags +bitexact -flags:v +bitexact -flags:a +bitexact \
  -f hls -hls_time 10 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename "$work/segment%d.m4s" \
  "$work/stream.m3u8"
mv "$work/init.mp4" initialization-segment.mp4
mv "$work/segment0.m4s" media-segment.m4s
renditions/generate.sh
