#!/bin/sh
set -eu

here=$(cd "$(dirname "$0")" && pwd)
store=$(mktemp -d)
trap 'rm -rf "$store"' EXIT

export LANGONROCK_URL="okf://$store?tenant=acme"

run() {
  printf '\n$ langonrock %s\n' "$*"
  ${LANGONROCK:-langonrock} "$@"
}

run import "$here/sources" --data "$store" --tenant acme
run query manifest
run query search "orders pipeline is behind"
run query get late-orders --section fix

run query write ops notes/2026-incident.md --create <<'NOTE'
---
type: Note
title: Ingest ran out of memory
description: The backlog cleared after orders-ingest got 4 GB.
---

# Cause

A promotion tripled the volume. See [late orders](../runbooks/late-orders.md).
NOTE

run query search "out of memory"
run query read ops notes/2026-incident.md
run query history
