---
type: Table
title: Orders
description: One row per completed customer order.
grain: order_id
---

# Schema

| Column        | Type      | Notes                                 |
| ------------- | --------- | ------------------------------------- |
| `order_id`    | STRING    | Primary key.                          |
| `customer_id` | STRING    | Joins to [customers](./customers.md). |
| `total`       | NUMERIC   | In US dollars, after discounts.       |
| `placed_at`   | TIMESTAMP | When checkout completed, in UTC.      |

# Caveats

A cancelled order keeps its row and gets a `total` of zero. Exclude those rows
from an average order value.
