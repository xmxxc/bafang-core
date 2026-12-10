# QDII 估值判据

目前按基金代码核实了 `017641` 摩根标普 500 人民币 A 份额。`qdii.benchmark` 的 `sp500` 表示单一跟踪标的标普 500。`qdii.performanceBenchmark` 给出管理人披露的业绩比较基准，按经汇率调整的标普 500 指数收益率乘以 95%，加银行活期存款利率（税后）乘以 5%。管理人公告确认主要境外市场为美国。招募说明书「基金资产的估值」按相关证券或期货交易场所的交易日和法定披露日定义基金估值日，申赎则另有开放日规则。[基金资料](https://www.cifm.com/fund/017641/index.html) · [招募说明书](https://www.cifm.com/fund/017641/lawfile/202606/P020260605324267497339.pdf) · [2026 年基金管理人公告](https://www.cifm.com/fund/017641/announce/202601/P020260108660207486120.pdf)

美股交易时段按 `America/New_York` 的纽交所常规股票日程计算，覆盖 2026–2028 年。常规时段为 09:30–16:00，时区自动反映夏令时。13:00 提前收盘日包括 2026 年 11 月 27 日和 12 月 24 日、2027 年 11 月 26 日、2028 年 7 月 3 日和 11 月 24 日。2028 年元旦落在周六，2027 年 12 月 31 日照常交易。美国感恩节休市时 A 股可以开市，中国国庆休市时美股可以开市。未覆盖的年度返回 `foreign_calendar_uncovered`，包括查找上一交易日时经过的年度。A 股日历覆盖取决于部署导入的年度数据。纽交所临时停市或基金特殊估值日需另行核实。[纽交所](https://www.nyse.com/trade/hours-calendars) · [上交所 2026 年休市公告](https://www.sse.com.cn/disclosure/announcement/general/c/c_20251222_10802507.shtml)

## HTTP 和 MCP 返回项

- `qdii.benchmarkLocalDate` 是纽约当地日期。有已覆盖的常规时段时给出 `benchmarkTradeDate`，`previousBenchmarkTradeDate` 指紧邻的上一美股交易日。参考模型只支持两天各自与已覆盖的 A 股交易日重合并由报价源明确确认净值日的情形。遇到境内外交易日错位，本期或基准净值日期留空，分别返回 `valuation_nav_date_unverified` 或 `base_nav_date_unverified`。即使两期净值数值相同，服务也要求紧邻的上一交易日正式净值已公布且和报价的基准日期、单位净值一致。
- `qdii.shanghaiDate` 是请求时的上海日期。`domesticTradingDay` 表示上海交易日历对基准当地日期的判断，覆盖未知时为 `null`。美股时段可以跨上海午夜，基金净值日按基准当地日期核对。持仓今日收益只采用与上海今日和同一正式基准净值匹配的估值。
- `estimate.time` 是来源报价时间。`qdii.observedAt` 是服务实际收到适配器响应的时刻。盘中报价必须来自当天常规时段，最多落后五分钟，且不得晚于收到响应的时刻。盘后只采纳同一纽约交易日的确切收盘点。`qdii.fx` 给出已通过核对的美元兑人民币汇率证据。
- `latestNav` 带有已公布的 `unitNav` 和 `navDate`，取不到时为 `null`。核对 QDII 估值时重新读取正式净值。类别未知时仅展示正式净值，可沿用净值接口的有效缓存。当前估值日的正式净值已公布时，条目的 `estimate` 为 `null`，`unavailableReason` 为 `official_nav_already_published`。
- `unavailableReason` 表明阻止采用估值的判据，例如 `market_mapping_unknown`、`base_nav_pending`、`valuation_quote_missing`、`valuation_quote_time_invalid` 或 `fx_evidence_missing`。可用时该字段为 `null`。多市场及其余未核实的 QDII 返回 `mappingStatus: unknown` 及空的基准和份额币种。基金基础资料取不到时返回 `fund_metadata_unavailable`，并尝试取得最新正式净值。QDII 分时端点返回空点列、正式净值和不可用原因。

## 人民币来源接入

生产默认将 `QDII_VALUATION_URL` 留空。以纽约 2026 年 12 月 10 日 11:30 的请求为例，如果正式净值已更新到 12 月 9 日，则返回 HTTP 200，`items[0]` 含 `status: unavailable`、`estimate: null`、`unavailableReason: valuation_source_unconfigured`，以及 `latestNav.navDate: 2026-12-09` 和东方财富当时提供的正式 `unitNav`。日历、交易时段或正式净值的判据优先于行情源配置状态。天天基金及新浪现有快照缺少可核实的境外交易日、人民币份额币种或汇率证据。

运维在运行环境设置 `QDII_VALUATION_URL`。已有 Compose 部署先同步新版 `compose.prod.yaml`，再在 `.env.production` 设置并用部署时的 Compose 参数重新创建 core 容器。值为运维维护的可信 HTTPS 端点完整地址，包含固定路径。Core 发送 `GET`，附加 `code=017641`、`tradeDate=YYYY-MM-DD`（纽约交易日）、`asOf`（带毫秒和 `Z` 的 UTC 时间）。请求使用现有行情接口限流和上游重试，报价调用总预算五秒，响应体上限 16 KiB。地址中的用户凭据、查询和片段会触发配置错误，3xx 响应按上游错误处理。上游以 HTTP 200 返回 UTF-8 JSON，无报价时返回 JSON `null`。接入端负责提供以下证据，并核实人民币报价确实采用了对应两期的汇率口径。

```dotenv
QDII_VALUATION_URL=https://quotes.example.invalid/fund-valuation
```

示例域名用于说明配置格式，部署时填入实际地址。完整的响应结构见 [测试样本](../test/fixtures/upstream/qdii/valuation-017641.json)。

| 字段                            | 要求                                                                                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `code`, `benchmark`, `currency` | `017641`、`sp500`、`CNY`                                                                                                                                                                                                                         |
| `tradeDate`, `navDate`          | 明确的境外常规交易日期和报价适用的基金净值日，按 `YYYY-MM-DD` 提供                                                                                                                                                                               |
| `sourceName`, `time`, `value`   | 可追溯来源、带时区的报价时间（精度最高为毫秒）、该人民币基金份额的单位参考值（十进制字符串）                                                                                                                                                     |
| `base`                          | `{ date, unitNav }`，注明报价采用的正式基准净值                                                                                                                                                                                                  |
| `fx`                            | `pair: USD/CNY`，`source: pboc_central_parity`，`base` 与 `current` 各提供 `{ date, rate, publishedAt }`，对应两期净值日期。采用有日期的人民银行或其授权机构人民币汇率中间价，正的汇率用十进制字符串，公布时间不得晚于报价。其他汇率口径尚未接入 |

Core 根据通过验证的人民币份额报价和正式基准净值计算涨跌，沿用 `source: calculated`、`fallback: true` 和 `referenceOnly: true`。指数涨幅和日历不能推导出基金单位净值，基金资产、负债、费用、汇率等都会影响结果。自动化测试的报价、汇率和净值全部是合成输入。日历及份额映射来自上面列出的原始资料。银行间外汇交易日及每日中间价的公布口径可查中国外汇交易中心的说明。[人民币汇率中间价](https://www.chinamoney.org.cn/english/bmkcpr/index.html?tab=2)
