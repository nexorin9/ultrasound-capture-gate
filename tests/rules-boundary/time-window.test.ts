/**
 * 时窗边界：开单→采集间隔的上下沿、急诊收窄、时钟倒挂、不可解析时间，
 * 以及三种现场时间写法（HL7 TS 原串 / ISO / SQLite 本地串）混用时是否等价。
 *
 * 现场现实：急诊床边超声要求「开单后一小时内采到」，常规片子则允许隔天补采。
 * 规则层只核「隔了多久」，不核「该不该准入」；越过时窗一律**阻断**（转人工），
 * 与参数超界不同——后者只提示不拦停。
 *
 * 同时守住 Task 22 期间修掉的一处真实缺陷：带时区偏移的 ISO 串
 * （`2026-03-04T09:20:00+08:00`）此前解析失败，会被误判成 RULE_TIME_UNPARSABLE。
 */

import { describe, expect, it } from 'vitest';

import { parseGateTimestamp, evaluateRuleGate } from '../../src/gate/rules.js';
import { completeInput } from './fixtures.js';

function withTimes(orderTime: string | null, capturedAt: string | null, extra: Record<string, unknown> = {}) {
  return evaluateRuleGate({ ...completeInput(), orderTime, capturedAt, ...extra });
}

describe('时窗边界（腹部常规，窗口 1440 分钟）', () => {
  it('恰好等于时窗上限仍算界内（闭区间）', () => {
    const result = withTimes('2026-03-04T10:00:00', '2026-03-05T10:00:00');
    expect(result.timeWindow.elapsedMinutes).toBe(24 * 60);
    expect(result.timeWindow.withinWindow).toBe(true);
    expect(result.reasonCodes).not.toContain('RULE_TIME_OUT_OF_WINDOW');
    expect(result.hasBlocking).toBe(false);
  });

  it('超出时窗一分钟即记 RULE_TIME_OUT_OF_WINDOW 并阻断', () => {
    const result = withTimes('2026-03-04T10:00:00', '2026-03-05T10:01:00');
    expect(result.timeWindow.elapsedMinutes).toBe(24 * 60 + 1);
    expect(result.timeWindow.withinWindow).toBe(false);
    expect(result.reasonCodes).toContain('RULE_TIME_OUT_OF_WINDOW');
    expect(result.hasBlocking).toBe(true);
  });

  it('同一时刻采集（elapsed=0）判界内', () => {
    const result = withTimes('2026-03-04T10:00:00', '2026-03-04T10:00:00');
    expect(result.timeWindow.elapsedMinutes).toBe(0);
    expect(result.timeWindow.withinWindow).toBe(true);
    expect(result.hasBlocking).toBe(false);
  });

  it('急诊收窄到 60 分钟：10:00 开单、11:00 采集正好压线判界内', () => {
    const result = evaluateRuleGate({
      ...completeInput(),
      urgency: 'STAT',
      orderTime: '2026-03-04T10:00:00',
      capturedAt: '2026-03-04T11:00:00',
    });
    expect(result.timeWindow.windowMinutes).toBe(60);
    expect(result.timeWindow.elapsedMinutes).toBe(60);
    expect(result.timeWindow.withinWindow).toBe(true);
    expect(result.hasBlocking).toBe(false);
  });

  it('急诊超 1 分钟即阻断：61 分钟', () => {
    const result = evaluateRuleGate({
      ...completeInput(),
      urgency: '急诊',
      orderTime: '2026-03-04T10:00:00',
      capturedAt: '2026-03-04T11:01:00',
    });
    expect(result.timeWindow.windowMinutes).toBe(60);
    expect(result.timeWindow.elapsedMinutes).toBe(61);
    expect(result.reasonCodes).toContain('RULE_TIME_OUT_OF_WINDOW');
    expect(result.hasBlocking).toBe(true);
  });

  it('同一间隔在常规档下界内、在急诊档下阻断——窗口确实跟着危急级别走', () => {
    const order = '2026-03-04T10:00:00';
    const captured = '2026-03-04T11:01:00';
    expect(withTimes(order, captured).hasBlocking).toBe(false);
    expect(evaluateRuleGate({ ...completeInput(), urgency: 'STAT', orderTime: order, capturedAt: captured }).hasBlocking).toBe(
      true,
    );
  });

  it('越窗提示写清间隔与允许时长，供技师对照工作站时钟', () => {
    const result = withTimes('2026-03-04T10:00:00', '2026-03-05T10:30:00');
    expect(result.advisories.some((a) => a.includes('1440') || a.includes('1440 分钟'))).toBe(true);
    expect(result.advisories.some((a) => a.includes('时窗'))).toBe(true);
  });
});

describe('采集早于开单（工作站时钟倒挂）', () => {
  it('记 RULE_TIME_BEFORE_ORDER 并阻断，提示点名工作站时钟', () => {
    const result = withTimes('2026-03-04T10:30:00', '2026-03-04T10:00:00');
    expect(result.timeWindow.beforeOrder).toBe(true);
    expect(result.timeWindow.elapsedMinutes).toBe(-30);
    expect(result.timeWindow.withinWindow).toBe(false);
    expect(result.reasonCodes).toContain('RULE_TIME_BEFORE_ORDER');
    expect(result.advisories.some((a) => a.includes('早于开单时间') && a.includes('工作站时钟'))).toBe(true);
    expect(result.hasBlocking).toBe(true);
  });

  it('倒挂与越窗互斥：负间隔不重复记 RULE_TIME_OUT_OF_WINDOW', () => {
    const result = withTimes('2026-03-04T23:00:00', '2026-03-04T01:00:00');
    expect(result.reasonCodes).toContain('RULE_TIME_BEFORE_ORDER');
    expect(result.reasonCodes).not.toContain('RULE_TIME_OUT_OF_WINDOW');
  });
});

describe('时间不可解析', () => {
  it('自然语言时间判 RULE_TIME_UNPARSABLE：不阻断，但提示人工核对', () => {
    const result = withTimes('2026-03-04T09:00:00', '昨天上午');
    expect(result.timeWindow.capturedAtParsed).toBe(false);
    expect(result.timeWindow.elapsedMinutes).toBeNull();
    expect(result.timeWindow.withinWindow).toBe(false);
    expect(result.reasonCodes).toContain('RULE_TIME_UNPARSABLE');
    expect(result.advisories.some((a) => a.includes('不是可解析的时间格式'))).toBe(true);
    expect(result.hasBlocking).toBe(false);
  });

  it('开单时间同样不可解析时不阻断，但两家时间都不可解析时给出明确提示', () => {
    const result = withTimes('前天', '上周某天');
    expect(result.timeWindow.orderTimeParsed).toBe(false);
    expect(result.timeWindow.capturedAtParsed).toBe(false);
    expect(result.reasonCodes).toContain('RULE_TIME_UNPARSABLE');
  });
});

describe('三种现场时间写法混用', () => {
  it('HL7 TS 原串与本地 ISO 串指向同一时刻时，时窗结论一致', () => {
    const hl7 = withTimes('20260304090000', '20260304100000');
    const iso = withTimes('2026-03-04T09:00:00', '2026-03-04T10:00:00');
    expect(hl7.timeWindow.elapsedMinutes).toBe(iso.timeWindow.elapsedMinutes);
    expect(hl7.timeWindow.elapsedMinutes).toBe(60);
  });

  it('带偏移的 ISO 串与不带偏移的本地串等价（Task 22 修掉：此前解析失败）', () => {
    expect(parseGateTimestamp('2026-03-04T09:20:00+08:00')).toBe(parseGateTimestamp('2026-03-04T09:20:00'));
    expect(parseGateTimestamp('20260304092000+0800')).toBe(parseGateTimestamp('2026-03-04T09:20:00+08:00'));
  });

  it('带偏移的 ISO 串不再被记成不可解析', () => {
    const result = withTimes('2026-03-04T09:00:00+08:00', '2026-03-04T10:00:00+08:00');
    expect(result.timeWindow.orderTimeParsed).toBe(true);
    expect(result.timeWindow.capturedAtParsed).toBe(true);
    expect(result.timeWindow.elapsedMinutes).toBe(60);
    expect(result.reasonCodes).not.toContain('RULE_TIME_UNPARSABLE');
  });

  it('SQLite 本地时间串（空格分隔）与 ISO 等价', () => {
    const result = withTimes('2026-03-04 09:00:00', '2026-03-04 10:00:00');
    expect(result.timeWindow.elapsedMinutes).toBe(60);
  });

  it('纯日期串按当日零点解释，可解析但粒度只到天', () => {
    expect(parseGateTimestamp('20260304')).not.toBeNull();
    expect(parseGateTimestamp('202603040920')).not.toBeNull();
    expect(parseGateTimestamp('')).toBeNull();
  });
});