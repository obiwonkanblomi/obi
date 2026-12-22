'use strict';
// Adam's personal finance module — helps the creator track money, stay on
// budget, and work toward savings goals. All data stays in local Postgres.
// Nothing financial ever leaves: no external APIs, no search, no cloud.
//
// Three layers of data:
//   income      — recurring income sources (paycheck, freelance, etc.)
//   expenses    — recurring monthly costs (rent, subscriptions, etc.)
//   transactions — one-time logged spends/incomes
//   goals       — savings targets with progress tracking
//
// "Available this month" = monthly_income - monthly_expenses - outgoing_transactions + incoming_transactions

const { query } = require('../src/db');

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_budget_income (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label      TEXT NOT NULL,
    amount     NUMERIC(10,2) NOT NULL,
    frequency  TEXT DEFAULT 'monthly',
    active     BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE TABLE IF NOT EXISTS adam_budget_expenses (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label      TEXT NOT NULL,
    amount     NUMERIC(10,2) NOT NULL,
    category   TEXT DEFAULT 'general',
    due_day    INT,
    active     BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE TABLE IF NOT EXISTS adam_budget_transactions (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label      TEXT NOT NULL,
    amount     NUMERIC(10,2) NOT NULL,
    direction  TEXT DEFAULT 'out',
    category   TEXT DEFAULT 'general',
    noted_at   DATE DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE TABLE IF NOT EXISTS adam_budget_goals (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label        TEXT NOT NULL,
    target_amount NUMERIC(10,2) NOT NULL,
    saved_amount  NUMERIC(10,2) DEFAULT 0,
    target_date   DATE,
    active        BOOLEAN DEFAULT TRUE,
    created_at    TIMESTAMPTZ DEFAULT NOW()
  )`);
}

// ── Income ───────────────────────────────────────────────────────────────────

// Convert any frequency to a monthly equivalent amount.
function toMonthly(amount, frequency) {
  switch ((frequency || 'monthly').toLowerCase()) {
    case 'weekly':    return amount * 52 / 12;
    case 'biweekly':  return amount * 26 / 12;
    case 'daily':     return amount * 30;
    default:          return amount;  // monthly
  }
}

async function getIncome() {
  await ensureSchema();
  const r = await query("SELECT * FROM adam_budget_income WHERE active = TRUE ORDER BY created_at");
  return r.rows;
}

async function addIncome(label, amount, frequency = 'monthly') {
  await ensureSchema();
  const r = await query(
    "INSERT INTO adam_budget_income (label, amount, frequency) VALUES ($1,$2,$3) RETURNING *",
    [label, amount, frequency]
  );
  return r.rows[0];
}

async function monthlyIncome() {
  const rows = await getIncome();
  return rows.reduce((sum, r) => sum + toMonthly(parseFloat(r.amount), r.frequency), 0);
}

// ── Expenses ─────────────────────────────────────────────────────────────────

async function getExpenses() {
  await ensureSchema();
  const r = await query("SELECT * FROM adam_budget_expenses WHERE active = TRUE ORDER BY due_day NULLS LAST, created_at");
  return r.rows;
}

async function addExpense(label, amount, category = 'general', dueDay = null) {
  await ensureSchema();
  const r = await query(
    "INSERT INTO adam_budget_expenses (label, amount, category, due_day) VALUES ($1,$2,$3,$4) RETURNING *",
    [label, amount, category, dueDay]
  );
  return r.rows[0];
}

async function monthlyExpenses() {
  const rows = await getExpenses();
  return rows.reduce((sum, r) => sum + parseFloat(r.amount), 0);
}

// ── Transactions ─────────────────────────────────────────────────────────────

async function getTransactionsThisMonth() {
  await ensureSchema();
  const r = await query(
    "SELECT * FROM adam_budget_transactions WHERE date_trunc('month', noted_at) = date_trunc('month', CURRENT_DATE) ORDER BY noted_at DESC"
  );
  return r.rows;
}

async function logTransaction(label, amount, direction = 'out', category = 'general') {
  await ensureSchema();
  const r = await query(
    "INSERT INTO adam_budget_transactions (label, amount, direction, category) VALUES ($1,$2,$3,$4) RETURNING *",
    [label, Math.abs(amount), direction, category]
  );
  return r.rows[0];
}

// ── Goals ────────────────────────────────────────────────────────────────────

async function getGoals() {
  await ensureSchema();
  const r = await query("SELECT * FROM adam_budget_goals WHERE active = TRUE ORDER BY target_date NULLS LAST, created_at");
  return r.rows;
}

async function addGoal(label, targetAmount, targetDate = null) {
  await ensureSchema();
  const r = await query(
    "INSERT INTO adam_budget_goals (label, target_amount, target_date) VALUES ($1,$2,$3) RETURNING *",
    [label, targetAmount, targetDate]
  );
  return r.rows[0];
}

async function addToGoal(goalId, amount) {
  await ensureSchema();
  const r = await query(
    "UPDATE adam_budget_goals SET saved_amount = saved_amount + $1 WHERE id = $2 RETURNING *",
    [amount, goalId]
  );
  return r.rows[0] || null;
}

// ── Summary ──────────────────────────────────────────────────────────────────

async function status() {
  await ensureSchema();
  const [income, expenses, transactions, goals] = await Promise.all([
    getIncome(), getExpenses(), getTransactionsThisMonth(), getGoals()
  ]);

  const monthlyIn = income.reduce((s, r) => s + toMonthly(parseFloat(r.amount), r.frequency), 0);
  const monthlyOut = expenses.reduce((s, r) => s + parseFloat(r.amount), 0);
  const spentThisMonth = transactions.filter(t => t.direction === 'out').reduce((s, r) => s + parseFloat(r.amount), 0);
  const receivedThisMonth = transactions.filter(t => t.direction === 'in').reduce((s, r) => s + parseFloat(r.amount), 0);

  const available = monthlyIn - monthlyOut - spentThisMonth + receivedThisMonth;

  return {
    monthly_income: +monthlyIn.toFixed(2),
    monthly_expenses: +monthlyOut.toFixed(2),
    spent_this_month: +spentThisMonth.toFixed(2),
    received_this_month: +receivedThisMonth.toFixed(2),
    available: +available.toFixed(2),
    income_sources: income,
    expenses: expenses,
    recent_transactions: transactions.slice(0, 10),
    goals: goals.map(g => ({
      ...g,
      remaining: +(parseFloat(g.target_amount) - parseFloat(g.saved_amount)).toFixed(2),
      percent: +(parseFloat(g.saved_amount) / parseFloat(g.target_amount) * 100).toFixed(1),
    })),
  };
}

async function canAfford(amount) {
  const s = await status();
  return {
    can_afford: s.available >= amount,
    available: s.available,
    shortfall: s.available < amount ? +(amount - s.available).toFixed(2) : 0,
    amount_asked: +amount.toFixed(2),
  };
}

// Compute how much needs to be saved per month / per week to hit a goal.
async function savingsPath(goalId) {
  await ensureSchema();
  const r = await query("SELECT * FROM adam_budget_goals WHERE id = $1", [goalId]);
  const g = r.rows[0];
  if (!g) return null;
  const remaining = parseFloat(g.target_amount) - parseFloat(g.saved_amount);
  if (remaining <= 0) return { done: true, goal: g };
  let monthsToGoal = null, perMonth = null, perWeek = null;
  if (g.target_date) {
    const now = new Date();
    const end = new Date(g.target_date);
    const ms = end - now;
    if (ms > 0) {
      monthsToGoal = +(ms / (1000 * 60 * 60 * 24 * 30.4)).toFixed(1);
      perMonth = +(remaining / monthsToGoal).toFixed(2);
      perWeek = +(perMonth / 4.33).toFixed(2);
    }
  }
  return { goal: g, remaining: +remaining.toFixed(2), months_to_goal: monthsToGoal, per_month: perMonth, per_week: perWeek };
}

module.exports = { ensureSchema, status, canAfford, savingsPath, addIncome, addExpense, logTransaction, addGoal, addToGoal, getGoals, getIncome, getExpenses, monthlyIncome, monthlyExpenses };
