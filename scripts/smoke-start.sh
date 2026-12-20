#!/usr/bin/env bash
# Startup smoke check for CI: start the production build and wait until
# /health/live answers.
#
# It fails when the process exits before it answers (a crash at start), and
# when it has not answered by the deadline (a hang before it listens). It
# does not stop at a clock: a process that exits before it answers, however
# late, or one that never listens, must not pass. The process is stopped on
# every way out of this script, including a signal.
#
# Run it from the repository root, after `pnpm run build`, with the
# environment the production build reads. Its own settings:
#   PORT                   the port the app listens on (the app's own setting)
#   SMOKE_TIMEOUT_SECONDS  how long to wait for the first answer
set -euo pipefail

: "${PORT:?PORT must be set to the port the app listens on}"
: "${SMOKE_TIMEOUT_SECONDS:?SMOKE_TIMEOUT_SECONDS must be set}"

pid=''

stop_app() {
  [[ -n "$pid" ]] || return 0
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    # Give the graceful shutdown a few seconds, then force it.
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    kill -9 "$pid" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}
trap stop_app EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Microseconds since the epoch. SECONDS counts whole seconds, so a deadline
# kept in it lets a request start with up to a second less left than it says.
now_us() {
  local now=${EPOCHREALTIME/[.,]/}
  echo "$((10#$now))"
}

wait_until_live() {
  node build/dist/main &
  pid=$!

  local deadline=$(($(now_us) + SMOKE_TIMEOUT_SECONDS * 1000000))
  local status remaining cap
  while (($(now_us) < deadline)); do
    if ! kill -0 "$pid" 2>/dev/null; then
      status=0
      wait "$pid" || status=$?
      echo "::error::The production build exited with status ${status} before /health/live answered"
      pid=''
      return 1
    fi
    # A request never runs past the deadline (at most 2 s each), and an
    # answer is checked against it again, so none after it counts. curl
    # reads --max-time 0 as no limit at all, hence the stop at zero.
    remaining=$((deadline - $(now_us)))
    ((remaining > 0)) || break
    ((remaining < 2000000)) || remaining=2000000
    printf -v cap '%d.%06d' "$((remaining / 1000000))" "$((remaining % 1000000))"
    if curl --silent --fail --max-time "$cap" --output /dev/null \
      "http://127.0.0.1:${PORT}/health/live" && (($(now_us) <= deadline)); then
      echo "Production build is live: /health/live answered on port ${PORT}"
      return 0
    fi
    sleep 1
  done

  echo "::error::The production build did not answer /health/live within ${SMOKE_TIMEOUT_SECONDS} s"
  return 1
}

wait_until_live
