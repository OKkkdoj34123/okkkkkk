const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isPlainObject = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const asString =
  (maxLength = 500) =>
  (value) => {
    if (typeof value !== "string") return { error: "必须是文本" };
    if (value.length > maxLength)
      return { error: `不能超过 ${maxLength} 个字符` };
    return { value };
  };

const asTextOrNumber =
  (maxLength = 200) =>
  (value) => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return { value };
    }
    return asString(maxLength)(value);
  };

const asBoolean = (value) => {
  if (typeof value === "boolean") return { value };
  if (value === 0 || value === 1) return { value: Boolean(value) };
  if (value === "true" || value === "false") return { value: value === "true" };
  return { error: "必须是 true 或 false" };
};

const parseArrayInput = (value) => {
  if (Array.isArray(value)) return { value };
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return { value: parsed };
    } catch {
      // fall through to error
    }
  }
  return { error: "必须是数组或数组形式的文本" };
};

const asIdList = (value) => {
  const parsed = parseArrayInput(value);
  if (parsed.error) return parsed;
  const items = parsed.value;
  if (
    items.some((item) => typeof item !== "string" && typeof item !== "number")
  ) {
    return { error: "数组元素必须是文本或数字" };
  }
  if (items.length > 1000) return { error: "数量不能超过 1000" };
  return { value: items };
};

const asTaskKeys = (value) => {
  const parsed = parseArrayInput(value);
  if (parsed.error) return parsed;
  const items = parsed.value;
  if (items.some((item) => typeof item !== "string" || !item.trim())) {
    return { error: "数组元素必须是非空文本" };
  }
  if (items.length > 200) return { error: "数量不能超过 200" };
  return { value: items };
};

const pickFields = (body, schema, { partial = false } = {}) => {
  if (!isPlainObject(body)) {
    return { error: "请求体必须是对象" };
  }
  if (Object.keys(body).some((key) => FORBIDDEN_KEYS.has(key))) {
    return { error: "请求包含非法字段" };
  }

  const result = {};
  for (const [key, spec] of Object.entries(schema)) {
    if (!Object.hasOwn(body, key)) continue;
    const parsed = spec.parse ? spec.parse(body[key]) : { value: body[key] };
    if (parsed.error) return { error: `字段 ${key} ${parsed.error}` };
    result[key] = parsed.value;
  }

  if (!partial && Object.keys(result).length === 0) {
    return { error: "请求体不能为空" };
  }
  return { value: result };
};

const TOKEN_SCHEMA = {
  id: { parse: asString(200) },
  name: { parse: asString(200) },
  token: { parse: asString(20000) },
  ws_url: { parse: asString(500) },
  roleId: { parse: asTextOrNumber(200) },
  sessId: { parse: asTextOrNumber(200) },
  connId: { parse: asTextOrNumber(200) },
  isRestore: { parse: asBoolean },
  enabled: { parse: asBoolean },
};

const TASK_SCHEMA = {
  id: { parse: asString(200) },
  name: { parse: asString(200) },
  enabled: { parse: asBoolean },
  cron_expr: { parse: asString(200) },
  cron_expression: { parse: asString(200) },
  selected_tokens: { parse: asIdList },
  token_ids: { parse: asIdList },
  selected_tasks: { parse: asTaskKeys },
  task_type: { parse: asString(200) },
};

export const validateTokenPayload = (body, options) =>
  pickFields(body, TOKEN_SCHEMA, options);

export const validateTaskPayload = (body, options) =>
  pickFields(body, TASK_SCHEMA, options);

export const validateIdParam = (id) => {
  if (typeof id !== "string" || !id.trim() || id.length > 200) {
    return { error: "id 格式不正确" };
  }
  return { value: id };
};

export const normalizeLimit = (value, max = 100, fallback = 100) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
};

const CRON_RANGES = [
  [0, 59],
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const validateCronPart = (part, min, max) => {
  const segments = part.split("/");
  if (segments.length > 2) return false;
  if (segments.length === 2 && !/^\d+$/.test(segments[1])) return false;
  if (segments.length === 2 && Number(segments[1]) < 1) return false;

  const main = segments[0];
  if (main === "*") return true;
  if (/^\d+$/.test(main)) {
    const value = Number(main);
    return value >= min && value <= max;
  }
  const range = main.match(/^(\d+)-(\d+)$/);
  if (!range) return false;
  const start = Number(range[1]);
  const end = Number(range[2]);
  return start >= min && end <= max && start <= end;
};

/** Validate standard 5-field or 6-field cron expressions used by node-cron. */
export const validateCronExpression = (expression) => {
  if (typeof expression !== "string") return false;
  const fields = expression.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5 && fields.length !== 6) return false;
  const ranges = fields.length === 6 ? CRON_RANGES : CRON_RANGES.slice(1);
  return fields.every((field, index) =>
    field
      .split(",")
      .every((part) =>
        validateCronPart(part, ranges[index][0], ranges[index][1]),
      ),
  );
};
