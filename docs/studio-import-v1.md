# Studio IndexedDB migration v1

All routes require a Web session in the bafang_session cookie. Send JSON with credentials: 'include' to the Core API. POST /v1/me/imports/preview accepts the envelope below. POST /v1/me/imports/commit takes the same envelope plus the top-level digest returned by preview. GET /v1/me/imports/{batchId} returns the owner's most recent report or 404. All successful calls return 200. Retry an uncertain commit with the original content, batch ID, source ID and digest.

Generate one random sourceId per IndexedDB source and preserve it across exports, restores and retries. Use the original store IDs as external IDs. An external ID belongs to one record type and source. Source IDs and batch IDs accept 1–100 ASCII letters, digits, periods, underscores or hyphens. External IDs additionally accept colons. Use a new batch ID when changing normalized content. A previously imported record ID with edited content produces a conflict. Commit can return 409 if conditions changed after preview and the batch needs review again.

```json
{
  "version": 1,
  "sourceId": "01-Studio-Browser",
  "batchId": "a2e55007-dbd3-4fa7-8184-d995e4fdbbcc",
  "records": {
    "channels": [{ "externalId": "1", "name": "银行" }],
    "positions": [
      {
        "externalId": "7",
        "channelExternalId": "1",
        "fundCode": "000001",
        "shares": "100.0000",
        "totalCost": "84.21",
        "snapshotDate": "2026-12-03",
        "realizedGain": "-3.42",
        "realizedGainCost": "10.00"
      }
    ],
    "trades": [
      {
        "externalId": "7:tx-buy",
        "positionExternalId": "7",
        "kind": "buy",
        "status": "pending",
        "submittedDate": "2026-12-03",
        "beforeCutoff": true,
        "applicationDate": "2026-12-03",
        "settlementDate": "2026-12-04",
        "amount": "100.00",
        "feeRate": "0.001500"
      },
      {
        "externalId": "7:tx-old",
        "positionExternalId": "7",
        "kind": "sell",
        "status": "confirmed",
        "submittedDate": "2026-11-01",
        "beforeCutoff": false,
        "settlementDate": "2026-11-03",
        "shares": "5.0000",
        "feeRate": "0"
      }
    ],
    "watchlist": [
      {
        "externalId": "9",
        "kind": "fund",
        "code": "000001",
        "anchorPrice": "0.8421",
        "anchorDate": "2026-11-16"
      },
      {
        "externalId": "10",
        "kind": "index",
        "code": "000001.SH",
        "anchorPrice": "3300.1000",
        "anchorDate": "2026-11-16"
      }
    ],
    "recurringPlans": [
      {
        "externalId": "6",
        "channelExternalId": "1",
        "fundCode": "000001",
        "amount": "50.00",
        "frequency": "weekly",
        "frequencyDay": 1,
        "active": false,
        "startDate": "2026-12-21",
        "feeRate": "0"
      }
    ]
  }
}
```

Each array is required and can be empty. Up to 100 records total. For a record that cannot be normalized, send {"externalId":"7:tx-broken","unsupportedReason":"旧记录缺少实际确认净值和确认份额"} in its respective array. Retain the full original locally. Dates use YYYY-MM-DD. Decimal quantities are strings with up to four fractional places for shares and fund prices (two for index prices), two for money, and six for fee rates (0–1).

- **Channels.** Use the original name. An existing same-name Core channel requires the user to choose its UUID via existingChannelId on the channel record. Resolve Studio Fund.platform to a unique local channel with the user's help where needed.
- **Positions.** Send the current snapshot. totalCost is the current shares × current unit cost, rounded to cents. Enter a verified snapshot date. Both optional realized fields describe the corresponding recorded Studio aggregates and must be supplied together. Zero shares require zero remaining cost.
- **Trades.** kind is buy, sell, transferOut or transferIn. Include the original position record alongside its trades, retaining its content when adding history in a later batch. Keep the original transaction array order and send same-day pending trades in one batch. Pending ordinary trades require verified source dates, cutoff, exact terms, upstream-confirmed T+N, and a covered Core calendar. Confirmed ordinary trades need applicationDate, confirmedNav, confirmedShares, and explicit includedInSnapshot:true. A confirmed sell's amount is actual net proceeds. Historical rows must already be reflected in the snapshot, and an earlier imported snapshot must still match when appending rows. Legacy records often lack exact facts. Switch pairs are unsupported in this version. Keep unsupported records locally.
- **Watchlist.** Use Core canonical index codes 000001.SH, 399001.SZ, 399006.SZ, HSI.HK when the mapping is certain. Supply anchorPrice with anchorDate (date only) or anchorAt (real ISO 8601 timestamp with offset), or omit all anchor fields. Preserve the Studio date. Unknown indices and differing existing anchors are reported.
- **Recurring plans.** Studio plans have no channel key. Ask the user to select one. Weekly uses ISO Monday=1 through Sunday=7. Daily may omit frequencyDay. Send active:false to preserve terms for review. Before enabling a migrated Core plan, stop the matching legacy Studio scheduler. An explicitly enabled import must start after the current Shanghai date so Core starts with a future period.

Example preview assuming all rows except the historical sell are compatible:

```json
{
  "version": 1,
  "batchId": "a2e55007-dbd3-4fa7-8184-d995e4fdbbcc",
  "sourceId": "01-Studio-Browser",
  "digest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "status": "previewed",
  "accepted": [
    { "kind": "channels", "externalId": "1", "action": "create" },
    { "kind": "positions", "externalId": "7", "action": "create" },
    { "kind": "trades", "externalId": "7:tx-buy", "action": "create" },
    { "kind": "watchlist", "externalId": "9", "action": "create" },
    { "kind": "watchlist", "externalId": "10", "action": "create" },
    { "kind": "recurringPlans", "externalId": "6", "action": "create" }
  ],
  "conflicts": [],
  "unsupported": [
    {
      "kind": "trades",
      "externalId": "7:tx-old",
      "code": "trade_history_incomplete",
      "reason": "缺少实际成交事实或该交易已包含在快照中的确认"
    }
  ],
  "committedAt": null
}
```

Accepted actions are create, link and alreadyImported. Linked/already-imported entries have targetId in preview. Committed reports change status to committed, set committedAt to the timestamp and include targetId for each accepted entry. Watchlist IDs are fund:000001 or index:000001.SH. Each conflict or unsupported item includes kind, externalId, code and reason. A same-name channel conflict additionally includes targetId. Show all outcomes before confirming. A commit applies the accepted subset together and leaves all other records local. The receipt preserves original commit outcomes even if a target is deleted later.

## Confirmed trade example

```json
{
  "externalId": "7:sell-confirmed",
  "positionExternalId": "7",
  "kind": "sell",
  "status": "confirmed",
  "submittedDate": "2026-11-24",
  "beforeCutoff": true,
  "applicationDate": "2026-11-24",
  "settlementDate": "2026-11-25",
  "shares": "5.0000",
  "amount": "6.58",
  "feeRate": "0",
  "confirmedNav": "1.3160",
  "confirmedShares": "5.0000",
  "includedInSnapshot": true
}
```

## Minimal commit and receipt

The digest values are illustrative. The client copies the digest returned by the server.

```json
{
  "version": 1,
  "sourceId": "01-Studio-Browser",
  "batchId": "watch-only",
  "records": {
    "channels": [],
    "positions": [],
    "trades": [],
    "watchlist": [
      {
        "externalId": "9",
        "kind": "fund",
        "code": "000001",
        "anchorPrice": "0.8421",
        "anchorDate": "2026-11-16"
      }
    ],
    "recurringPlans": []
  },
  "digest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

```json
{
  "version": 1,
  "sourceId": "01-Studio-Browser",
  "batchId": "watch-only",
  "digest": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "status": "committed",
  "accepted": [
    { "kind": "watchlist", "externalId": "9", "action": "create", "targetId": "fund:000001" }
  ],
  "conflicts": [],
  "unsupported": [],
  "committedAt": "2026-12-10T15:00:00.000Z"
}
```
