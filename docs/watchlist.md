# 自选基金和指数

自选项属于当前登录用户，与持仓独立。网页 Cookie 和小程序 Bearer 会话使用同一份自选记录。

| 请求                                              | 成功响应                                     |
| ------------------------------------------------- | -------------------------------------------- |
| `GET /v1/watchlist-items`                         | `200 { items: [...] }`，按加入时间、代码升序 |
| `PUT /v1/watchlist-items/{kind}/{code}`           | `200` 和自选项，首次加入时取行情作为锚点     |
| `POST /v1/watchlist-items/{kind}/{code}/reanchor` | `200` 和使用当前行情更新锚点后的自选项       |
| `DELETE /v1/watchlist-items/{kind}/{code}`        | `204`，重复移除也成功                        |

`kind` 为 `fund` 或 `index`。基金使用六位代码，指数使用 `/v1/market/indices` 返回的代码，包括 `000001.SH`、`399001.SZ`、`399006.SZ` 和 `HSI.HK`。类型或代码不合法时返回 `400 validation_error`。

自选项包含 `kind`、`code`、`anchorPrice`、`anchorAt`、`currentPrice`、`quoteAt` 和 `changeSinceAnchorPercent`。基金价格是最新已公布的单位净值，保留四位小数，时间字段使用来源的净值日期（`YYYY-MM-DD`）。指数点位保留两位小数，时间字段使用行情来源的 ISO 8601 时间。涨跌幅以百分比字符串返回，保留两位小数。例如，价格从 `1.2000` 涨到 `1.2600` 时，涨跌幅为 `5.00`。

行情失败或超过查询时限时，`currentPrice` 与 `quoteAt` 为 `null`。首次加入时没有可靠行情，`anchorPrice` 与 `anchorAt` 也为 `null`。缺少锚点、缺少行情或行情早于锚点时，涨跌幅为 `null`。重复加入保留原锚点和顺序。重新锚定时，自选项不存在返回 `404 not_found`，行情不可用或早于原锚点时返回 `409 upstream_unavailable` 并保留已有锚点。

旧版 `GET /v1/watchlist` 仍返回 `{ items: [{ code }] }`，其中只有基金。旧版 `PUT` 和 `DELETE /v1/watchlist/{code}` 仍返回 `204`。旧版加入只检查六位代码格式，新建记录的锚点为空。可在新版接口显式重新锚定。
