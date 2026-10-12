# 输出样例：规则层基线文件

> 本文记录 `npm run export:baseline` 生成的两份文件的**真实结构与真实片段**。
> 基线本身是运行时产物（`data/` 不入库），入库的是本文档——换人换机时照着本文
> 就能看懂基线长什么样。字段口径见 [`baseline-export.md`](./baseline-export.md)。

生成命令与可复现性自检：

```bash
npm run export:baseline            # 落 data/baselines/
npm run export:baseline -- --check # 同一输入跑两遍，逐字节比对
```

## 目录结构

```text
data/baselines/
├── rules-baseline.jsonl      # 24 行，每行一条记录的规则判定 + 人工标注
└── baseline-manifest.json    # 本次导出的口径与统计摘要
```

当前样例集（`ultrasound-capture-gate-sample-set` v`2026.10.1`）在内置基线档下
导出：**24 行 / 17 844 字节**，`sha256` 记在清单里，两次导出完全一致。

## `baseline-manifest.json`

```json
{
  "schema": "baseline.rules.v1",
  "sample_set_id": "ultrasound-capture-gate-sample-set",
  "sample_set_version": "2026.10.1",
  "calibration_source": "builtin",
  "calibration_default_tier": "默认",
  "record_count": 24,
  "category_counts": { "clean": 6, "combination": 6, "note_conflict": 6, "dirty": 6 },
  "blocking_count": 7,
  "expected_blocking_count": 7,
  "out_of_range_count": 2,
  "tier_fallback_count": 4,
  "advisory_count": 8,
  "jsonl_file": "rules-baseline.jsonl",
  "jsonl_bytes": 17844,
  "jsonl_lines": 24,
  "jsonl_sha256": "…64 位十六进制摘要…"
}
```

`blocking_count` 与 `expected_blocking_count` 都是 7：规则层判该拦的 7 条，
人工标注也正好是这 7 条，两侧对齐——这是样例集能当对照底稿的前提。
清单**不含导出时间戳**，否则两次导出不可能字节一致。

## `rules-baseline.jsonl` 片段

每行一条完整记录，字段顺序固定为 `schema → case_id → category → title →
category_label → tier → tier_fallback → baseline_source → missing_count →
missing_tags → reason_codes → elapsed_minutes → window_minutes → within_window →
param_checks → advisory_count → has_blocking → expected_blocking →
expected_missing_tags → model_only`。

下面四行分别代表四类现场，行内为**真实导出内容**（为便于阅读已折行，文件中是单行）。

### 干净采集：全绿

```json
{"schema":"baseline.rules.v1","case_id":"ACC-CLEAN-001","category":"clean",
 "title":"腹部常规：肝脏+胆囊，六项必填齐、值在档内、当日完成","category_label":"干净采集",
 "tier":"腹部","tier_fallback":0,"baseline_source":"builtin","missing_count":0,
 "missing_tags":[],"reason_codes":[],"elapsed_minutes":35,"window_minutes":1440,
 "within_window":1,
 "param_checks":[{"tag":"FREQ","value":3.5,"min":1,"max":7,"in_range":1},
                 {"tag":"DEPTH","value":12,"min":3,"max":21,"in_range":1},
                 {"tag":"GAIN","value":55,"min":25,"max":85,"in_range":1},
                 {"tag":"FRAME_RATE","value":25,"min":13,"max":42,"in_range":1}],
 "advisory_count":0,"has_blocking":0,"expected_blocking":0,
 "expected_missing_tags":[],"model_only":[]}
```

`min/max` 是**叠加容差后**的实际区间：腹部档 `FREQ` 基础 2–6 MHz、容差 1.0，
故落成 1–7。

### 组合缺陷：缺项即阻断

```json
{"schema":"baseline.rules.v1","case_id":"ACC-COMBO-003","category":"combination",
 "title":"缺危急级别 + 缺标尺：排班机直接开单","category_label":"组合缺陷",
 "tier":"浅表","tier_fallback":0,"baseline_source":"builtin","missing_count":2,
 "missing_tags":["SCALE","危急级别"],
 "reason_codes":["RULE_MISSING_TAG","RULE_MISSING_URGENCY"],
 "elapsed_minutes":20,"window_minutes":1440,"within_window":1,
 "param_checks":[{"tag":"FREQ","value":10,"min":5,"max":16,"in_range":1},
                 {"tag":"DEPTH","value":3,"min":0,"max":6,"in_range":1},
                 {"tag":"GAIN","value":45,"min":15,"max":75,"in_range":1},
                 {"tag":"FRAME_RATE","value":40,"min":13,"max":62,"in_range":1}],
 "advisory_count":0,"has_blocking":1,"expected_blocking":1,
 "expected_missing_tags":["SCALE"],"model_only":[]}
```

`missing_tags` 里既有采集参数（`SCALE`），也有非参数缺项（`危急级别`）——
取不到危急级别就没法定急诊时窗，也不允许进自动放行。
注意 `expected_missing_tags` 只标了 `SCALE`：危急级别属规则层的额外拦截，
不属于人工标注的缺陷面，对照实验据此分开看「标注缺陷」与「规则附加拦截」。

### 注释冲突：数值全在档内，疑点只留给模型

```json
{"schema":"baseline.rules.v1","case_id":"ACC-NOTE-005","category":"note_conflict",
 "title":"标尺与深度互相矛盾的第二例：颈动脉标尺 0.5cm","category_label":"注释冲突",
 "tier":"血管","tier_fallback":0,"baseline_source":"builtin","missing_count":0,
 "missing_tags":[],"reason_codes":[],"elapsed_minutes":22,"window_minutes":1440,
 "within_window":1,
 "param_checks":[{"tag":"FREQ","value":6,"min":2,"max":11,"in_range":1},
                 {"tag":"DEPTH","value":8,"min":1,"max":11,"in_range":1},
                 {"tag":"GAIN","value":50,"min":25,"max":85,"in_range":1},
                 {"tag":"FRAME_RATE","value":30,"min":13,"max":47,"in_range":1}],
 "advisory_count":0,"has_blocking":0,"expected_blocking":0,
 "expected_missing_tags":[],
 "model_only":["标尺 0.5cm 与深度 8cm 不成比例，量程标注存疑"]}
```

规则层只核单值区间，核不了「标尺与深度互相矛盾」——`reason_codes` 为空、
`has_blocking=0`，疑点全落在 `model_only`。这一类正是模型层要补的部分。

### 档位回落：区间判得准不准另说

```json
{"schema":"baseline.rules.v1","case_id":"ACC-COMBO-005","category":"combination",
 "title":"部位无对应档 + 频率超界：眼球检查按腹部预设","category_label":"组合缺陷",
 "tier":"默认","tier_fallback":1,"baseline_source":"builtin","missing_count":0,
 "missing_tags":[],
 "reason_codes":["RULE_BASELINE_TIER_FALLBACK","RULE_PARAM_OUT_OF_RANGE"],
 "elapsed_minutes":20,"window_minutes":1440,"within_window":1,
 "param_checks":[{"tag":"FREQ","value":18,"min":0,"max":16,"in_range":0},
                 {"tag":"DEPTH","value":5,"min":0,"max":26,"in_range":1},
                 {"tag":"GAIN","value":60,"min":5,"max":105,"in_range":1},
                 {"tag":"FRAME_RATE","value":45,"min":8,"max":72,"in_range":1}],
 "advisory_count":1,"has_blocking":0,"expected_blocking":0,
 "expected_missing_tags":[],
 "model_only":["部位「眼球」在基线档里没有对应行，区间判定落在默认档上，可靠性低"]}
```

`tier_fallback=1` 表示部位「眼球」没有专属档、区间落在缺省档上；此时界外结论
**只作提示不拦停**（`has_blocking=0`），并同时把「档位本身不可靠」记进
`model_only`——区间判错的风险要跟人讲清楚，不能让技师误以为这是硬结论。

### 脏数据：两种收场方式

千分位写法（`3,5 MHz`）按非数值处理，落到缺项里阻断：

```json
{"schema":"baseline.rules.v1","case_id":"ACC-DIRTY-001","category":"dirty",
 "title":"频率写成带千分位：3,5 MHz","category_label":"脏数据","tier":"腹部",
 "tier_fallback":0,"baseline_source":"builtin","missing_count":1,
 "missing_tags":["FREQ"],"reason_codes":["RULE_TAG_NOT_NUMERIC"],
 "elapsed_minutes":30,"window_minutes":1440,"within_window":1,
 "param_checks":[{"tag":"DEPTH","value":12,"min":3,"max":21,"in_range":1},
                 {"tag":"GAIN","value":55,"min":25,"max":85,"in_range":1},
                 {"tag":"FRAME_RATE","value":25,"min":13,"max":42,"in_range":1}],
 "advisory_count":0,"has_blocking":1,"expected_blocking":1,
 "expected_missing_tags":["FREQ"],"model_only":[]}
```

而单位写法不认识时**不做区间判定**，只留一条提示，不误判成界外：

```json
{"schema":"baseline.rules.v1","case_id":"ACC-DIRTY-002","category":"dirty",
 "title":"增益单位不认识的写法：单位栏写「级」","category_label":"脏数据","tier":"浅表",
 "tier_fallback":0,"baseline_source":"builtin","missing_count":0,
 "missing_tags":[],"reason_codes":[],"elapsed_minutes":20,"window_minutes":1440,
 "within_window":1,
 "param_checks":[{"tag":"FREQ","value":10,"min":5,"max":16,"in_range":1},
                 {"tag":"DEPTH","value":3,"min":0,"max":6,"in_range":1},
                 {"tag":"GAIN","value":55,"min":15,"max":75,"in_range":1},
                 {"tag":"FRAME_RATE","value":40,"min":13,"max":62,"in_range":1}],
 "advisory_count":1,"has_blocking":0,"expected_blocking":0,
 "expected_missing_tags":[],"model_only":[]}
```

`param_checks` 里没有 `GAIN`——单位认不出来就不判界内界外，宁可少判不可错判。
`advisory_count=1` 说明这条仍被看见了。

## 拿基线去跑对照时的读法

| 要回答的问题 | 看哪几个字段 |
|--------------|--------------|
| 规则层漏没漏（模型看出来了、规则没看出来） | `model_only` 非空且 `reason_codes` 为空的记录 |
| 规则层有没有误报 | `has_blocking=1` 但 `expected_blocking=0` 的记录 |
| 换档之后判出了什么变化 | 两次 manifest 的 `jsonl_sha256`、`blocking_count`、`out_of_range_count` |
| 判定可靠性打折的地方 | `tier_fallback=1` 的记录（区间落在缺省档上） |
| 时间判不了的记录 | `elapsed_minutes=null`，不要当「在时窗内」用 |

## 相关

- 字段契约与导出命令：[`baseline-export.md`](./baseline-export.md)
- 原因码口径：[`reason-codes.md`](./reason-codes.md)