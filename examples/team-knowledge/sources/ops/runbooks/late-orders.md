---
type: Runbook
title: Orders arrive late
description: What to do when the orders pipeline is more than one hour behind.
---

# Check

Compare the newest `placed_at` in the orders table with the current time.

# Fix

1. Restart the `orders-ingest` job.
2. If the delay grows for 15 minutes more, page the data platform on-call.
3. Tell finance, because daily revenue is low until the backlog clears.
