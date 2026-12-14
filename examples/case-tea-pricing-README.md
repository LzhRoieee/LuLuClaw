# 花茶核价系统（Flask Web App）

基于上传的报价表《报价表—组合花茶(1).xls》构建的花茶原料价格数据库 + 网页核价工具。
在网页里输入**品名**和**配比**（占比 / 每包克数 / 批次总克数），系统按价格库中的单价实时算出
每包原料成本、单包总成本、**每包报价**与**订单总价**。

---

## 1. 快速开始

```bash
cd run_outputs/pricing-app

# 1) 安装依赖（Flask；只有重新解析 .xls 时才需要 xlrd）
python3 -m pip install -r requirements.txt

# 2) 启动（默认 http://127.0.0.1:5000）
python3 app.py

# 也可以指定端口 / 监听地址 / 调试模式 / 其它价格库
python3 app.py --port 8000 --host 0.0.0.0 --debug
python3 app.py --data /path/to/data.json
```

浏览器打开 **http://127.0.0.1:5000** 即可使用。页面加载后会自动用第一组预设配方算一次，
直接就能看到报价结果。

> 端口被占用时用 `--port 8000` 换个端口；`PORT=8000 python3 app.py` 同样有效。

### 目录结构

```
run_outputs/pricing-app/
├── app.py                  # Flask 后端主程序（价格库加载 + 计价逻辑 + API）
├── templates/
│   └── index.html          # 网页界面（HTML + 内联 CSS/JS，无外部依赖）
├── data.json               # 从报价表提取的价格数据库
├── README.md               # 本文档
├── requirements.txt        # Python 依赖
├── tools/
│   └── extract_prices.py   # 从 .xls 重新生成 data.json 的脚本
└── tests/
    └── test_app.py         # 自测脚本（56 项检查，无需 pytest）
```

---

## 2. 价格数据库 `data.json`

由 `tools/extract_prices.py` 从报价表自动提取，可复现、可复核：

```bash
# 默认自动在 ../uploads/ 与 ~/.lulucaw/mounts/*/uploads/ 下查找报价表
python3 tools/extract_prices.py
# 也可以显式指定
python3 tools/extract_prices.py "/path/to/报价表—组合花茶(1).xls" -o data.json
```

### 数据来源

| 来源 | 工作表 / 文件 | 内容 | 用途 |
| --- | --- | --- | --- |
| 原材料价 | `价格实物图`（48 行） | `品名`、`原料价/kg`、`1g/单价`、`实物图` | **克价首选来源**，1g 单价与 元/kg ÷ 1000 互为校验 |
| 单品克价 | `xuan`（194 行） | `品名`、克价（元/g） | 补充前表未覆盖的原料（三角包 / 装瓶单品） |
| 组合配方 | `Sheet1` | A 列组合名、B 列品名、C 列克数、D 列克价、E 列金额 | 抽取为 2 组预设配方 |
| 实物图 1 | `price-1.jpg` | 手机端该 xls 的文件详情页（文件名、大小、路径） | 确认报价表本体，**不含价格表格** |
| 实物图 2 | `price-2.jpg` | 浏览器访问 `http://localhost:5000/` 的错误页（CONNECTION_REFUSED） | 说明应用默认跑在 **5000** 端口，**不含价格表格** |

两张 jpg 经 OCR 与人工比对确认：一张是文件详情截图、一张是 localhost:5000 的报错截图，
均没有可提取的价格行，因此价格数据以 xls 为准（`meta.sources` 中也如实记录了这两点）。

### 结构说明

```jsonc
{
  "meta":   { "currency": "CNY", "price_unit": "元/克", "material_count": 199,
              "preset_count": 2, "price_priority": ["价格实物图（原料价/kg）", "xuan（单品克价）"],
              "sources": [ /* 上面 5 个来源 */ ] },
  "materials": [
    {
      "id": "m08f...",                 // 稳定 id
      "name": "桑葚",                  // 基础品名（去掉「三角包 / 装瓶」后缀）
      "display_name": "桑葚",
      "aliases": ["桑葚三角包"],        // 可检索的别名（含去形态后缀的写法）
      "ambiguous_aliases": ["山楂"],   // 与别的原料正式品名重名的别名，检索时让位
      "category": "果实类",
      "price_per_g": 0.013,            // ★ 计价口径：元/克
      "price_per_kg": 13.0,            // 元/公斤 = price_per_g × 1000
      "price_source": "价格实物图（原料价/kg）",
      "price_sheet_row": 49,
      "quotes": [                      // 该原料的全部来源报价，便于复核
        { "source": "价格实物图（原料价/kg）", "raw_name": "桑葚", "price_per_g": 0.013 }
      ],
      "has_price_conflict": false
    }
  ],
  "presets": [ { "id": "sheet1-8", "name": "8个品组合", "total_weight_g": 150,
                 "items": [ { "name": "乌梅", "qty_g": 30, "ratio": 0.2,
                              "price_per_g": 0.014, "cost": 0.42 } ],
                 "raw_cost_total": 2.22 } ],
  "price_conflicts": [ /* 9 条多来源报价差异 */ ],
  "data_notes":      [ /* 5 条提取口径与异常说明 */ ],
  "defaults":        { /* 页面默认参数，见第 4 节 */ }
}
```

**共 199 种原料、2 组预设配方、9 条多来源报价差异。**

### 关键数据处理

1. **单价口径统一为元/克**：`价格实物图` 同时给了 元/kg 与 1g/单价，二者互为校验；
   `xuan` 直接给克价。元/公斤一律由 `元/克 × 1000` 推出，避免两套数字打架。
2. **原表笔误修正**：`价格实物图` 第 11 行「黄芪」的 `1g/单价` 填成 `0.22`，
   而 `原料价/kg = 22`（应为 `0.022`）；与 `xuan` 中「黄芪三角包 0.022」一致，
   故按 **0.022 元/g** 采用，并在 `data_notes` 留痕。
3. **多来源报价取首选**：同一原料在两表都有报价时，优先 `价格实物图`，
   其余保留在 `quotes`，并在 `has_price_conflict` / `price_conflicts` 标记（如丹参 0.008 vs 0.012）。
4. **别名串价防护**：「山楂颗粒 → 山楂」这类别名与别的原料正式品名重名时，
   移到 `ambiguous_aliases`，检索时以正式品名为准（23 条）。
5. **不完整的组合被剔除**：`Sheet1` 中 `5个品 / 6个品 / 7个品 / 10个品` 的配方行为空或只有
   占位单价 `42`，表内金额不可信，未生成预设；只有 `8个品`、`9个品` 两组数据完整。
6. **可验证**：`8个品组合` 重算原料成本 = **2.22 元**、`9个品组合` = **3.776 元**，
   与报价表 `原料金额` 单元格完全一致（见 `tests/test_app.py`）。

---

## 3. 网页使用说明

左侧录入、右侧出结果，改任意参数后按 **核价计算**（或 `Ctrl/Cmd + Enter`）重新计算。

### 3.1 录入配方

* **品名输入**：支持模糊补全。输入「桂」会弹出桂花、桂枝等候选（含元/g 与分类），
  用 `↑ ↓` 选择、`Enter` / `Tab` 确认、`Esc` 关闭。输入框下方实时显示该原料单价，
  未收录的品名会显示红色「未收录」。
* **品名容错**：`桑葚三角包`、`桑葚`、`山楂颗粒/山楂丁` 等写法都能匹配到基础品名。
* **三种配比口径**（顶部按钮切换，切换后每行数值重置为该口径的默认值）：

  | 口径 | 每行填什么 | 换算方式 |
  | --- | --- | --- |
  | 按占比 % | 百分比 | 以「占比合计」归一为 100%，再乘每包规格 → 每包克数 |
  | 按每包克数 g | 该原料在一包里的克数 | 合计即每包规格（与规格不一致时以合计为准并提示） |
  | 按批次总克数 g | 本批次该原料总投料克数 | ÷ 包数 → 每包克数 |

* **辅助按钮**：`＋ 添加原料`、`平均分配配比`（余数补到最后一行，合计精确）、`清空配方`、每行 `×` 删除。

### 3.2 规格与成本参数

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| 每包规格 (g) | 5 | 一包的净含量；批次口径下由 批次总克数 ÷ 包数 推出 |
| 包数（下单量） | 500 | 订单总价 = 每包报价 × 包数 |
| 损耗率 | 0.02 | 投料量 = 每包净克数 ÷ (1 − 损耗率) |
| 包材成本 (元/包) | 0.12 | 三角包滤纸袋等 |
| 人工成本 (元/包) | 0.08 | 分装 / 称量 / 封口 |
| 加价率 | 0.25 | 毛利加成 |
| 税率 | 0 | 需要含税报价时填 0.06 / 0.13 等 |

默认值存在 `data.json` 的 `defaults` 里，改那里即可改页面初始值；点 `恢复默认` 回到这套值。

### 3.3 读取结果

* **大号数字**：每包报价（元 / 包），下方是「N 包合计 ¥X」与「折合 ¥Y / kg」。
* **四个关键成本**：原料成本/包、包材+人工/包、单位总成本/包、毛利/包。
* **明细表**：每行的单价(元/g)、配比输入、占比、每包克数、成本/包、成本占比，末行合计。
* **补充指标**：投料量/包（含损耗）、损耗成本/包、加价金额、税额、批次原料成本、批次净重。
* **提示区**：占比不足 100%、规格与克数不符、品名未收录（附相近品名建议）、
  多来源报价冲突（列出各来源单价，默认取值 + 待复核提醒）。

### 3.4 预设配方

右侧可一键载入报价表里的 `8个品组合`、`9个品组合`：自动切到「按每包克数」、
把规格设为该组合总重（150 g / 200 g）、按表内克数填好各行并立即计价。

---

## 4. 计价公式

单位统一：单价 **元/克**，重量 **克**。

```
每包某原料净克数  net_g      ← 由三种配比口径之任一换算得到
投料量            feed_g     = net_g / (1 - 损耗率)
原料成本/包       raw_cost   = Σ (feed_g × 单价)
单位总成本/包     unit_cost  = raw_cost + 包材成本 + 人工成本
含税报价/包       quote      = round_half_up( unit_cost × (1 + 加价率) × (1 + 税率), 2 )
毛利/包           profit     = quote − unit_cost
订单总价          order      = round_half_up( quote × 包数, 2 )
折合公斤价        per_kg     = quote / 每包规格 × 1000
```

金额按「分」四舍五入（`round_half_up`，避免 Python 银行家进位带来的 ±0.01 抖动）。
当占比合计不是 100%、或克数合计与规格不一致时，系统会按实际合计归一化并在页面提示，不会静默改数。

---

## 5. HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 核价页面 |
| GET | `/api/materials?q=桑&limit=500` | 原料列表 / 关键字检索（匹配正式品名与别名，limit 上限 1000） |
| GET | `/api/presets` | 预设配方 + 默认参数 |
| GET | `/api/health` | 健康检查（原料数、预设数、数据文件名、版本） |
| POST | `/api/quote` | 核价，返回完整明细 |

### `POST /api/quote` 请求

```json
{
  "mode": "percent",
  "items": [
    { "name": "桑葚",   "value": 20 },
    { "name": "桂花",   "value": 5  },
    { "name": "橘皮",   "value": 30 },
    { "name": "甘草",   "value": 15 },
    { "name": "薄荷茶", "value": 30 }
  ],
  "bag_size_g": 5,
  "quantity": 500,
  "loss_rate": 0.02,
  "packaging_cost_per_bag": 0.12,
  "labor_cost_per_bag": 0.08,
  "margin_rate": 0.25,
  "vat_rate": 0
}
```

`mode` 取 `percent` / `per_bag` / `batch`；`items[].value` 的含义随 `mode` 变化。
除 `mode` 与 `items` 外的字段都可省略，省略时取 `data.json` 的 `defaults`。

响应（节选）：

```jsonc
{
  "ok": true,
  "mode": "percent",
  "items": [ { "name": "乌梅", "price_per_g": 0.014, "ratio": 0.2, "per_bag_g": 1.0,
               "feed_g_per_bag": 1.0204, "cost_per_bag": 0.0143, "cost_share": 0.1887 } ],
  "totals": { "per_bag_weight_g": 5.0, "raw_cost_per_bag": 0.0755,
              "unit_cost_per_bag": 0.2755, "quote_price_per_bag": 0.34,
              "order_total": 170.0, "price_per_kg": 68.0 },
  "warnings": [],
  "conflicts": []
}
```

失败时返回 HTTP 400 与 `{"ok": false, "error": "...", "field": "items[0].value"}`。

```bash
curl -s http://127.0.0.1:5000/api/quote \
  -H 'Content-Type: application/json' \
  -d '{"mode":"per_bag","items":[{"name":"桑葚","value":3},{"name":"桂花","value":2}]}'
```

---

## 6. 自测

```bash
python3 tests/test_app.py
```

覆盖 data.json 结构（元/kg = 元/g × 1000、必需字段、黄芪修正留痕）、
两组预设与报价表金额一致（2.22 / 3.776）、三种配比口径、别名词匹配、
未知品名跳过并提示、10 类参数校验错误码、以及 5 个 HTTP 接口，共 56 项。

---

## 7. 说明与已知限制

* 开发服务器（`flask run` / `app.run`）仅适合本机与内网试用；对外部署请用
  `waitress-serve` / `gunicorn` 之类的 WSGI 服务器。
* 价格库是**静态快照**：报价表更新后需重新运行 `tools/extract_prices.py` 生成 `data.json`
  并重启服务（页面顶部的「数据源」徽标显示当前文件名）。
* `Sheet1` 中 `5个品 / 6个品 / 7个品 / 10个品` 与首行「黄芪茯苓甘草山楂（5g30包）」
  因配方缺失或单价为占位值 `42` 未收录；需要时可在页面上手动录入这些配方计价。
* 9 条多来源报价差异（如丹参、当归、党参）默认按 `price_priority` 取第一个来源，
  实际下单前请在结果区的「价格冲突」提示里人工确认。
* 页面不保存历史报价；如需留档，请自行调用 `/api/quote` 落库。