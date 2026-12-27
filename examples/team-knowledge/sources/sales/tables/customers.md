---
type: Table
title: Customers
description: Registered customers, including the ones who left.
grain: customer_id
---

# Schema

| Column        | Type   | Notes                               |
| ------------- | ------ | ----------------------------------- |
| `customer_id` | STRING | Primary key.                        |
| `region`      | STRING | `emea`, `amer` or `apac`.           |
| `churned_at`  | DATE   | Empty while the customer is active. |
