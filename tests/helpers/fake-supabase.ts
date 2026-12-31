/**
 * An in-memory stand-in for the slice of supabase-js the billing code uses.
 *
 * It exists so the REAL webhook and the REAL server functions can run in a
 * test, with only the network edge replaced. Like supabase-js, it never throws
 * on a database error: it resolves `{ data, error }`. That is the behaviour
 * that let failed writes go unnoticed, so the fake has to reproduce it.
 */
type Row = Record<string, any>;
type Failure = { table: string; op: string; message: string };

export class FakeSupabase {
  tables: Record<string, Row[]> = {};
  failures: Failure[] = [];
  rpcs: Record<string, (args: any) => any> = {};
  private nextId = 1;

  constructor(seed: Record<string, Row[]> = {}) {
    for (const [name, rows] of Object.entries(seed))
      this.tables[name] = rows.map((r) => ({ ...r }));
  }

  /** Make every `op` on `table` return an error, as a real outage would. */
  fail(table: string, op: string, message = `${table} ${op} unavailable`) {
    this.failures.push({ table, op, message });
  }
  heal() {
    this.failures = [];
  }
  rows(table: string): Row[] {
    return (this.tables[table] ??= []);
  }
  newId() {
    return `id-${this.nextId++}`;
  }

  from(table: string) {
    return new Query(this, table);
  }

  async rpc(name: string, args: any) {
    const failure = this.failures.find((f) => f.table === name && f.op === "rpc");
    if (failure) return { data: null, error: { message: failure.message } };
    const fn = this.rpcs[name];
    if (!fn) return { data: null, error: { message: `rpc ${name} is not stubbed` } };
    return { data: fn(args), error: null };
  }
}

class Query implements PromiseLike<any> {
  private op = "select";
  private payload: any = null;
  private opts: any = {};
  private filters: Array<(r: Row) => boolean> = [];
  private max = Infinity;
  private sort: { col: string; asc: boolean } | null = null;
  private one: "maybe" | "exactly" | null = null;

  constructor(
    private db: FakeSupabase,
    private table: string,
  ) {}

  select(_cols?: string, opts?: any) {
    if (this.op === "select") this.opts = opts ?? {};
    return this;
  }
  insert(payload: any) {
    return this.write("insert", payload);
  }
  update(payload: any, opts?: any) {
    return this.write("update", payload, opts);
  }
  upsert(payload: any, opts?: any) {
    return this.write("upsert", payload, opts);
  }
  private write(op: string, payload: any, opts: any = {}) {
    this.op = op;
    this.payload = payload;
    this.opts = opts ?? {};
    return this;
  }
  eq(col: string, v: any) {
    return this.where((r) => r[col] === v);
  }
  neq(col: string, v: any) {
    return this.where((r) => r[col] !== v);
  }
  in(col: string, vs: any[]) {
    return this.where((r) => vs.includes(r[col]));
  }
  is(col: string, v: any) {
    return this.where((r) => (r[col] ?? null) === v);
  }
  private where(f: (r: Row) => boolean) {
    this.filters.push(f);
    return this;
  }
  order(col: string, o?: { ascending?: boolean }) {
    this.sort = { col, asc: o?.ascending !== false };
    return this;
  }
  limit(n: number) {
    this.max = n;
    return this;
  }
  maybeSingle() {
    this.one = "maybe";
    return this;
  }
  single() {
    this.one = "exactly";
    return this;
  }

  then<A, B>(ok?: ((v: any) => A) | null, bad?: ((e: any) => B) | null): Promise<A | B> {
    return Promise.resolve()
      .then(() => this.run())
      .then(ok as any, bad as any);
  }

  private run() {
    const failure = this.db.failures.find((f) => f.table === this.table && f.op === this.op);
    if (failure) return { data: null, count: null, error: { message: failure.message } };

    const rows = this.db.rows(this.table);
    let hit = rows.filter((r) => this.filters.every((f) => f(r)));

    if (this.op === "insert") {
      if (
        this.table === "stripe_webhook_events" &&
        rows.some((r) => r.stripe_event_id === this.payload.stripe_event_id)
      ) {
        return { data: null, error: { code: "23505", message: "duplicate key" } };
      }
      hit = [{ id: this.db.newId(), ...this.payload }];
      rows.push(...hit);
    } else if (this.op === "upsert") {
      const key = this.opts.onConflict;
      const found = rows.find((r) => r[key] === this.payload[key]);
      if (found) Object.assign(found, this.payload);
      else rows.push({ id: this.db.newId(), ...this.payload });
      hit = rows.filter((r) => r[key] === this.payload[key]);
    } else if (this.op === "update") {
      for (const r of hit) Object.assign(r, this.payload);
    }

    const count = hit.length;
    if (this.sort) {
      const { col, asc } = this.sort;
      hit = [...hit].sort(
        (a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1),
      );
    }
    hit = hit.slice(0, this.max).map((r) => ({ ...r }));
    if (this.one) {
      if (this.one === "exactly" && hit.length !== 1) {
        return { data: null, error: { message: `expected one row, got ${hit.length}` } };
      }
      return { data: hit[0] ?? null, error: null, count };
    }
    return { data: this.opts.head ? null : hit, error: null, count };
  }
}

/**
 * publish_tenant_pages() as the database defines it: oldest first, never past
 * the limit, and `billing_suspended` rows count as publishable.
 */
export function publishGate(db: FakeSupabase, limitFor: (workspaceId: string) => number) {
  return ({ _workspace_id, _page_ids }: { _workspace_id: string; _page_ids: string[] }) => {
    const mine = db.rows("tenant_pages").filter((p) => p.workspace_id === _workspace_id);
    const limit = limitFor(_workspace_id);
    const live = mine.filter((p) => p.status === "published").length;
    const wanted = mine.filter((p) => _page_ids.includes(p.id) && p.status !== "published");
    const flip = wanted.slice(0, Math.max(limit - live, 0));
    for (const p of flip) p.status = "published";
    return {
      published: flip.length,
      denied: wanted.length - flip.length,
      limit,
      published_total: live + flip.length,
      remaining: Math.max(limit - live - flip.length, 0),
    };
  };
}
