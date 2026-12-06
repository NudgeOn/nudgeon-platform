/**
 * 세그먼트 DSL — 타입 + 컴파일러(TS). Go 컴파일러(apps/worker/internal/segment)와
 * golden/cases.json으로 동작 정합을 검증한다. 컴파일러의 버그 = 잘못된 대상 발송이므로
 * 화이트리스트를 절대 우회하지 않는다.
 */

export type LogicalOp = "AND" | "OR";
export type Category = "marketing" | "transactional";

export interface SegmentDSL {
  version: 1;
  operator: LogicalOp;
  groups: SegmentGroup[];
}
export interface SegmentGroup {
  operator: LogicalOp;
  conditions: Condition[];
}
export type Condition =
  | AttributeCondition
  | EventCondition
  | ChannelCondition
  | DeviceCondition;

export interface AttributeCondition {
  type: "attribute";
  key: string;
  op:
    | "eq"
    | "neq"
    | "gt"
    | "gte"
    | "lt"
    | "lte"
    | "in"
    | "exists"
    | "not_exists"
    | "contains"
    | "before"
    | "after"
    | "in_last_days"
    | "not_in_last_days";
  value?: unknown;
}
export interface EventCondition {
  type: "event";
  event: string;
  op:
    | "count_gte"
    | "count_lte"
    | "performed"
    | "not_performed"
    | "first_performed"
    | "last_performed";
  value?: unknown;
  window_days?: number;
}
export interface ChannelCondition {
  type: "channel";
  op: "push_reachable" | "token_platform_in";
  value?: unknown;
}
export interface DeviceCondition {
  type: "device";
  key: "app_version" | "os_version";
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte";
  value?: unknown;
}

export interface Compiled {
  sql: string;
  args: unknown[];
}

export interface ClickHouseQuery {
  query: string;
  query_params: Record<string, unknown>;
}

/**
 * `?` 위치 인자 SQL → ClickHouse named-param SQL(`{pN:Type}`).
 * clickhouse-js는 named param만 지원하므로 실행 직전 변환한다. 값은 여전히
 * 파라미터로만 전달되어 인젝션 안전. 타입은 JS 값에서 추론(String/Int64/Float64).
 */
export function toClickHouse(compiled: Compiled): ClickHouseQuery {
  const query_params: Record<string, unknown> = {};
  let i = 0;
  const query = compiled.sql.replace(/\?/g, () => {
    const value = compiled.args[i];
    const type =
      typeof value === "number"
        ? Number.isInteger(value)
          ? "Int64"
          : "Float64"
        : "String";
    const name = `p${i}`;
    query_params[name] = value;
    i += 1;
    return `{${name}:${type}}`;
  });
  if (i !== compiled.args.length) {
    throw new CompileError(`플레이스홀더 수(${i})와 인자 수(${compiled.args.length}) 불일치`);
  }
  return { query, query_params };
}

export class CompileError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "CompileError";
  }
}

const STD_ATTR_KEYS = new Set([
  "external_id",
  "first_name",
  "last_name",
  "email",
  "phone",
  "language",
  "country",
  "timezone",
  "created_at",
  "last_seen_at",
  "dob", "gender", "home_city",
]);
const CMP_OPS: Record<string, string> = {
  eq: "=",
  neq: "!=",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};
const DEVICE_COLS = new Set(["app_version", "os_version"]);
const PLATFORM_VALUES = new Set(["ios", "android"]);

class Params {
  readonly args: unknown[] = [];
  add(v: unknown): string {
    this.args.push(v);
    return "?";
  }
}

/**
 * DSL → CH SELECT(user_id 집합). tenant/app/status는 루트 강제 주입(우회 불가).
 * 값은 절대 SQL 문자열에 삽입하지 않고 ? 위치 인자로만 바인딩한다.
 */
export function compile(
  dsl: SegmentDSL,
  tenantId: string,
  appId: string,
  category: Category,
): Compiled {
  if (dsl.version !== 1) throw new CompileError(`지원하지 않는 DSL 버전: ${dsl.version}`);
  if (dsl.operator !== "AND" && dsl.operator !== "OR")
    throw new CompileError(`최상위 operator는 AND|OR: ${dsl.operator}`);

  const p = new Params();
  // UUID 컬럼은 toUUID(?)로 감싸 String 인자를 안전 캐스팅
  const where = [
    `tenant_id = toUUID(${p.add(tenantId)})`,
    `app_id = toUUID(${p.add(appId)})`,
    `status = 'active'`,
  ];

  if (dsl.groups.length > 0) {
    const groups = dsl.groups.map((g) => compileGroup(g, tenantId, appId, category, p));
    where.push(`(${groups.join(` ${dsl.operator} `)})`);
  }
  return {
    sql: `SELECT user_id FROM profiles_mirror FINAL WHERE ${where.join(" AND ")}`,
    args: p.args,
  };
}

function compileGroup(
  g: SegmentGroup,
  tenantId: string,
  appId: string,
  category: Category,
  p: Params,
): string {
  if (g.operator !== "AND" && g.operator !== "OR")
    throw new CompileError(`group operator는 AND|OR: ${g.operator}`);
  if (!g.conditions || g.conditions.length === 0) throw new CompileError("빈 group");
  const parts = g.conditions.filter(c => c.type !== "device").map(c => compileCondition(c, tenantId, appId, category, p));
  const devices = g.conditions.filter((c): c is DeviceCondition => c.type === "device").map(c => compileDevice(c, p));
  if (devices.length) parts.push(`arrayExists(device -> (${devices.join(` ${g.operator} `)}), device_versions)`);
  return `(${parts.join(` ${g.operator} `)})`;
}

function compileCondition(
  c: Condition,
  tenantId: string,
  appId: string,
  category: Category,
  p: Params,
): string {
  switch (c.type) {
    case "attribute":
      return compileAttribute(c, p);
    case "channel":
      return compileChannel(c, category, p);
    case "event":
      return compileEvent(c, tenantId, appId, p);
    default:
      throw new CompileError(`알 수 없는 condition type`);
  }
}

function compileAttribute(c: AttributeCondition, p: Params): string {
  if (!c.key) throw new CompileError("attribute 조건에 key 없음");
  const col = STD_ATTR_KEYS.has(c.key) ? "std_attrs" : "custom_attrs";
  const promoted = ["dob", "gender", "home_city"].includes(c.key);
  const jsonExtract = (fn: string) => promoted
    ? `if(JSONHas(std_attrs, ${p.add(c.key)}), ${fn}(std_attrs, ${p.add(c.key)}), ${fn}(custom_attrs, ${p.add(c.key)}))`
    : `${fn}(${col}, ${p.add(c.key)})`;
  const extract = () => jsonExtract("JSONExtractString");
  const extractRaw = () => jsonExtract("JSONExtractRaw");

  switch (c.op) {
    case "exists":
      return `${extractRaw()} != ''`;
    case "not_exists":
      return `${extractRaw()} = ''`;
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const [v, isNum] = scalar(c.value);
      const op = CMP_OPS[c.op];
      return isNum
        ? `toFloat64OrNull(${extract()}) ${op} ${p.add(v)}`
        : `${extract()} ${op} ${p.add(v)}`;
    }
    case "in": {
      const vals = arrayValues(c.value);
      if (vals.length === 0) return "0";
      return `${extract()} IN (${vals.map((v) => p.add(v)).join(", ")})`;
    }
    case "contains": {
      const [v] = scalar(c.value);
      return `has(JSONExtract(${extractRaw()}, 'Array(String)'), ${p.add(v)})`;
    }
    case "in_last_days":
    case "not_in_last_days": {
      const days = intValue(c.value);
      const cmp = c.op === "not_in_last_days" ? "<" : ">=";
      return `parseDateTimeBestEffortOrNull(${extract()}) ${cmp} now() - INTERVAL ${p.add(days)} DAY`;
    }
    case "before":
    case "after": {
      const [v] = scalar(c.value);
      const cmp = c.op === "after" ? ">" : "<";
      return `parseDateTimeBestEffortOrNull(${extract()}) ${cmp} parseDateTimeBestEffortOrNull(${p.add(v)})`;
    }
    default:
      throw new CompileError(`attribute 연산자 화이트리스트 위반`);
  }
}

function compileChannel(c: ChannelCondition, category: Category, p: Params): string {
  if (c.op === "push_reachable") {
    return category === "transactional"
      ? "(os_permission_granted = 1 AND token_active = 1)"
      : "(push_opt_in = 1 AND os_permission_granted = 1 AND token_active = 1)";
  }
  if (c.op === "token_platform_in") {
    // profiles_mirror.platforms(Array(String))에 지정 플랫폼 중 하나라도 있으면 매치.
    // 값은 화이트리스트(ios/android)로 제한하고 위치 인자로 바인딩.
    const vals = arrayValues(c.value);
    if (vals.length === 0) return "0"; // 빈 목록 → 항상 거짓
    const placeholders = vals.map((v) => {
      if (typeof v !== "string" || !PLATFORM_VALUES.has(v)) {
        throw new CompileError(`token_platform_in 값 화이트리스트 위반(ios|android): ${String(v)}`);
      }
      return p.add(v);
    });
    return `arrayExists(x -> x IN (${placeholders.join(", ")}), platforms)`;
  }
  throw new CompileError(`channel 연산자 화이트리스트 위반: ${c.op}`);
}

function compileDevice(c: DeviceCondition, p: Params): string {
  if (!DEVICE_COLS.has(c.key) || !Object.hasOwn(CMP_OPS, c.op)) throw new CompileError("Invalid device condition");
  if (typeof c.value !== "string" || !/^[0-9]{1,9}([.][0-9]{1,9}){0,3}$/.test(c.value)) throw new CompileError("Expected a dotted numeric version");
  const tuple = (v: string) => `arrayResize(arrayMap(x -> toUInt32OrZero(x), splitByChar('.', ${v})), 4, toUInt32(0))`;
  const version = `JSONExtractString(device, '${c.key}')`;
  return `(match(${version}, '^[0-9]{1,9}([.][0-9]{1,9}){0,3}$') AND ${tuple(version)} ${CMP_OPS[c.op]} ${tuple(p.add(c.value))})`;
}

function compileEvent(c: EventCondition, tenantId: string, appId: string, p: Params): string {
  if (!c.event) throw new CompileError("event 조건에 event 없음");
  // applyWindow=true면 events 행을 window로 사전 필터. first/last_performed는 전 기간에서
  // 최초/최근 시점을 구해 HAVING으로 비교해야 하므로 사전 필터를 끄고 window를 임계로만 쓴다.
  const base = (applyWindow: boolean) => {
    // 병합 매핑(user_merges) 반영 (R-10): 병합 이전 user_id로 적재된 과거 이벤트를
    // canonical 사용자에 귀속. events.user_id를 최신 간선(from→to)과 LEFT JOIN 후 coalesce.
    // Bind in SQL order: join tenant/app, then events tenant/app/event, then optional window.
    const mergeMap = `(SELECT from_user_id, argMax(to_user_id, merged_at) AS to_user_id FROM user_merges WHERE tenant_id = toUUID(${p.add(tenantId)}) AND app_id = toUUID(${p.add(appId)}) GROUP BY from_user_id)`;
    // CH LEFT JOIN은 미매칭 시 to_user_id를 NULL이 아니라 zero-UUID로 채운다(join_use_nulls=0).
    // zero-UUID를 "병합 없음"으로 판정해 병합 이력 없는 사용자의 이벤트 오귀속을 막는다(R-10 회귀 수정).
    const query = `SELECT if(m.to_user_id = toUUID('00000000-0000-0000-0000-000000000000'), e.user_id, m.to_user_id) AS user_id FROM events e LEFT JOIN ${mergeMap} m ON e.user_id = m.from_user_id WHERE e.tenant_id = toUUID(${p.add(tenantId)}) AND e.app_id = toUUID(${p.add(appId)}) AND e.event_name = ${p.add(c.event)}`;
    return applyWindow && c.window_days != null
      ? `${query} AND e.server_ts >= now() - INTERVAL ${p.add(c.window_days)} DAY`
      : query;
  };

  switch (c.op) {
    case "performed":
      return `user_id IN (${base(true)} GROUP BY user_id)`;
    case "not_performed":
      return `user_id NOT IN (${base(true)} GROUP BY user_id)`;
    case "count_gte":
    case "count_lte": {
      const n = intValue(c.value);
      const cmp = c.op === "count_lte" ? "<=" : ">=";
      // insert_id 유일 집계 — ReplacingMergeTree 병합 전 중복 행이 카운트를 부풀리지 않게 (R-05).
      return `user_id IN (${base(true)} GROUP BY user_id HAVING uniqExact(insert_id) ${cmp} ${p.add(n)})`;
    }
    case "first_performed":
    case "last_performed": {
      // 시점 비교 (PRD-02): 최초(min)/최근(max) 발생 server_ts가 최근 window_days 이내인지.
      if (c.window_days == null) {
        throw new CompileError(`${c.op}는 window_days가 필요합니다`);
      }
      const agg = c.op === "last_performed" ? "max" : "min";
      return `user_id IN (${base(false)} GROUP BY user_id HAVING ${agg}(e.server_ts) >= now() - INTERVAL ${p.add(c.window_days)} DAY)`;
    }
    default:
      throw new CompileError(`event 연산자 화이트리스트 위반`);
  }
}

function scalar(value: unknown): [unknown, boolean] {
  if (typeof value === "string") return [value, false];
  if (typeof value === "number") return [value, true];
  if (typeof value === "boolean") return [value ? "true" : "false", false];
  throw new CompileError(`지원하지 않는 value 형태: ${JSON.stringify(value)}`);
}

function arrayValues(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new CompileError(`value가 배열이 아님`);
  return value.map((v) => {
    if (typeof v === "string") return v;
    if (typeof v === "number") return String(v);
    if (typeof v === "boolean") return String(v);
    throw new CompileError(`배열 원소 타입 미지원`);
  });
}

function intValue(value: unknown): number {
  if (typeof value !== "number") throw new CompileError(`정수 value 아님`);
  return Math.trunc(value);
}
