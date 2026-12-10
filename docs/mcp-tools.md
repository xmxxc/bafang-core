# Core MCP 工具

使用支持 Streamable HTTP 的 MCP 客户端连接 Core 的 HTTPS 地址 `/mcp`。在网页端「访问令牌」中创建个人访问令牌（PAT），并让客户端在每次请求发送 `Authorization: Bearer <PAT>`。只需查询时使用读取令牌。需要修改账本或自选时，创建带写权限的令牌。基金交易和定投生成的交易都是账本记录。

## 连接远程服务

在 MCP 客户端选择 Streamable HTTP，URL 填写 `https://<你的-Core-域名>/mcp`。在客户端的凭据设置中保存令牌，设置请求头 `Authorization: Bearer <个人访问令牌>`。登录同一账号后，可以在任意设备的网页端再次查看并复制新签发的令牌，无需在个人设备设置环境变量。远程连接使用 HTTPS。管理网页可随时撤销令牌，后续请求立即需要重新认证。

协议支持 `2025-11-25` 和 `2025-06-18`。初始化由客户端和服务协商版本，后续请求携带协商出的 `MCP-Protocol-Version`。读取令牌仅列出查询工具。写入令牌可查询并维护该账户的持仓、自选、交易和定投，具体操作列在下表。签发、查看与撤销令牌、导出账户、预约注销和绑定身份都需要通过网页认证。

## HTTP 接口

- 使用 `POST /mcp` 发送单条 JSON-RPC 消息，带上 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`。按客户端 SDK 的正常流程发送 `initialize`、`notifications/initialized`，再使用 `tools/list` 和 `tools/call`。初始化返回服务支持的协议版本和工具能力。后续请求可带上协商得到的 `MCP-Protocol-Version`（`2025-06-18` 或 `2025-11-25`）。
- POST 请求返回 JSON。通知成功返回 `202`。服务不发行 `Mcp-Session-Id`，`GET` 和 `DELETE` 返回 `405`。此端点供原生客户端和服务端连接器使用，带 `Origin` 的请求返回 `403`。
- 每个 POST 请求单独验证令牌。缺少或无效凭据返回 `401`。Core 的网页 Cookie 和小程序会话用于各自的业务接口。每个 PAT 每个 UTC 分钟可发起 120 个 MCP 请求，超限返回 `429` 和 `Retry-After`。
- 工具输入只接受 `tools/list` 中声明的字段。错误的协议消息、方法或参数使用 JSON-RPC 错误。工具参数校验返回 `-32602`，消息会指出可公开的字段路径，例如 `limit` 或 `codes.0`，并给出适用的范围，例如 `1..50`。错误说明省略提交值、未声明的字段名和内部诊断。业务拒绝使用工具结果的 `isError` 和 `structuredContent.error`。成功时 `structuredContent` 与 `content` 中的 JSON 文本表达同一结果。
- 单个请求最多 32 KiB，单个工具结果的 JSON 内容最多 256 KiB。列表接受整数 `limit`（1–50，默认 20）和 `offset`（0–10000，默认 0），用 `nextOffset` 继续读取。持仓汇总最多计算 100 笔持仓，超过时可用 `channelId` 缩小范围。

## 查询工具

| 工具                      | 参数和结果                                                         |
| ------------------------- | ------------------------------------------------------------------ |
| `positions_list`          | 可传 `channelId`、`includeCleared` 和分页参数。返回持仓及估值。    |
| `position_detail`         | `positionId`。返回一笔持仓及在途汇总。                             |
| `positions_summary`       | 可传 `channelId`。汇总资产和收益，含已清仓历史及在持收益覆盖情况。 |
| `trades_list`             | `positionId` 和分页参数。返回交易、来源及自动确认检查点。          |
| `switch_detail`           | `switchId`。返回调仓两侧交易及各自的确认状态。                     |
| `watchlist_list`          | 分页参数。返回自选基金、指数、价格与锚点。                         |
| `channels_list`           | 分页参数。按显示顺序返回自己的渠道。                               |
| `plans_list`              | 分页参数。返回自己的定投计划和下次运行日期。                       |
| `fund_search`             | `q` 为代码、名称或拼音，最多 50 个字符。返回最多 50 条匹配。       |
| `fund_nav`                | `code`。返回最新公布净值。                                         |
| `fund_nav_history`        | `code` 和 `range`（`1m`、`3m` 或 `1y`）。返回已公布净值序列。      |
| `fund_estimates`          | `codes` 为 1–20 个基金代码。返回参考估值、市场时区及可用状态。     |
| `fund_estimates_intraday` | `code`。返回该基金可用的分时参考估值。                             |
| `fund_holdings`           | `code`。返回最近可用季报的重仓股及行情。                           |
| `market_indices`          | 无参数。返回 Core 覆盖的指数和行情状态。                           |

### 看持仓收益和估值

`positions_summary` 保留原有 `todayGain`、`todayGainRate`、`todayGainStatus`、`todayGainDate`、`todayGainComplete`、`valuationComplete` 和 `isComplete` 等字段，它们仍按全量持仓口径汇总。新增 `timeZone: "Asia/Shanghai"` 和 `valuationNavDates`，后者列出参与 `totalAssets` 汇总的已公布净值日期，可能包含多个日期。取不到资产所用净值时，数组可以为空。累计和已实现收益按账本累计。

查询在持份额的当日收益时，读取新增的 `dailyGain`。

| 字段                                               | 含义                                                                                                                                                           |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expectedPositionCount`                            | 范围内已确认份额大于零的持仓数，同一基金跨渠道分别计数。已清仓和仅有在途份额的持仓不计入。                                                                     |
| `includedPositionCount`                            | 上述持仓中有当日收益金额的笔数，`"0.00"` 也计入。                                                                                                              |
| `confirmedPositionCount`、`estimatedPositionCount` | 计入的持仓分别有多少使用官方净值、多少使用参考估值。                                                                                                           |
| `amount`、`rate`、`date`                           | 已覆盖持仓的收益合计、收益率和上海日期。收益未覆盖任何在持时，合计及日期均为 `null`。没有在持份额时合计为 `"0.00"`，日期为 `null`。收益率缺少分母时为 `null`。 |
| `status`                                           | `confirmed` 为计入部分均已按净值确认，`estimated` 为均按估值推算，`mixed` 为两种都有，`unavailable` 为有在持但无收益数据，`none` 为没有在持份额。              |
| `completeness`                                     | `complete` 为全部在持都计入，`partial` 为只计入一部分，`unavailable` 为有在持但一笔也未计入，`not_applicable` 为没有在持份额。                                 |

例如，两笔在持里只有一笔的官方净值可用于计算，且该笔涨跌为零，`dailyGain` 的金额是 `"0.00"`，状态为 `confirmed`，完整度为 `partial`，应覆盖 2 笔、已计入 1 笔。可用净值的日期由 `valuationNavDates` 给出，当日收益的日期由 `dailyGain.date` 给出。

`fund_estimates` 新增顶层 `market: "cn"` 和 `timeZone: "Asia/Shanghai"`，说明 `marketStatus` 采用中国内地 A 股市场日历和时段。`time` 仍是此次批量查询的 ISO 时间，单只基金的估值时间和来源见 `items[].estimate.time`、`items[].estimate.source`。顶层市场字段只描述市场状态所用日历。境外市场映射或来源无法核实时，保留原有单项状态及 `estimate: null`。

### 对账和自动确认

`trades_list` 和 `switch_detail` 保留 `status`、`applicationDate`、`settlementDate`、`confirmedNav`、`confirmedShares`、来源等账本字段。已确认交易记录了确认净值和份额。自动确认会更新持仓，作为历史导入的已确认交易已包含在建仓快照中。在途交易由后台任务在配置的交易日轮次自动检查，确认后再次查询即可看到 `status: "confirmed"`。

新增的 `settlementSchedule` 给出 `timeZone`、`observedAt` 和部署配置 `SETTLEMENT_ROUNDS` 中的 `rounds`。每条交易的 `settlement.navDate` 是确认所需的净值日期。`currentCheckpoint` 是该笔已到确认日的在途交易在今天最近一个已到时的计划检查点。`nextCheckpoint` 是到达确认日后首个尚未到时的计划检查点，会按服务的交易日历跳过休市日。检查点用带 `+08:00` 的时间表示，无对应计划检查点时为 `null`。这些时间用于说明任务计划，实际结果以账本 `status` 为准。基金平台何时确认或到账由平台决定。

| `settlement.state`        | 当前账本和净值查询能说明什么                                                           |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `confirmed`               | 账本已确认，两个检查点均为 `null`。                                                    |
| `waiting_settlement_date` | 还未到 `settlementDate`。                                                              |
| `waiting_switch_proceeds` | 调仓转入已到确认日，账本尚无转出产生的金额。                                           |
| `waiting_nav`             | 已到确认日，未找到申请日净值，且最新净值为空或早于申请日。                             |
| `awaiting_confirmation`   | 找到了申请所属交易日的可用净值，账本仍在途。                                           |
| `unknown`                 | 无法判断当前净值条件，例如上游暂不可用，或最新净值比申请日晚且历史中查不到申请日净值。 |

查询与后台自动确认使用同一套净值查找顺序，依次从最新净值、近 1 月和近 1 年历史中查找申请日的净值。自动确认仍由后台任务执行，查询结果可能随净值发布或账本更新而改变。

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
