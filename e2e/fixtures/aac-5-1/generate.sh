#!/usr/bin/env bash
# The same bytes play on both runners without installing FFmpeg on Windows.
# After 1 s of silence each channel sounds alone for 1 s, then 1 s of silence ends the stream.
# The LFE channel (index 3) needs a tone below the encoder's low-pass cutoff.
set -euo pipefail
cd "$(dirname "$0")"
ffmpeg -hide_banner -loglevel error -y -f lavfi \
  -i "anullsrc=r=48000:cl=5.1:d=8,aeval='0.3*sin(2*PI*if(eq(ch,3),50,400+100*ch)*t)*between(t,ch+1,ch+2)':c=same" \
  -map_metadata -1 -fflags +bitexact -flags:a +bitexact -c:a aac -b:a 384k \
  -f hls -hls_time 10 -hls_playlist_type vod -hls_segment_type fmp4 \
  -hls_fmp4_init_filename init.mp4 -hls_segment_filename 'segment%d.m4s' stream.m3u8
