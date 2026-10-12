import { describe, expect, it } from 'vitest';

import {
  ConfigError,
  STATUS_DOMAIN_PLACEHOLDER,
  isModelConfigured,
  isOutboundConfigured,
  loadConfig,
  type EnvSource,
} from '../src/config.js';

const FULL: EnvSource = {
  FHIR_BASE_URL: 'https://fhir.example-hospital.cn',
  FHIR_CLIENT_ID: 'svc-ultrasound',
  FHIR_CLIENT_SECRET: 'env-only-secret',
};

describe('loadConfig 缺省值', () => {
  it('未给环境变量时用 2575 / 8080 / utf-8,gb18030 / ./data/gate.db', () => {
    const config = loadConfig({}, { strict: false });
    expect(config.inbound.port).toBe(2575);
    expect(config.http.port).toBe(8080);
    expect(config.inbound.encodings).toEqual(['utf-8', 'gb18030']);
    expect(config.db.path).toBe('./data/gate.db');
  });

  it('FHIR 基址补齐 R4 段并去掉尾斜杠', () => {
    const config = loadConfig({ ...FULL, FHIR_BASE_URL: 'https://fhir.hosp.cn///' });
    expect(config.outbound.fhir.baseUrl).toBe('https://fhir.hosp.cn/fhir/R4');
  });

  it('凭据只从环境变量取，不落在代码里：未配置则为 null 而非默认假值', () => {
    const config = loadConfig({}, { strict: false });
    expect(config.outbound.fhir.clientId).toBeNull();
    expect(config.outbound.fhir.clientSecret).toBeNull();
    expect(isOutboundConfigured(config)).toBe(false);
  });
});

describe('loadConfig 缺必填凭据时报明确错误码', () => {
  it('缺 FHIR 基址 → CFG_MISSING_FHIR_BASE_URL', () => {
    expect(() => loadConfig({})).toThrowError(ConfigError);
    try {
      loadConfig({});
      expect.unreachable('应当抛出');
    } catch (err) {
      const e = err as ConfigError;
      expect(e.code).toBe('CFG_MISSING_FHIR_BASE_URL');
      expect(e.variable).toBe('FHIR_BASE_URL');
    }
  });

  it('缺 client id → CFG_MISSING_FHIR_CLIENT_ID', () => {
    try {
      loadConfig({ FHIR_BASE_URL: FULL.FHIR_BASE_URL, FHIR_CLIENT_SECRET: 's' });
      expect.unreachable('应当抛出');
    } catch (err) {
      expect((err as ConfigError).code).toBe('CFG_MISSING_FHIR_CLIENT_ID');
    }
  });

  it('缺 client secret → CFG_MISSING_FHIR_CLIENT_SECRET', () => {
    try {
      loadConfig({ FHIR_BASE_URL: FULL.FHIR_BASE_URL, FHIR_CLIENT_ID: 'c' });
      expect.unreachable('应当抛出');
    } catch (err) {
      expect((err as ConfigError).code).toBe('CFG_MISSING_FHIR_CLIENT_SECRET');
    }
  });

  it('空串等同缺失（不算已配置）', () => {
    try {
      loadConfig({ ...FULL, FHIR_CLIENT_ID: '   ' });
      expect.unreachable('应当抛出');
    } catch (err) {
      expect((err as ConfigError).code).toBe('CFG_MISSING_FHIR_CLIENT_ID');
    }
  });
});

describe('loadConfig 数值与枚举校验', () => {
  it('端口越界 → CFG_INVALID_PORT', () => {
    expect(() => loadConfig({ MLLP_PORT: '70000' }, { strict: false })).toThrowError(
      /CFG_INVALID_PORT/,
    );
    expect(() => loadConfig({ HTTP_PORT: '0' }, { strict: false })).toThrowError(/CFG_INVALID_PORT/);
    expect(() => loadConfig({ MLLP_PORT: 'abc' }, { strict: false })).toThrowError(/CFG_INVALID_PORT/);
  });

  it('不支持的编码 → CFG_INVALID_ENCODING，并列出支持项', () => {
    try {
      loadConfig({ MLLP_ENCODINGS: 'utf-8,big5' }, { strict: false });
      expect.unreachable('应当抛出');
    } catch (err) {
      const e = err as ConfigError;
      expect(e.code).toBe('CFG_INVALID_ENCODING');
      expect(e.message).toContain('gb18030');
    }
  });

  it('编码大小写与重复项归一', () => {
    const config = loadConfig({ MLLP_ENCODINGS: 'GB18030, utf-8 ,gb18030' }, { strict: false });
    expect(config.inbound.encodings).toEqual(['gb18030', 'utf-8']);
  });

  it('模型超时非正整数 → CFG_INVALID_NUMBER', () => {
    expect(() => loadConfig({ MODEL_TIMEOUT_MS: '-1' }, { strict: false })).toThrowError(
      /CFG_INVALID_NUMBER/,
    );
  });
});

describe('模型与状态取值域', () => {
  it('只配模型基址不配模型名 → CFG_MISSING_MODEL_NAME', () => {
    try {
      loadConfig({ ...FULL, MODEL_BASE_URL: 'https://gw.hosp.cn/v1' });
      expect.unreachable('应当抛出');
    } catch (err) {
      expect((err as ConfigError).code).toBe('CFG_MISSING_MODEL_NAME');
    }
  });

  it('模型整体缺省 → isModelConfigured=false，判定走确定性降级', () => {
    const config = loadConfig({ ...FULL });
    expect(isModelConfigured(config)).toBe(false);
    expect(config.model.timeoutMs).toBe(15000);
  });

  it('FHIR_STATUS_DOMAIN 占位值不当作已配置，只记警告', () => {
    const config = loadConfig({ ...FULL, FHIR_STATUS_DOMAIN: STATUS_DOMAIN_PLACEHOLDER });
    expect(config.outbound.fhir.statusDomain).toBeNull();
    expect(config.warnings.join('\n')).toContain('FHIR_STATUS_DOMAIN');
  });

  it('状态取值域可注入多值并去重', () => {
    const config = loadConfig({ ...FULL, FHIR_STATUS_DOMAIN: 'registered,available,available' });
    expect(config.outbound.fhir.statusDomain).toEqual(['registered', 'available']);
  });
});

describe('非严格模式降级', () => {
  it('strict=false 且出站未配置：返回配置并把缺项写进 warnings', () => {
    const config = loadConfig({}, { strict: false });
    expect(isOutboundConfigured(config)).toBe(false);
    expect(config.warnings.length).toBeGreaterThan(0);
    expect(config.warnings.join('\n')).toContain('CFG_MISSING_FHIR_BASE_URL');
  });

  it('凭据齐全时无警告', () => {
    const config = loadConfig({ ...FULL, FHIR_STATUS_DOMAIN: 'registered' });
    expect(config.warnings).toEqual([]);
  });
});
