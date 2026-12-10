# Core MCP 工具

使用支持 Streamable HTTP 的 MCP 客户端连接 Core 的 HTTPS 地址 `/mcp`。在网页端「访问令牌」中创建个人访问令牌（PAT），并让客户端在每次请求发送 `Authorization: Bearer <PAT>`。只需查询时使用读取令牌。需要修改账本或自选时，创建带写权限的令牌。基金交易和定投生成的交易都是账本记录。

## 连接远程服务

在 MCP 客户端选择 Streamable HTTP，URL 填写 `https://<你的-Core-域名>/mcp`。在客户端的凭据设置中保存令牌，设置请求头 `Authorization: Bearer <个人访问令牌>`。登录同一账号后，可以在任意设备的网页端再次查看并复制新签发的令牌，无需在个人设备设置环境变量。远程连接使用 HTTPS。管理网页可随时撤销令牌，后续请求立即需要重新认证。

协议支持 `2025-11-25` 和 `2025-06-18`。初始化由客户端和服务协商版本，后续请求携带协商出的 `MCP-Protocol-Version`。读取令牌仅列出查询工具。写入令牌可查询并维护该账户的持仓、自选、交易和定投，具体操作列在下表。签发、查看与撤销令牌、导出账户、预约注销和绑定身份都需要通过网页认证。

## HTTP 接口

- 使用 `POST /mcp` 发送单条 JSON-RPC 消息，带上 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`。按客户端 SDK 的正常流程发送 `initialize`、`notifications/initialized`，再使用 `tools/list` 和 `tools/call`。初始化返回服务支持的协议版本和工具能力。后续请求可带上协商得到的 `MCP-Protocol-Version`（`2025-06-18` 或 `2025-11-25`）。
- POST 请求返回 JSON。通知成功返回 `202`。服务不发行 `Mcp-Session-Id`，`GET` 和 `DELETE` 返回 `405`。此端点供原生客户端和服务端连接器使用，带 `Origin` 的请求返回 `403`。
- 每个 POST 请求单独验证令牌。缺少或无效凭据返回 `401`。Core 的网页 Cookie 和小程序会话用于各自的业务接口。每个 PAT 每个 UTC 分钟可发起 120 个 MCP 请求，超限返回 `429` 和 `Retry-After`。
- 工具输入只接受 `tools/list` 中声明的字段。错误的协议消息、方法或参数使用 JSON-RPC 错误。业务拒绝使用工具结果的 `isError` 和 `structuredContent.error`。成功时 `structuredContent` 与 `content` 中的 JSON 文本表达同一结果。
- 单个请求最多 32 KiB，单个工具结果的 JSON 内容最多 256 KiB。列表接受 `limit`（默认 20，最多 50）和 `offset`（默认 0，最多 10000），用 `nextOffset` 继续读取。持仓汇总最多计算 100 笔持仓，超过时可用 `channelId` 缩小范围。

## 查询工具

| 工具                      | 参数和结果                                                      |
| ------------------------- | --------------------------------------------------------------- |
| `positions_list`          | 可传 `channelId`、`includeCleared` 和分页参数。返回持仓及估值。 |
| `position_detail`         | `positionId`。返回一笔持仓及在途汇总。                          |
| `positions_summary`       | 可传 `channelId`。汇总资产和收益，包含已清仓历史。              |
| `trades_list`             | `positionId` 和分页参数。返回交易及来源。                       |
| `switch_detail`           | `switchId`。返回一笔调仓的两条交易。                            |
| `watchlist_list`          | 分页参数。返回自选基金、指数、价格与锚点。                      |
| `channels_list`           | 分页参数。按显示顺序返回自己的渠道。                            |
| `plans_list`              | 分页参数。返回自己的定投计划和下次运行日期。                    |
| `fund_search`             | `q` 为代码、名称或拼音，最多 50 个字符。返回最多 50 条匹配。    |
| `fund_nav`                | `code`。返回最新公布净值。                                      |
| `fund_nav_history`        | `code` 和 `range`（`1m`、`3m` 或 `1y`）。返回已公布净值序列。   |
| `fund_estimates`          | `codes` 为 1–20 个基金代码。返回参考估值和可用状态。            |
| `fund_estimates_intraday` | `code`。返回该基金可用的分时参考估值。                          |
| `fund_holdings`           | `code`。返回最近可用季报的重仓股及行情。                        |
| `market_indices`          | 无参数。返回 Core 覆盖的指数和行情状态。                        |

`fund_estimates` 的每个 QDII 基金条目附有自身的 `qdii` 基准判据、`latestNav` 正式净值及 `unavailableReason`。`fund_estimates_intraday` 也附这些字段，QDII 的点列为空。展示正式净值时使用 `latestNav.navDate` 标注日期。[QDII 判据与数据源说明](qdii-estimates.md)

## 写入工具

每次新操作生成一个 `requestId`，例如 UUID。取值长度为 1–128，只能使用字母、数字、点、下划线、冒号和连字符。网络中断后使用同一 PAT、工具名、`requestId` 和参数重试，服务会返回首先提交的结果。JSON 对象字段顺序可以变动。复用已提交的键执行其他操作或更改参数会返回 `request_id_conflict`。业务写入、重试结果和成功审计一起提交，事务失败时可以重试。重试记录随所属令牌清理。

| 工具                                | `requestId` 以外的主要参数                                                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `position_create`                   | `channelId`、`fundCode`、`shares` 和 `totalCost` 或 `unitPrice`，可传 `snapshotDate`。                                                                                 |
| `position_calibrate`                | `positionId`、`shares` 和 `totalCost` 或 `unitPrice`。                                                                                                                 |
| `trade_record`                      | `positionId` 和 `trade`。买入使用 `type: "buy"` 和 `amount`，卖出使用 `type: "sell"` 和 `shares`。还需提供 `feeRate`，填写 `submittedDate` 时同时填写 `beforeCutoff`。 |
| `switch_create`                     | `positionId`、`targetFundCode`、同渠道的 `targetChannelId`、`shares`、`outFeeRate` 和 `inFeeRate`。可指定日期和截止时间。                                              |
| `trade_cancel`                      | `positionId`、`tradeId`。撤销确认日前的在途交易。                                                                                                                      |
| `switch_cancel`                     | `switchId`、任一侧的 `tradeId`。一起撤销仍可撤销的两侧。                                                                                                               |
| `watchlist_add`、`watchlist_remove` | `code` 为六位基金代码或 Core 覆盖的指数代码。                                                                                                                          |
| `plan_create`                       | `channelId`、`fundCode`、`amount` 和 `frequency`。每周或每月还需 `frequencyDay`，可传 `feeRate`、`startDate` 和 `active`。                                             |
| `plan_update`                       | `id` 和需要修改的计划字段。用 `active: false` 暂停，`active: true` 恢复。                                                                                              |
| `plan_remove`                       | `id`。移除后保留已生成的交易记录。                                                                                                                                     |

金额、份额和费率用十进制字符串，例如 `"100.00"`。工具从本次 PAT 确定用户和可用权限。交易来源保存该 PAT 的稳定 ID 和名称快照。工具审计保存令牌 ID、固定工具名、成功状态和调用时间。
