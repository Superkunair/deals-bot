# deals-bot

Posts Steam games at their historical low to a Discord webhook once a day.

Filters: Steam store, >= 50% off, >= 80% Steam rating, sale price <= CheapShark's cheapest price ever.
Dedupe: `posted.json` (key `gameID:priceCents`, expires after 60 days). Commit it after each run.

```sh
WEBHOOK_URL=... NODE_USE_ENV_PROXY=1 node deals.mjs   # post
DRY_RUN=1 node deals.mjs                              # preview only
```

Data from [CheapShark](https://www.cheapshark.com). Prices are in USD, and the low is across every store CheapShark tracks.
