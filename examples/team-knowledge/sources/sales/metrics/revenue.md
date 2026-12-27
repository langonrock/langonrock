---
type: Metric
title: Daily revenue
description: Sum of order totals per UTC day.
---

# Definition

`SUM(total)` over [orders](../tables/orders.md), grouped by `DATE(placed_at)`.

# Owner

The finance team closes a day at 09:00 UTC. The number can still change before
that time.
