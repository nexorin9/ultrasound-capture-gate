# 规则层基线导出（对照实验数据源）

> 一条命令把「规则层只看得出什么」落成逐字节可复现的 JSONL。
> 这是「规则基线 vs 模型判读」对照实验的**底稿**：同一批采集记录先跑规则层、
> 再跑模型层，两边读同一份基线，才谈得上召回与误报。

生成方式：

```bash
npm run export:baseline            # 落 data/baselines/
npm run export:baseline -- --check # 只校验可复现性，不写文件
npm run export:baseline -- --stdout
```

## 为什么字段要「钉死」

对照实验要在不同时间、不同机器、不同人手里跑同一份数据，因此这份基线必须满足三条：

1. **同一输入两次导出逐字节一致**——不含当前时间、不含随机数、不依赖目录遍历顺序；
2. **字段顺序固定**——按 `BASELINE_FIELD_ORDER` 声明顺序插入，不靠对象字面量顺序碰运气；
3. **字段一经确定不再随意变更**——增删改字段必须同时升 `BASELINE_JSONL_SCHEMA_VERSION`，
   让旧基线被识别为「不是同一套口径」，而不是静默错位。

第 2 条在代码里有运行时断言：字段顺序对不上直接抛
`BASELINE_EXPORT_FIELD_ORDER`，宁可导出失败，也不产出一份口径错位的基线。

## 产出文件

| 文件 | 内容 | 是否进版本库 |
|------|------|--------------|
| `data/baselines/rules-baseline.jsonl` | 每行一条记录的规则判定 + 人工标注 | 否（`data/` 被 `.gitignore` 排除） |
| `data/baselines/baseline-manifest.json` | 本次导出的口径与统计摘要 | 否 |

基线是**运行时产物**：改了基线档表或样例集就重跑本命令，不入库；入库的是本文档
（字段契约）与 `docs/examples.md`（产物结构样例）。

## JSONL 行字段（顺序即契约）

一行 = **样例标识** + **规则层判定结果** + **人工标注的期望值**。

| # | 字段 | 类型 | 含义 |
|---|------|------|------|
| 1 | `schema` | string | 行结构版本，当前 `baseline.rules.v1` |
| 2 | `case_id` | string | 样例记录键，对照两侧用同一把钥匙对齐 |
| 3 | `category` | string | 样例类别：`clean` / `combination` / `note_conflict` / `dirty`；真实记录（无标注）为 `unlabeled` |
| 4 | `title` | string | 一句话人话描述这条样例在模拟什么现场 |
| 5 | `category_label` | string | 类别中文名（干净采集 / 组合缺陷 / 注释冲突 / 脏数据） |
| 6 | `tier` | string | 实际采用的基线档（腹部 / 心脏 / 浅表 / 血管 / 默认） |
| 7 | `tier_fallback` | 0/1 | 部位匹配不到专属档、是否回落到「默认」档 |
| 8 | `baseline_source` | string | 区间来源：内置档为 `builtin`，外部档表写实际路径 |
| 9 | `missing_count` | number | 缺项个数 |
| 10 | `missing_tags` | string[] | 缺了哪些必填采集参数（FREQ/DEPTH/GAIN/FRAME_RATE/SCALE/POSITION） |
| 11 | `reason_codes` | string[] | 规则层原因码，口径见 [`reason-codes.md`](./reason-codes.md) |
| 12 | `elapsed_minutes` | number \| null | 开单到采集的间隔分钟；时间不可解析时为 `null`，**不编造** |
| 13 | `window_minutes` | number | 该检查适用的时窗（常规 1440 / 急诊 60 分钟） |
| 14 | `within_window` | 0/1 | 是否落在时窗内；判不了时同样为 0 |
| 15 | `param_checks` | object[] | 各数值参数核验：`{tag, value, min, max, in_range}`，`min/max` 是**叠加容差后**的实际区间 |
| 16 | `advisory_count` | number | 提示条数（提示不拦停，只进人工核对清单） |
| 17 | `has_blocking` | 0/1 | 规则层是否阻断（缺项即阻断；参数界外只提示不拦停） |
| 18 | `expected_blocking` | 0/1 | **人工标注**的期望结论 |
| 19 | `expected_missing_tags` | string[] | **人工标注**的期望缺项 |
| 20 | `model_only` | string[] | **只有模型判读才看得出的疑点**，留给模型层对照 |

### 期望值为什么和判定值放同一行

`expected_*` 与 `model_only` 跟判定值同表存放，是为了让对照脚本在**一次读取**里
既能算模型判读的召回（对着 `expected_*` 算），又能算规则层的误报（对着
`has_blocking` 算）。标签只作参照，**不参与**任何门禁判定。

### 三条口径，务必分清

- **缺项 → 阻断**：六项必填缺任一项，`has_blocking=1`，转「待补」清单让技师补。
- **参数界外 → 只提示**：`in_range=0` 记进 `advisory_count`，不拦停；区间的 `min/max`
  是叠加容差后的闭区间（等于端点算在界内）。
- **单位不认识 → 只提示、不判界外**：`param_checks` 不产出该项，避免把「写法怪」
  误判成「数值怪」。

## 清单字段（`baseline-manifest.json`）

| 字段 | 含义 |
|------|------|
| `sample_set_id` / `sample_set_version` | 样例集标识与版本；换样例集必须换版本号 |
| `calibration_source` / `calibration_default_tier` | 本次导出用的区间来源与缺省档 |
| `record_count` / `category_counts` | 记录条数与分类计数 |
| `blocking_count` / `expected_blocking_count` | 规则层阻断数 / 人工标注期望阻断数；两者相等说明样例标注与规则口径对齐 |
| `out_of_range_count` | 参数界外处数（按参数逐处计，不按记录计） |
| `tier_fallback_count` / `advisory_count` | 档位回落条数 / 提示条数 |
| `jsonl_bytes` / `jsonl_lines` / `jsonl_sha256` | 产物的字节数、行数与摘要；两份基线 sha256 不同即口径已变 |

清单**不含导出时间戳**——留了时间戳，两次导出就不可能字节一致，可复现性自检
（`--check`）会永远失败。

## 错误码与退出码

| 错误码 | 退出码 | 触发条件 |
|--------|--------|----------|
| `BASELINE_EXPORT_NO_SAMPLES` | 2 | 样例集为空，拒绝导出空基线 |
| `BASELINE_EXPORT_DUPLICATE_KEY` | 3 | 样例记录键重复，或判定结果的记录键与样例键不一致 |
| `BASELINE_EXPORT_FIELD_ORDER` | 4 | 行字段顺序与 `BASELINE_FIELD_ORDER` 契约不符 |

## 现场用法

改完基线档表或样例集后重跑一次，把新的 `rules-baseline.jsonl` 交给跑分脚本，
比对「同一批记录换了档之后，规则层判出了什么变化」；两侧 sha256 不一致时，
先确认是档表变了还是样例集变了，再看 `category_counts` 与 `blocking_count`
的差异。

## 相关

- 原因码口径：[`reason-codes.md`](./reason-codes.md)
- 产物结构样例：[`examples.md`](./examples.md)
- 规则层实现：`src/gate/rules.ts`、`src/gate/baseline-export.ts`、`src/gate/sample-set.ts`