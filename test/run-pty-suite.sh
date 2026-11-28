#!/bin/sh
set -eu

cleanup_home=0
if [ -n "${DSH_HOME:-}" ]; then
  test_home="$DSH_HOME"
else
  fixture_home="${DSH_TEST_FIXTURE_HOME:-}"
  if [ -z "$fixture_home" ]; then
    echo "PTY suite requires DSH_HOME or DSH_TEST_FIXTURE_HOME (a Harness home containing profiles/tui)." >&2
    exit 2
  fi
  if [ ! -d "$fixture_home/profiles/tui" ]; then
    echo "PTY suite requires a Harness fixture at $fixture_home (or set DSH_HOME)." >&2
    exit 2
  fi
  test_home="$(mktemp -d "${TMPDIR:-/tmp}/dsh-tui-test.XXXXXX")"
  cp -R "$fixture_home/profiles" "$test_home/"
  if [ -f "$fixture_home/settings.yaml" ]; then
    cp "$fixture_home/settings.yaml" "$test_home/settings.yaml"
  fi
  cleanup_home=1
  cleanup() {
    rm -f dsh-session-*.md file-ref-fixture.js
    if [ "$cleanup_home" -eq 1 ]; then
      rm -rf -- "$test_home"
    fi
  }
  trap cleanup EXIT HUP INT TERM
fi

export DSH_HOME="$test_home"
output_dir="${DSH_TEST_OUTPUT_DIR:-$test_home/pty-logs}"
mkdir -p "$output_dir"
for scenario in e2e features file image interaction queue resume model-resume; do
  printf 'PTY: %s\n' "$scenario"
  python3 "test/pty-$scenario.py" "$output_dir/$scenario.log"
done
