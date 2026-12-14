#!/usr/bin/env bash
# human_pointer.sh — smooth, curved human-like pointer glide + click/type/scroll on DISPLAY=:99.
# Pair with bnk_browser: compute element screen coordinates (viewport + window offset),
# then call this for a physically-real, visible-cursor interaction.
#
# Usage: human_pointer.sh X Y [--type TEXT] [--clicks N] [--scroll N] [--dwell SEC]
#   X Y        target X11 screen coordinates (integers >= 0)
#   --type     text to type after clicking (variable per-word rhythm; never pass secrets)
#   --clicks   number of left clicks (default 1; 0 to hover without clicking)
#   --scroll   wheel clicks after action (default 0; positive = down, negative = up)
#   --dwell    pause in seconds after arriving (default 0.3)
set -euo pipefail
export DISPLAY="${DISPLAY:-:99}"

if [ $# -lt 2 ]; then
  echo "usage: human_pointer.sh X Y [--type TEXT] [--clicks N] [--scroll N] [--dwell SEC]" >&2
  exit 2
fi

X="$1"
Y="$2"
shift 2

TYPE=""
SCROLL=0
CLICKS=1
DWELL="0.3"
while [ $# -gt 0 ]; do
  case "$1" in
    --type)   TYPE="${2:?--type requires TEXT}"; shift 2 ;;
    --scroll) SCROLL="${2:?--scroll requires N}"; shift 2 ;;
    --clicks) CLICKS="${2:?--clicks requires N}"; shift 2 ;;
    --dwell)  DWELL="${2:?--dwell requires SEC}"; shift 2 ;;
    -h|--help)
      echo "usage: human_pointer.sh X Y [--type TEXT] [--clicks N] [--scroll N] [--dwell SEC]"
      exit 0
      ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ "$X" =~ ^[0-9]+$ && "$Y" =~ ^[0-9]+$ ]] || { echo "X and Y must be non-negative integers" >&2; exit 2; }
[[ "$CLICKS" =~ ^[0-9]+$ ]] || { echo "--clicks must be a non-negative integer" >&2; exit 2; }
[[ "$SCROLL" =~ ^-?[0-9]+$ ]] || { echo "--scroll must be an integer" >&2; exit 2; }
[[ "$DWELL" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "--dwell must be a non-negative number" >&2; exit 2; }

seed() { od -An -N4 -tu4 /dev/urandom | tr -d ' '; }
rnd_int() {
  awk -v s="$(seed)" -v a="$1" -v b="$2" 'BEGIN { srand(s); printf "%d", a + int(rand() * (b - a + 1)) }'
}

# Read current pointer position safely without eval (also verifies X display is live).
if ! POS="$(xdotool getmouselocation --shell 2>/dev/null)"; then
  echo "human_pointer.sh: cannot reach X display '${DISPLAY:-unset}'." >&2
  echo "The browser/Xvfb on ${DISPLAY:-:99} appears to be down. Restart it (bnk_browser open <url>), then retry." >&2
  exit 3
fi
CX=0
CY=0
while IFS='=' read -r k v; do
  case "$k" in
    X) CX="$v" ;;
    Y) CY="$v" ;;
  esac
done <<< "$POS"

# Compute the full smoothstep + perpendicular sine-bulge glide in one awk pass
# and stream it into a single xdotool session.
awk -v s="$(seed)" -v cx="$CX" -v cy="$CY" -v tx="$X" -v ty="$Y" \
    -v clicks="$CLICKS" -v dwell="$DWELL" '
BEGIN {
  srand(s);
  dx = tx - cx;
  dy = ty - cy;
  len = sqrt(dx * dx + dy * dy);
  steps = (len < 10) ? 4 : (len < 150) ? 18 : 36;
  sign = (rand() < 0.5) ? -1 : 1;
  bulge = (len / 8 + 15) * sign;
  pi = 3.14159265;
  last_x = -1; last_y = -1;
  for (i = 1; i <= steps; i++) {
    t = i / steps;
    e = t * t * (3 - 2 * t);
    px = cx + dx * e;
    py = cy + dy * e;
    if (len > 0) {
      arc = sin(pi * t) * bulge;
      px += arc * (-dy / len);
      py += arc * ( dx / len);
    }
    ix = int(px + 0.5); if (ix < 0) ix = 0;
    iy = int(py + 0.5); if (iy < 0) iy = 0;
    if (ix != last_x || iy != last_y) {
      printf "mousemove %d %d\n", ix, iy;
      last_x = ix; last_y = iy;
    }
    printf "sleep %.3f\n", (12 + rand() * 16) / 1000;
  }
  printf "mousemove %d %d\n", tx, ty;
  if (dwell + 0 > 0) printf "sleep %.3f\n", dwell + 0;
  for (c = 0; c < clicks; c++) {
    printf "click 1\n";
    if (c + 1 < clicks) printf "sleep %.3f\n", (60 + rand() * 80) / 1000;
  }
}
' | xdotool -

if [ -n "$TYPE" ]; then
  # Preserve exact whitespace and special chars (no globbing, no trailing space).
  i=0
  len=${#TYPE}
  while [ "$i" -lt "$len" ]; do
    chunk_len="$(rnd_int 3 8)"
    chunk="${TYPE:i:chunk_len}"
    xdotool type --clearmodifiers --delay "$(rnd_int 45 95)" -- "$chunk"
    i=$((i + chunk_len))
    if [ "$i" -lt "$len" ]; then
      sleep "$(awk -v s="$(seed)" 'BEGIN { srand(s); printf "%.3f", (60 + rand() * 180) / 1000 }')"
    fi
  done
fi

if [ "$SCROLL" -ne 0 ]; then
  if [ "$SCROLL" -gt 0 ]; then
    btn=5; count="$SCROLL"
  else
    btn=4; count="$((-SCROLL))"
  fi
  xdotool click --repeat "$count" --delay "$(rnd_int 90 160)" "$btn"
fi
