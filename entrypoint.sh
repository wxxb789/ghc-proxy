#!/bin/sh

if [ "$#" -eq 0 ]; then
  set -- start
elif [ "$1" = "--auth" ]; then
  shift
  set -- auth "$@"
elif [ "${1#-}" != "$1" ]; then
  set -- start "$@"
fi

if [ "$1" = "start" ] && [ -n "${GH_TOKEN:-}" ]; then
  shift
  set -- start --github-token "$GH_TOKEN" "$@"
fi

if [ "$1" = "start" ]; then
  host_set=false
  for arg in "$@"; do
    case "$arg" in
      --host|--host=*) host_set=true ;;
    esac
  done
  # The container network namespace is the exposure boundary: published ports
  # must reach the proxy, while the host side keeps binding loopback by default.
  [ "$host_set" = true ] || set -- "$@" --host 0.0.0.0
fi

exec bun ./dist/main.mjs "$@"
