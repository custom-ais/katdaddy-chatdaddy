import { phoenixDate, TIME_ZONE } from '../shared/domain.mjs';

const monthOf = at => phoenixDate(new Date(at)).slice(0, 7);
const prefix = month => `api-costs:${month}:`;
const hasAmount = value => Number.isFinite(value) && value >= 0;

// One durable aggregate per Arizona month, provider, operation and model. The existing
// private KV table is available on both Postgres and the Supabase REST adapter.
export function apiCostLedger(db, clock) {
  async function recordApiUsage({ provider, operation, model = '', units = {}, estimatedUsd, actualUsd }) {
    const month = monthOf(clock());
    const key = prefix(month) + JSON.stringify([provider, operation, model || '']);
    const counts = { calls: 1 };
    if (hasAmount(actualUsd)) counts.actualUsd = actualUsd;
    else if (hasAmount(estimatedUsd)) counts.estimatedUsd = estimatedUsd;
    else counts.unpricedCalls = 1;
    for (const [unit, value] of Object.entries(units)) {
      if (Number.isSafeInteger(value) && value >= 0) counts['unit:' + unit] = value;
    }
    // Add the incoming counters under Postgres' row lock so concurrent functions do not
    // overwrite each other. Absent amounts stay absent, even when another counter is zero.
    await db.query(`insert into bob.kv as ledger (key, value) values ($1, $2::jsonb)
      on conflict (key) do update set value = ledger.value || (
        select jsonb_object_agg(metric, coalesce((ledger.value ->> metric)::numeric, 0) + delta::numeric)
        from jsonb_each_text(excluded.value) as increments(metric, delta)
      )`, [key, JSON.stringify(counts)]);
  }

  async function apiCostsForMonth(month = monthOf(clock())) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      throw Object.assign(new Error('Choose a month in YYYY-MM format.'), { status: 400 });
    }
    const start = prefix(month);
    const values = await db.query('select key, value from bob.kv where key like $1 order by key', [start + '%']);
    const totals = { calls: 0, actualUsd: null, estimatedUsd: null, unpricedCalls: 0 };
    const rows = values.map(({ key, value }) => {
      const [provider, operation, model] = JSON.parse(key.slice(start.length));
      const units = {};
      for (const [metric, amount] of Object.entries(value)) {
        if (metric.startsWith('unit:')) units[metric.slice(5)] = amount;
      }
      totals.calls += value.calls;
      totals.unpricedCalls += value.unpricedCalls ?? 0;
      for (const metric of ['actualUsd', 'estimatedUsd']) {
        if (value[metric] != null) totals[metric] = (totals[metric] ?? 0) + value[metric];
      }
      return { provider, operation, model, units, calls: value.calls,
        estimatedUsd: value.estimatedUsd ?? null, actualUsd: value.actualUsd ?? null, unpricedCalls: value.unpricedCalls ?? 0 };
    });
    return { month, timezone: TIME_ZONE, rows, totals };
  }

  return { recordApiUsage, apiCostsForMonth };
}
