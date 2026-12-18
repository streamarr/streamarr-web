#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Twelve seconds of black video and silent stereo audio as separate renditions, each cut into two
# six-second segments, so that playback crosses a segment boundary.
"${FFMPEG:-ffmpeg}" -nostdin -loglevel error -y -f lavfi -i color=c=black:s=320x180:r=25 -t 12 \
  -c:v libx264 -profile:v high -level 3.1 -pix_fmt yuv420p -g 50 -keyint_min 50 -sc_threshold 0 \
  -f hls -hls_segment_type fmp4 -hls_time 6 -hls_playlist_type vod \
  -hls_fmp4_init_filename video-init.mp4 -hls_segment_filename video-segment%d.m4s video.m3u8
"${FFMPEG:-ffmpeg}" -nostdin -loglevel error -y -f lavfi -i anullsrc=r=48000:cl=stereo -t 11.9 \
  -c:a aac -b:a 64k \
  -f hls -hls_segment_type fmp4 -hls_time 6 -hls_playlist_type vod \
  -hls_fmp4_init_filename audio-init.mp4 -hls_segment_filename audio-segment%d.m4s audio.m3u8
