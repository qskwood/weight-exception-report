# weight-feed

A Cloudflare Worker that receives weight data from HC Webhook (Android) and emails a monthly
report.

## Endpoints

| Request        | Auth header                 | Purpose                    |
| -------------- | --------------------------- | -------------------------- |
| `POST /ingest` | `x-api-key: <INGEST_TOKEN>` | HC Webhook sends data here |
| `POST /report` | `x-api-key: <INGEST_TOKEN>` | Email a report now         |

## Deploy

Needs Node 22.19+ or 24.11+. Run in this folder:

```sh
npm install
npx cf auth login
```

Make a token:

```sh
node -p "require('crypto').randomBytes(32).toString('hex')"
```

Create a file named `.env.secrets` (git ignores it):

```sh
INGEST_TOKEN=your-token
REPORT_FROM=weight-feed@<your-subdomain>.workers.dev
REPORT_TO=you@example.com
```

Then deploy. This also creates the D1 database. The tables are created on first use.

```sh
npm run deploy -- --secrets-file .env.secrets
```

## Monthly report

Sent by email at 6:30 AM Chicago time on the 1st, covering the month before.

- Covers the whole calendar month.
- Baseline: the median of the month before that if it has at least 14 weigh-ins, otherwise the reported month's.
- Says whether the minimum and maximum are within 3% of the baseline.
- With fewer than 14 weigh-ins it says "not enough data" instead of "within",
  but still flags a reading outside 3%.
- A failed send is tried twice more. If no email arrives, request it with `/report` (below),
  which returns the reason for a failure.

Before the first report, add your address under **Email Service > Email Routing >
Destination Addresses** in the Cloudflare dashboard and click the verification link.
It must match `REPORT_TO`. Then send a test:

```powershell
curl.exe -X POST -H "x-api-key: YOUR_INGEST_TOKEN" "https://weight-feed.<your-subdomain>.workers.dev/report"
```

That sends the current month so far. Add `?month=2026-12` to the URL for another month,
for example if a scheduled report never arrived.

The sender is `REPORT_FROM`. To send from your own domain, set it to an address there.

## Set up HC Webhook

1. Add a webhook with the URL `https://weight-feed.<your-subdomain>.workers.dev/ingest`.
2. Add a custom header to it: `x-api-key`, with your `INGEST_TOKEN`.
3. Use the JSON format, and enable only the Weight data type.
4. Sync once.

A normal sync covers only the last 48 hours (plus later edits and deletions).
To load history, run a manual sync with an explicit date range.

## How readings are chosen

- One per day: the earliest weigh-in, to match the "morning fasted" protocol.
- Days are dated in `America/Chicago`, whatever timezone the phone reports.
- Stored in kg as received; reported in lb, rounded to one decimal.

## Develop

```sh
cp .dev.vars.example .dev.vars
npm run dev
npm run check
npm test
```
