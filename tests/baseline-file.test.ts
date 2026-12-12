/**
 * 参数容差基线文件：分档加载、合法性校验、环境变量覆盖、择档回落。
 *
 * 本文件守三条现场口径：
 * 1. 随仓库分发的 baselines/ultrasound-baseline.json 与内置表**逐字一致**（不许单边改）；
 * 2. 缺档部位回落到默认档，并且**留得下痕迹**（warning sink + 原因码）；
 * 3. 非法基线**启动即失败**，且错误码指得出是哪个字段哪一处问题。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BASELINE_BUILTIN_ALIAS,
  BaselineError,
  PACKAGED_BASELINE_PATH,
  buildCalibrationTableFromDocument,
  createTierResolver,
  loadCalibrationTable,
  loadCalibrationTableFromFile,
} from '../src/gate/baseline-file.js';
import {
  CALIBRATION_TIERS,
  effectiveRange,
  resolveTier,
  type CalibrationTier,
} from '../src/gate/calibration.js';
import type { AcquisitionParam, AcquisitionTag } from '../src/inbound/parsers/types.js';

let workDir = '';

/** 采集参数构造：与 rules-gate.test.ts 同一套字段口径，避免测试自带一套假形状。 */
function param(
  tag: AcquisitionTag,
  value: string | null,
  numeric: number | null,
  unit: string | null,
): AcquisitionParam {
  return { tag, identifier: tag, value, numeric, unit, setId: 1, occurrence: 1 };
}

function num(tag: AcquisitionTag, value: number, unit: string): AcquisitionParam {
  return param(tag, String(value), value, unit);
}

function text(tag: AcquisitionTag, value: string): AcquisitionParam {
  return param(tag, value, null, null);
}

/** 写一份临时基线文件，返回绝对路径。 */
function writeBaseline(name: string, content: unknown): string {
  const path = join(workDir, name);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  return path;
}

/** 取一份合法文档的深拷贝，便于各用例局部改坏。 */
function validDoc(): Record<string, unknown> {
  return JSON.parse(readFileSync(PACKAGED_BASELINE_PATH, 'utf8')) as Record<string, unknown>;
}

/** 取文档里第 i 个部位档。随仓库分发的基线档位顺序是固定的，用例按序号定位。 */
function tierAt(doc: Record<string, unknown>, i: number): Record<string, unknown> {
  const tiers = doc['tiers'] as Record<string, unknown>[];
  const tier = tiers[i];
  if (tier === undefined) throw new Error(`合法文档里不该缺第 ${i} 个档`);
  return tier;
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'ucg-baseline-'));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('随仓库分发的基线资产', () => {
  it('baselines/ultrasound-baseline.json 五档齐备且含默认档', () => {
    const built = buildCalibrationTableFromDocument(validDoc(), PACKAGED_BASELINE_PATH);
    expect([...built.table.tiers.keys()].sort()).toEqual([...CALIBRATION_TIERS].sort());
    expect(built.table.defaultTier).toBe('默认');
    expect(built.table.source).toBe('ultrasound-baseline.json');
  });

  it('文件内容与内置表 deep-equal（单边改动会被本用例挡住）', () => {
    const fromFile = buildCalibrationTableFromDocument(validDoc(), PACKAGED_BASELINE_PATH).table;
    const fromBuiltin = loadCalibrationTable({}).table;
    const shape = (t: ReturnType<typeof buildCalibrationTableFromDocument>['table']) => ({
      defaultTier: t.defaultTier,
      tolerance: t.tolerance,
      timeWindowMinutes: t.timeWindowMinutes,
      tiers: [...t.tiers.keys()].sort().map((tier) => {
        const b = t.tiers.get(tier as CalibrationTier)!;
        return { tier: b.tier, bodyParts: b.bodyParts, examTypes: b.examTypes, ranges: b.ranges };
      }),
    });
    expect(shape(fromFile)).toEqual(shape(fromBuiltin));
  });

  it('加载期报出跨档关键词包含关系（肾 → 肾动脉，择档歧义来源可见）', () => {
    const { warnings } = buildCalibrationTableFromDocument(validDoc(), PACKAGED_BASELINE_PATH);
    expect(warnings.some((w) => w.includes('「肾」（腹部 档）') && w.includes('「肾动脉」（血管 档）'))).toBe(true);
  });
});

describe('五档各一用例：部位 × 检查类型 → 区间', () => {
  const table = loadCalibrationTable({}).table;

  const cases: ReadonlyArray<{ bodyPart: string; examType: string; tier: CalibrationTier; note: string }> = [
    { bodyPart: '肝脏+胆囊', examType: '常规', tier: '腹部', note: '腹部常规' },
    { bodyPart: '心脏（心脏彩超）', examType: '常规', tier: '心脏', note: '心脏常规' },
    { bodyPart: '甲状腺', examType: '床旁', tier: '浅表', note: '浅表床旁' },
    { bodyPart: '颈动脉', examType: '常规', tier: '血管', note: '血管常规' },
    { bodyPart: '眼球', examType: '常规', tier: '默认', note: '未设档部位回落默认' },
  ];

  for (const c of cases) {
    it(`${c.note}：${c.bodyPart}/${c.examType} → ${c.tier}`, () => {
      const hit = resolveTier(table, c.bodyPart, c.examType);
      expect(hit.tier).toBe(c.tier);
      expect(hit.fallback).toBe(c.tier === '默认');
      // 择到的档必须真的有区间可判
      expect(effectiveRange(table, hit.tier, 'FREQ').max).toBeGreaterThan(0);
    });
  }

  it('同部位多档按最长关键词取档：肾动脉 → 血管（长 3）而非腹部（肾，长 1）', () => {
    const hit = resolveTier(table, '双侧肾动脉', '常规');
    expect(hit).toMatchObject({ tier: '血管', fallback: false, matchedBodyPart: '肾动脉' });
  });

  it('检查类型不在档内限定范围时该档出局：甲状腺急诊不落浅表档', () => {
    // 浅表档限定 常规/床旁；急诊时它出局，且没有别的档接「甲状腺」→ 回落默认
    const hit = resolveTier(table, '甲状腺', '急诊');
    expect(hit.tier).toBe('默认');
    expect(hit.fallback).toBe(true);
  });

  it('心脏档限定常规/急诊：床旁心超落默认档', () => {
    expect(resolveTier(table, '心超', '床旁').tier).toBe('默认');
  });

  it('同一输入重复择档结果稳定（并列时按档名定序）', () => {
    const first = resolveTier(table, '肾动脉', '常规');
    for (let i = 0; i < 5; i += 1) {
      expect(resolveTier(table, '肾动脉', '常规')).toEqual(first);
    }
  });
});

describe('缺档回落必须留痕', () => {
  it('createTierResolver 把回落写成 warning 日志，而不是静默用默认区间', () => {
    const table = loadCalibrationTable({}).table;
    const lines: string[] = [];
    const resolve = createTierResolver(table, (level, message) => {
      lines.push(`${level}:${message}`);
    });
    const hit = resolve('眼球', '常规');
    expect(hit.fallback).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('warn');
    expect(lines[0]).toContain('BASELINE_TIER_FALLBACK');
    expect(lines[0]).toContain('眼球');
  });

  it('命中档时不产生 warning', () => {
    const table = loadCalibrationTable({}).table;
    const lines: string[] = [];
    const resolve = createTierResolver(table, (_l, m) => lines.push(m));
    expect(resolve('甲状腺', '常规').fallback).toBe(false);
    expect(lines).toHaveLength(0);
  });

  it('规则层把回落写成原因码 RULE_BASELINE_TIER_FALLBACK', async () => {
    const { evaluateRuleGate } = await import('../src/gate/rules.js');
    const at = '2026-03-04T10:00:00';
    const result = evaluateRuleGate(
      {
        recordKey: 'ACC-FALLBACK-0001',
        bodyPart: '眼球',
        examType: '常规',
        urgency: 'ROUTINE',
        orderTime: '2026-03-04T09:00:00',
        capturedAt: at,
        params: {
          FREQ: num('FREQ', 3.5, 'MHz'),
          DEPTH: num('DEPTH', 12, 'cm'),
          GAIN: num('GAIN', 55, 'dB'),
          FRAME_RATE: num('FRAME_RATE', 25, 'fps'),
          SCALE: text('SCALE', 'A 段 5cm 间隔'),
          POSITION: text('POSITION', '仰卧位'),
        },
      },
      loadCalibrationTable({}).table,
    );
    expect(result.reasonCodes).toContain('RULE_BASELINE_TIER_FALLBACK');
    expect(result.tierFallback).toBe(true);
    expect(result.advisories.join('')).toContain('回落到默认档');
  });
});

describe('BASELINE_PATH 覆盖', () => {
  it('指向合法文件时按文件加载，source 落到文件标识', () => {
    const doc = validDoc();
    doc['source'] = '院区B定制基线';
    const path = writeBaseline('b-baseline.json', doc);
    const loaded = loadCalibrationTable({ BASELINE_PATH: path });
    expect(loaded.path).toBe(path);
    expect(loaded.table.source).toBe('院区B定制基线');
  });

  it('留空或设为 builtin 时用内置表，不碰文件系统', () => {
    expect(loadCalibrationTable({}).path).toBeNull();
    expect(loadCalibrationTable({ BASELINE_PATH: BASELINE_BUILTIN_ALIAS }).path).toBeNull();
    expect(loadCalibrationTable({ BASELINE_PATH: '   ' }).path).toBeNull();
  });

  it('相对路径按工作目录解析', () => {
    const cwd = process.cwd();
    try {
      process.chdir(workDir);
      writeBaseline('rel-baseline.json', validDoc());
      const loaded = loadCalibrationTable({ BASELINE_PATH: './rel-baseline.json' });
      expect(loaded.path).toBe(join(workDir, 'rel-baseline.json'));
    } finally {
      process.chdir(cwd);
    }
  });

  it('现场可只改容差与时窗，区间沿用缺省档', () => {
    const doc = validDoc();
    doc['tolerance'] = { FREQ: 2, DEPTH: 2, GAIN: 10, FRAME_RATE: 4 };
    doc['timeWindowMinutes'] = { 常规: 2880, 急诊: 120, 床旁: 2880 };
    const path = writeBaseline('tolerance-only.json', doc);
    const table = loadCalibrationTable({ BASELINE_PATH: path }).table;
    expect(table.tolerance.GAIN).toBe(10);
    expect(table.timeWindowMinutes.急诊).toBe(120);
    expect(resolveTier(table, '肝脏', '常规').tier).toBe('腹部');
  });
});

describe('非法基线：启动即报明确错误码', () => {
  const expectCode = (fn: () => unknown, code: string, pointerPart?: string): void => {
    try {
      fn();
      throw new Error(`本该抛 ${code}，却正常返回了`);
    } catch (err) {
      expect(err).toBeInstanceOf(BaselineError);
      expect((err as BaselineError).code).toBe(code);
      if (pointerPart !== undefined) expect((err as BaselineError).pointer).toContain(pointerPart);
    }
  };

  it('文件不存在 → BASELINE_FILE_NOT_FOUND', () => {
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: join(workDir, '不存在.json') }), 'BASELINE_FILE_NOT_FOUND');
  });

  it('JSON 不合法 → BASELINE_FILE_INVALID_JSON', () => {
    const path = writeBaseline('bad-json.json', '{ "tiers": [ ');
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_FILE_INVALID_JSON');
  });

  it('区间上下限颠倒 → BASELINE_INVALID_RANGE，并指出是哪档哪个参数', () => {
    const doc = validDoc();
    tierAt(doc, 1)['ranges'] = {
      FREQ: { min: 6, max: 2, unit: 'MHz' },
      DEPTH: { min: 8, max: 24, unit: 'cm' },
      GAIN: { min: 40, max: 90, unit: 'dB' },
      FRAME_RATE: { min: 20, max: 60, unit: 'fps' },
    };
    const path = writeBaseline('bad-range.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_INVALID_RANGE', 'ranges.FREQ');
  });

  it('缺某个参数区间 → BASELINE_MISSING_TAG_RANGE（不允许留空后由别处补）', () => {
    const doc = validDoc();
    const ranges = tierAt(doc, 0)['ranges'] as Record<string, unknown>;
    delete ranges['DEPTH'];
    const path = writeBaseline('missing-depth.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_MISSING_TAG_RANGE', 'DEPTH');
  });

  it('容差为负 → BASELINE_INVALID_TOLERANCE', () => {
    const doc = validDoc();
    doc['tolerance'] = { FREQ: -1, DEPTH: 1, GAIN: 5, FRAME_RATE: 2 };
    const path = writeBaseline('bad-tolerance.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_INVALID_TOLERANCE', 'tolerance.FREQ');
  });

  it('时窗非正数 → BASELINE_INVALID_TIME_WINDOW', () => {
    const doc = validDoc();
    doc['timeWindowMinutes'] = { 常规: 1440, 急诊: 0, 床旁: 1440 };
    const path = writeBaseline('bad-window.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_INVALID_TIME_WINDOW', '急诊');
  });

  it('未知检查类型 → BASELINE_UNKNOWN_EXAM_TYPE', () => {
    const doc = validDoc();
    tierAt(doc, 1)['examTypes'] = ['常规', '急诊加床'];
    const path = writeBaseline('bad-examtype.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_UNKNOWN_EXAM_TYPE');
  });

  it('未知部位档 → BASELINE_UNKNOWN_TIER', () => {
    const doc = validDoc();
    tierAt(doc, 0)['tier'] = '妇产';
    const path = writeBaseline('bad-tier.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_UNKNOWN_TIER', 'tier');
  });

  it('档位重复定义 → BASELINE_DUPLICATE_TIER', () => {
    const doc = validDoc();
    const tiers = doc['tiers'] as unknown[];
    const first = tiers[0];
    if (first === undefined) throw new Error('合法文档里不该缺第 0 个档');
    tiers.push(first);
    const path = writeBaseline('dup-tier.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_DUPLICATE_TIER');
  });

  it('默认档未定义 → BASELINE_UNKNOWN_DEFAULT_TIER（回落目标必须真实存在）', () => {
    const doc = validDoc();
    // defaultTier 写的名字本身合法（不是打错字），但 tiers 里没有这一档
    doc['defaultTier'] = '心脏';
    doc['tiers'] = (doc['tiers'] as unknown[]).filter(
      (t) => (t as Record<string, unknown>)['tier'] !== '心脏',
    );
    const path = writeBaseline('bad-default.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_UNKNOWN_DEFAULT_TIER');
  });

  it('写了未知参数名 → BASELINE_UNKNOWN_TAG（不静默忽略，防止打错字）', () => {
    const doc = validDoc();
    const ranges = tierAt(doc, 0)['ranges'] as Record<string, unknown>;
    ranges['DEPTEH'] = { min: 4, max: 20, unit: 'cm' };
    const path = writeBaseline('typo-tag.json', doc);
    expectCode(() => loadCalibrationTable({ BASELINE_PATH: path }), 'BASELINE_UNKNOWN_TAG', 'DEPTEH');
  });

  it('根节点不是对象 / tiers 非数组 → BASELINE_FILE_INVALID_SCHEMA', () => {
    expectCode(() => buildCalibrationTableFromDocument([], 'x'), 'BASELINE_FILE_INVALID_SCHEMA');
    const doc = validDoc();
    doc['tiers'] = {};
    expectCode(() => buildCalibrationTableFromDocument(doc, 'x'), 'BASELINE_FILE_INVALID_SCHEMA', 'tiers');
  });
});
