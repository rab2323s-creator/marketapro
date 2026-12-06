# MarketAPro SEO API

Independent Cloudflare Worker. Initial deployment only; `/health` confirms connectivity. No website crawling or paid API calls are enabled yet.

Cloudflare Workers Builds: Worker name `marketapro-seo-api`, production branch `main`, root directory `seo-api`, optional build command empty, deploy command `npx wrangler deploy`, previews disabled. Do not configure website routes or custom domains during initial deployment.

Before enabling public analysis, implement destination validation, redirect controls, fetch time/size limits, abuse protection, and resource budgets. No secrets are committed.
