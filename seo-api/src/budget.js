const DAILY_ADMISSIONS = 8_000;
const BUSY_WINDOW = 60_000;
const GLOBAL_PER_MINUTE = 100;

export class AuditBudget {
  constructor(state) {
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY, day INTEGER NOT NULL,
      minute INTEGER NOT NULL, daily INTEGER NOT NULL, recent INTEGER NOT NULL)`);
  }

  fetch(request) {
    if (request.method !== "POST") return new Response(null, {status: 405});
    const now = Date.now();
    const day = Math.floor(now / 86_400_000);
    const minute = Math.floor(now / BUSY_WINDOW);
    const written = this.sql.exec(`INSERT INTO budget VALUES (1, ?, ?, 1, 1)
      ON CONFLICT(id) DO UPDATE SET
        daily = CASE WHEN budget.day = excluded.day THEN budget.daily + 1 ELSE 1 END,
        recent = CASE WHEN budget.minute = excluded.minute THEN budget.recent + 1 ELSE 1 END,
        day = excluded.day, minute = excluded.minute
      WHERE (budget.day != excluded.day OR budget.daily < ?)
        AND (budget.minute != excluded.minute OR budget.recent < ?)
      RETURNING id`, day, minute, DAILY_ADMISSIONS, GLOBAL_PER_MINUTE).toArray();
    return new Response(null, {status: written.length ? 204 : 429});
  }
}

export async function enforceBudget(binding) {
  if (!binding) return false;
  const response = await binding.getByName("audit-traffic-v1").fetch("https://audit-budget.internal/admit", {method: "POST"});
  if (response.status !== 204 && response.status !== 429) throw new Error("audit_budget_unavailable");
  return response.status === 204;
}

export const GLOBAL_LIMITS = {dailyAudits: DAILY_ADMISSIONS, admissionsPerMinute: GLOBAL_PER_MINUTE};
