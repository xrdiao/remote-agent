#!/usr/bin/env bash
exec node "$(dirname "$0")/../server/drivers/opencode/launch.mjs" --start-opencode
