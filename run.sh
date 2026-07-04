#!/usr/bin/env bash
# Launch the NIM <-> Claude bridge + Claude Code in one command.
# First run: triggers interactive setup wizard (pick provider, enter API key,
# pick model). Subsequent runs: skip straight to bridge + claude.
# Pass --setup to force the wizard again.
set -e
cd "$(dirname "$0")"
exec node src/launch.js "$@"
