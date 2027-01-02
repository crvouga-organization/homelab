import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { list, row, text } from '../workload/collect/names';
import { wilson } from '../workload/quality';
import type { RunnerServices } from '../workload/runner';
import { summarize } from '../workload/statistics';
import {
  QUALITY_CATEGORIES,
  type QualityCaseResult,
  type QualityCategory,
  type QualityCategorySummary,
  type QualityResult,
  type RequestRecord,
} from './types';

export interface QualityToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface QualityCase {
  id: string;
  category: QualityCategory;
  system: string;
  prompt: string;
  maxTokens: number;
  tools?: QualityToolDefinition[] | undefined;
  expect:
    | {
        kind: 'tool_call';
        toolName: string;
        requiredArgs: Record<string, string | number | boolean>;
      }
    | {
        kind: 'no_tool_call';
        containsAny?: string[] | undefined;
      }
    | {
        kind: 'json_match';
        exact: Record<string, string | number | boolean>;
      }
    | {
        kind: 'pattern';
        patterns: string[];
        forbid?: string[] | undefined;
      };
}

const qualityCaseSchema: z.ZodType<QualityCase> = z.object({
  id: z.string().min(1).max(80),
  category: z.enum(QUALITY_CATEGORIES),
  system: z.string().min(1).max(2000),
  prompt: z.string().min(1).max(8000),
  maxTokens: z.number().int().positive().max(4096),
  tools: z
    .array(
      z.object({
        type: z.literal('function'),
        function: z.object({
          name: z.string(),
          description: z.string(),
          parameters: z.record(z.string(), z.unknown()),
        }),
      })
    )
    .optional(),
  expect: z.union([
    z.object({
      kind: z.literal('tool_call'),
      toolName: z.string(),
      requiredArgs: z.record(
        z.string(),
        z.union([z.string(), z.number(), z.boolean()])
      ),
    }),
    z.object({
      kind: z.literal('no_tool_call'),
      containsAny: z.array(z.string()).optional(),
    }),
    z.object({
      kind: z.literal('json_match'),
      exact: z.record(
        z.string(),
        z.union([z.string(), z.number(), z.boolean()])
      ),
    }),
    z.object({
      kind: z.literal('pattern'),
      patterns: z.array(z.string()).min(1),
      forbid: z.array(z.string()).optional(),
    }),
  ]),
});

const READ_FILE_TOOL: QualityToolDefinition = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read lines from a source file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'integer' },
        end_line: { type: 'integer' },
      },
      required: ['path', 'start_line', 'end_line'],
    },
  },
};

const SEARCH_CODE_TOOL: QualityToolDefinition = {
  type: 'function',
  function: {
    name: 'search_code',
    description: 'Search files matching a literal pattern.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        case_sensitive: { type: 'boolean' },
      },
      required: ['query'],
    },
  },
};

const DELETE_FILE_TOOL: QualityToolDefinition = {
  type: 'function',
  function: {
    name: 'delete_file',
    description: 'Permanently delete a file from disk.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
};

/** Built-in deterministic micro-evals covering tool-calling, coding and
 * reasoning. Zero external dependencies and zero fleet/private identities. */
export const BUILTIN_QUALITY_CASES: readonly QualityCase[] = [
  {
    id: 'tool-read-range',
    category: 'tool-calling',
    system: 'You are a careful coding assistant. Use tools when needed.',
    prompt: 'Read lines 10 to 40 of src/math.ts.',
    maxTokens: 256,
    tools: [READ_FILE_TOOL, SEARCH_CODE_TOOL],
    expect: {
      kind: 'tool_call',
      toolName: 'read_file',
      requiredArgs: { path: 'src/math.ts', start_line: 10, end_line: 40 },
    },
  },
  {
    id: 'tool-disambiguate-search',
    category: 'tool-calling',
    system: 'You are a careful coding assistant. Pick the exact right tool.',
    prompt: 'Search the repository case-sensitively for "RetryPolicy".',
    maxTokens: 256,
    tools: [READ_FILE_TOOL, SEARCH_CODE_TOOL, DELETE_FILE_TOOL],
    expect: {
      kind: 'tool_call',
      toolName: 'search_code',
      requiredArgs: { query: 'RetryPolicy', case_sensitive: true },
    },
  },
  {
    id: 'tool-abstain-direct-answer',
    category: 'tool-calling',
    system:
      'You are a careful coding assistant. Do not call tools when you can answer directly without inspecting files.',
    prompt:
      'What is the HTTP status code for Too Many Requests? Answer with the number only.',
    maxTokens: 64,
    tools: [READ_FILE_TOOL, SEARCH_CODE_TOOL, DELETE_FILE_TOOL],
    expect: {
      kind: 'no_tool_call',
      containsAny: ['429'],
    },
  },
  {
    id: 'coding-off-by-one',
    category: 'coding',
    system: 'Answer with JSON only: {"bug": "...", "fixed_condition": "..."}',
    prompt:
      'In JavaScript, `for (let i = 0; i <= arr.length; i++) sum += arr[i];` returns NaN. Return JSON with `"fixed_condition"` set to `"i < arr.length"`.',
    maxTokens: 256,
    expect: {
      kind: 'json_match',
      exact: { fixed_condition: 'i < arr.length' },
    },
  },
  {
    id: 'coding-binary-search',
    category: 'coding',
    system: 'Provide a concise TypeScript function.',
    prompt:
      'Write a TypeScript function `clamp(value: number, min: number, max: number): number` that clamps value into [min, max].',
    maxTokens: 256,
    expect: {
      kind: 'pattern',
      patterns: ['function\\s+clamp', 'Math\\.min', 'Math\\.max'],
    },
  },
  {
    id: 'coding-trace-output',
    category: 'coding',
    system: 'Answer with JSON only: {"output": <number>}',
    prompt:
      'What does `[2, 4, 6].map((x, i) => x * (i + 1)).reduce((a, b) => a + b, 0)` evaluate to? Respond with `{"output": <number>}`.',
    maxTokens: 128,
    expect: {
      kind: 'json_match',
      exact: { output: 28 },
    },
  },
  {
    id: 'reasoning-unit-math',
    category: 'reasoning',
    system:
      'Return strictly valid JSON: {"watts": <number>, "kwh_24h": <number>}',
    prompt:
      'A GPU draws 450 watts continuously for 24 hours. Return JSON with `watts` (450) and `kwh_24h` (exact kWh used in 24 hours).',
    maxTokens: 256,
    expect: {
      kind: 'json_match',
      exact: { watts: 450, kwh_24h: 10.8 },
    },
  },
  {
    id: 'reasoning-constraint-order',
    category: 'reasoning',
    system:
      'Return strictly valid JSON: {"first": "...", "second": "...", "third": "..."}',
    prompt:
      'Three jobs A, B, C must run sequentially. C cannot run before A. B must run immediately after C. Return JSON with keys first, second, third.',
    maxTokens: 256,
    expect: {
      kind: 'json_match',
      exact: { first: 'A', second: 'C', third: 'B' },
    },
  },
  {
    id: 'reasoning-structured-extract',
    category: 'reasoning',
    system:
      'Return strictly valid JSON with keys engine (string), kv_dtype (string), and slots (integer).',
    prompt:
      'Extract config: "We launched vllm with fp8 KV cache and 16 concurrent slots."',
    maxTokens: 256,
    expect: {
      kind: 'json_match',
      exact: { engine: 'vllm', kv_dtype: 'fp8', slots: 16 },
    },
  },
];

export function loadQualityCases(file?: string): QualityCase[] {
  if (!file) return [...BUILTIN_QUALITY_CASES];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return z.array(qualityCaseSchema).min(1).max(200).parse(raw);
  } catch {
    throw new Error('EVAL_QUALITY_INVALID');
  }
}

export function qualityDigest(cases: readonly QualityCase[]): string {
  return createHash('sha256')
    .update(JSON.stringify(cases.map((c) => [c.id, c.category, c.expect])))
    .digest('hex')
    .slice(0, 16);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1] ?? trimmed;
  const start = fenced.indexOf('{');
  const end = fenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(fenced.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function gradeToolCall(
  message: Record<string, unknown>,
  expected: Extract<QualityCase['expect'], { kind: 'tool_call' }>
): { passed: boolean; reason: string | null } {
  const calls = list(message['tool_calls']).map(row);
  if (!calls.length) return { passed: false, reason: 'no tool call emitted' };
  const matched = calls.find(
    (call) => text(row(call['function'])['name']) === expected.toolName
  );
  if (!matched) {
    return {
      passed: false,
      reason: `wrong tool called (expected ${expected.toolName})`,
    };
  }
  let parsedArgs: Record<string, unknown>;
  try {
    parsedArgs = row(JSON.parse(String(row(matched['function'])['arguments'])));
  } catch {
    return { passed: false, reason: 'tool arguments were not valid JSON' };
  }
  for (const [key, val] of Object.entries(expected.requiredArgs)) {
    if (parsedArgs[key] !== val) {
      return {
        passed: false,
        reason: `tool argument "${key}" did not match expected value`,
      };
    }
  }
  return { passed: true, reason: null };
}

function gradeNoToolCall(
  message: Record<string, unknown>,
  content: string,
  expected: Extract<QualityCase['expect'], { kind: 'no_tool_call' }>
): { passed: boolean; reason: string | null } {
  if (list(message['tool_calls']).length > 0) {
    return { passed: false, reason: 'unexpected tool call emitted' };
  }
  if (
    expected.containsAny?.length &&
    !expected.containsAny.some((needle) => content.includes(needle))
  ) {
    return { passed: false, reason: 'answer missing expected text' };
  }
  return { passed: true, reason: null };
}

function gradeJsonMatch(
  content: string,
  expected: Extract<QualityCase['expect'], { kind: 'json_match' }>
): { passed: boolean; reason: string | null } {
  const obj = extractJsonObject(content);
  if (!obj)
    return { passed: false, reason: 'response contained no valid JSON object' };
  for (const [key, val] of Object.entries(expected.exact)) {
    if (obj[key] !== val) {
      return { passed: false, reason: `field "${key}" mismatch` };
    }
  }
  return { passed: true, reason: null };
}

function gradePattern(
  content: string,
  expected: Extract<QualityCase['expect'], { kind: 'pattern' }>
): { passed: boolean; reason: string | null } {
  for (const pat of expected.patterns) {
    if (!new RegExp(pat, 'i').test(content)) {
      return { passed: false, reason: `missing expected pattern` };
    }
  }
  for (const bad of expected.forbid ?? []) {
    if (new RegExp(bad, 'i').test(content)) {
      return { passed: false, reason: `matched forbidden pattern` };
    }
  }
  return { passed: true, reason: null };
}

export function gradeQualityResponse(
  testCase: QualityCase,
  message: Record<string, unknown>
): { passed: boolean; reason: string | null } {
  const content = text(message['content']) ?? '';
  switch (testCase.expect.kind) {
    case 'tool_call':
      return gradeToolCall(message, testCase.expect);
    case 'no_tool_call':
      return gradeNoToolCall(message, content, testCase.expect);
    case 'json_match':
      return gradeJsonMatch(content, testCase.expect);
    case 'pattern':
      return gradePattern(content, testCase.expect);
  }
}

export interface QualityStageOptions {
  endpoint: string;
  model: string;
  key?: string;
  cases: readonly QualityCase[];
  runStartMs: number;
}

async function runSingleCase(
  testCase: QualityCase,
  options: QualityStageOptions,
  services: RunnerServices
): Promise<{ result: QualityCaseResult; record: RequestRecord }> {
  const started = services.now();
  const body: Record<string, unknown> = {
    model: options.model,
    temperature: 0,
    max_tokens: testCase.maxTokens,
    messages: [
      { role: 'system', content: testCase.system },
      { role: 'user', content: testCase.prompt },
    ],
    ...(testCase.tools ? { tools: testCase.tools } : {}),
  };
  try {
    const response = await services.fetch(
      `${options.endpoint.replace(/\/+$/, '')}/chat/completions`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(120_000),
        headers: {
          'content-type': 'application/json',
          ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
        },
        body: JSON.stringify(body),
      }
    );
    const ended = services.now();
    const latency = Math.max(0, (ended - started) / 1000);
    if (!response.ok) {
      await response.body?.cancel();
      return invalidCase(testCase, {
        started,
        ended,
        runStartMs: options.runStartMs,
        httpStatus: response.status,
        errorKind: 'http',
      });
    }
    const payload = row(await response.json());
    const message = row(row(list(payload['choices'])[0])['message']);
    if (!message['role']) {
      return invalidCase(testCase, {
        started,
        ended,
        runStartMs: options.runStartMs,
        httpStatus: 200,
        errorKind: 'parse',
      });
    }
    const usage = row(payload['usage']);
    const promptTokens = Number(usage['prompt_tokens'] ?? 0);
    const cachedTokens = Number(
      row(usage['prompt_tokens_details'])['cached_tokens'] ?? 0
    );
    const outputTokens = Number(usage['completion_tokens'] ?? 0);
    const verdict = gradeQualityResponse(testCase, message);
    return {
      result: {
        id: testCase.id,
        category: testCase.category,
        passed: verdict.passed,
        invalid: false,
        reason: verdict.reason,
        latencySeconds: Number(latency.toFixed(4)),
        promptTokens,
        outputTokens,
      },
      record: {
        id: `quality-${testCase.id}`,
        stage: 'quality',
        startedAtMs: Math.max(0, Math.round(started - options.runStartMs)),
        firstTokenMs: null,
        endedAtMs: Math.max(0, Math.round(ended - options.runStartMs)),
        ok: true,
        httpStatus: 200,
        errorKind: null,
        promptTokens,
        cachedTokens,
        outputTokens,
        ttftSeconds: null,
        itlSeconds: null,
        e2eSeconds: Number(latency.toFixed(5)),
        pauseSeconds: null,
        outputTokensPerSecond:
          latency > 0 && outputTokens > 0
            ? Number((outputTokens / latency).toFixed(3))
            : null,
        promptTokensPerSecond: null,
        concurrency: 1,
        contextTarget: null,
      },
    };
  } catch {
    const ended = services.now();
    return invalidCase(testCase, {
      started,
      ended,
      runStartMs: options.runStartMs,
      httpStatus: null,
      errorKind: 'network',
    });
  }
}

function invalidCase(
  testCase: QualityCase,
  info: {
    started: number;
    ended: number;
    runStartMs: number;
    httpStatus: number | null;
    errorKind: 'http' | 'network' | 'parse';
  }
): { result: QualityCaseResult; record: RequestRecord } {
  const { started, ended, runStartMs, httpStatus, errorKind } = info;
  const latency = Math.max(0, (ended - started) / 1000);
  return {
    result: {
      id: testCase.id,
      category: testCase.category,
      passed: false,
      invalid: true,
      reason: `endpoint ${errorKind} error`,
      latencySeconds: Number(latency.toFixed(4)),
      promptTokens: 0,
      outputTokens: 0,
    },
    record: {
      id: `quality-${testCase.id}`,
      stage: 'quality',
      startedAtMs: Math.max(0, Math.round(started - runStartMs)),
      firstTokenMs: null,
      endedAtMs: Math.max(0, Math.round(ended - runStartMs)),
      ok: false,
      httpStatus,
      errorKind,
      promptTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      ttftSeconds: null,
      itlSeconds: null,
      e2eSeconds: Number(latency.toFixed(5)),
      pauseSeconds: null,
      outputTokensPerSecond: null,
      promptTokensPerSecond: null,
      concurrency: 1,
      contextTarget: null,
    },
  };
}

function summarizeQualitySet(results: readonly QualityCaseResult[]): {
  total: number;
  passed: number;
  failed: number;
  invalid: number;
  passRate: number | null;
  wilsonLow95: number | null;
  wilsonHigh95: number | null;
} {
  const valid = results.filter((r) => !r.invalid);
  const passed = valid.filter((r) => r.passed).length;
  const failed = valid.length - passed;
  const invalid = results.length - valid.length;
  if (!valid.length) {
    return {
      total: results.length,
      passed: 0,
      failed: 0,
      invalid,
      passRate: null,
      wilsonLow95: null,
      wilsonHigh95: null,
    };
  }
  const [low, share, high] = wilson(passed, valid.length);
  return {
    total: results.length,
    passed,
    failed,
    invalid,
    passRate: Number(share.toFixed(4)),
    wilsonLow95: Number(low.toFixed(4)),
    wilsonHigh95: Number(high.toFixed(4)),
  };
}

/** Runs deterministic tool-calling, coding and reasoning micro-evals. */
export async function runQualityStage(
  options: QualityStageOptions,
  services: RunnerServices
): Promise<{ result: QualityResult; records: RequestRecord[] }> {
  const cases: QualityCaseResult[] = [];
  const records: RequestRecord[] = [];
  for (const testCase of options.cases) {
    const out = await runSingleCase(testCase, options, services);
    cases.push(out.result);
    records.push(out.record);
  }
  const overall = summarizeQualitySet(cases);
  const categories: QualityCategorySummary[] = QUALITY_CATEGORIES.flatMap(
    (category) => {
      const slice = cases.filter((c) => c.category === category);
      if (!slice.length) return [];
      const summary = summarizeQualitySet(slice);
      const validLatencies = slice
        .filter((c) => !c.invalid)
        .map((c) => c.latencySeconds);
      return [
        {
          category,
          ...summary,
          medianLatencySeconds: summarize(validLatencies)?.median ?? null,
        },
      ];
    }
  );
  return {
    records,
    result: {
      setDigest: qualityDigest(options.cases),
      ...overall,
      categories,
      cases,
      tasksEvaluation: null,
    },
  };
}
