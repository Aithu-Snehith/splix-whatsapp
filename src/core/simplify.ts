/**
 * Debt simplification: given net balances (positive = is owed money,
 * negative = owes money), produce a minimal-ish set of transfers that
 * settles everyone. Greedy min-cash-flow: repeatedly match the largest
 * debtor with the largest creditor.
 */
export interface Transfer {
  from: string;
  to: string;
  amountCents: number;
}

export function simplifyDebts(balances: Map<string, number>): Transfer[] {
  const creditors: { jid: string; amt: number }[] = [];
  const debtors: { jid: string; amt: number }[] = [];
  for (const [jid, amt] of balances) {
    if (amt > 0) creditors.push({ jid, amt });
    else if (amt < 0) debtors.push({ jid, amt: -amt });
  }
  creditors.sort((a, b) => b.amt - a.amt);
  debtors.sort((a, b) => b.amt - a.amt);

  const transfers: Transfer[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].amt, creditors[j].amt);
    if (pay > 0) {
      transfers.push({ from: debtors[i].jid, to: creditors[j].jid, amountCents: pay });
    }
    debtors[i].amt -= pay;
    creditors[j].amt -= pay;
    if (debtors[i].amt === 0) i++;
    if (creditors[j].amt === 0) j++;
  }
  return transfers;
}

/** Split an amount into n integer shares that sum exactly to the total. */
export function equalShares(totalCents: number, n: number): number[] {
  const base = Math.floor(totalCents / n);
  const remainder = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < remainder ? 1 : 0));
}

/** Split by weights (shares or percentages), summing exactly to total. */
export function weightedShares(totalCents: number, weights: number[]): number[] {
  const totalW = weights.reduce((a, b) => a + b, 0);
  if (totalW <= 0) throw new Error("weights must be positive");
  const raw = weights.map((w) => (totalCents * w) / totalW);
  const floored = raw.map(Math.floor);
  let remainder = totalCents - floored.reduce((a, b) => a + b, 0);
  // hand out leftover cents to the largest fractional parts
  const order = raw
    .map((r, idx) => ({ idx, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac);
  for (const { idx } of order) {
    if (remainder <= 0) break;
    floored[idx] += 1;
    remainder -= 1;
  }
  return floored;
}
