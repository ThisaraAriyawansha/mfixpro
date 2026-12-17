"use client";
import { useEffect, useMemo, useState } from "react";
import { useAuth } from "@/hooks/useAuth";
import {
  getShifts, getSalesByShift, reviewShift, adminCloseShift,
  getSales, getSaleItemsForSales, getSuppliers, getExpenses, addExpense, deleteExpense,
  getExpenseCategories, addExpenseCategory, deleteExpenseCategory, getCreditSales, getJobs,
  addStockExpense, getProducts, getAvailableUnits, getBatches, updateExpense,
} from "@/lib/firestore";
import { ExpenseCategory, Product, SALE_PAYMENT_METHOD_LABEL, salePaymentSplits, creditBalance } from "@/types";
import { Search, Download, Wallet, X, TrendingUp, Receipt, Plus, Trash2, AlertTriangle, Settings2, Package, Pencil } from "lucide-react";
import SearchableSelect from "@/components/ui/SearchableSelect";
import Pagination from "@/components/ui/Pagination";
import { rowsToCSV, downloadCSV } from "@/lib/csv";
import ConfirmDialog from "@/components/ui/ConfirmDialog";

const PAGE_SIZE = 20;

const REVIEW_BADGE: Record<string, string> = {
  pending: "badge-warning",
  approved: "badge-success",
  flagged: "badge-danger",
};

const REVIEW_LABEL: Record<string, string> = {
  pending: "Pending",
  approved: "Approved",
  flagged: "Flagged",
};

const EXPENSE_CATEGORIES: { value: ExpenseCategory; label: string }[] = [
  { value: "rent", label: "Rent" },
  { value: "utilities", label: "Utilities" },
  { value: "salaries", label: "Salaries" },
  { value: "maintenance", label: "Maintenance" },
  { value: "marketing", label: "Marketing" },
  { value: "other", label: "Other" },
];

const EXPENSE_CATEGORY_LABEL: Record<string, string> = Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c.value, c.label]));

// Note: "Salaries" is excluded from the Add Expense picker (see
// addableCategories) — those expenses are only ever auto-created by
// issueSalaryPayment() on the Salary page. It still appears in the filter
// dropdown and for labeling existing records.

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function monthStartStr() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().slice(0, 10);
}

const formatDate = (ts: any) => {
  if (!ts) return "—";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
};

// How long a shift has been sitting open — used to flag abandoned shifts
// (opened days ago, never closed) so a stale one isn't mistaken for live.
const daysOpen = (openedAt: any) => {
  if (!openedAt) return 0;
  const opened = openedAt.toDate ? openedAt.toDate() : new Date(openedAt);
  return Math.floor((Date.now() - opened.getTime()) / (24 * 60 * 60 * 1000));
};

// ─── Money helpers ───────────────────────────────────────────────────────
const toJsDate = (ts: any): Date | null => (!ts ? null : ts.toDate ? ts.toDate() : new Date(ts));

const rangeBounds = (fromStr: string, toStr: string) => ({
  from: fromStr ? new Date(`${fromStr}T00:00:00`) : undefined,
  to: toStr ? new Date(`${toStr}T23:59:59.999`) : undefined,
});

const inRange = (d: Date | null, from?: Date, to?: Date) =>
  !!d && (!from || d >= from) && (!to || d <= to);

// The "Less: advance paid" line jobBillableServices() adds to a job's bill.
// That advance was taken at intake, so it is income the bill total leaves out.
const isJobAdvanceLine = (sv: any) =>
  (Number(sv?.price) || 0) < 0 && (String(sv?.id || "").endsWith("-advance") || /^less: advance/i.test(sv?.name || ""));

const COLLECTED_LABEL: Record<string, string> = { ...SALE_PAYMENT_METHOD_LABEL, jobAdvance: "Job advance (intake)" };

type MoneyIn = { when: Date; method: string; amount: number };

// Money actually received, dated by when it came in:
//  • a normal bill — its payment split, on the sale date
//  • a credit / advance bill — each payment against it, on its paidAt date
//    (counted even when the bill itself is older than the range)
//  • a repair job's intake advance — on the job's received date
function collectedMoney(sales: any[], creditSales: any[], jobs: any[], from?: Date, to?: Date): MoneyIn[] {
  const out: MoneyIn[] = [];
  for (const s of sales) {
    if (s.status === "cancelled" || s.isCredit) continue;
    const when = toJsDate(s.createdAt);
    if (!when) continue;
    for (const sp of salePaymentSplits(s)) out.push({ when, method: sp.method || "other", amount: Number(sp.amount) || 0 });
  }
  for (const s of creditSales) {
    if (s.status === "cancelled") continue;
    for (const p of s.creditPayments || []) {
      const when = toJsDate(p.paidAt);
      if (inRange(when, from, to)) out.push({ when: when!, method: p.method || "other", amount: Number(p.amount) || 0 });
    }
  }
  for (const j of jobs) {
    const amount = Number(j.advancePaid) || 0;
    const when = toJsDate(j.createdAt);
    if (amount > 0 && inRange(when, from, to)) out.push({ when: when!, method: "jobAdvance", amount });
  }
  return out;
}

export default function FinancePage() {
  const { user, userDisplayName, userRole, can } = useAuth();
  const canView = can("finance.view");
  const canReview = can("finance.reviewShift");
  const canAddExpense = can("finance.addExpense");
  const canDeleteExpense = can("finance.deleteExpense");
  const canEditExpense = can("finance.editExpense");
  // Role check, not the granular permission system — matches firestore.rules'
  // shifts force-close path, which trusts Admin/Super Admin outright (same
  // tier as shift deletion) rather than gating on a configurable permission.
  const canForceClose = userRole === "Admin" || userRole === "Super Admin";

  const [tab, setTab] = useState<"overview" | "daily" | "shifts" | "expenses">("overview");

  // ─── Overview ───────────────────────────────────────────────────────────
  const [ovFromDate, setOvFromDate] = useState(monthStartStr());
  const [ovToDate, setOvToDate] = useState(todayStr());
  const [ovLoading, setOvLoading] = useState(true);
  const [ovSales, setOvSales] = useState<any[]>([]);
  const [ovSaleItems, setOvSaleItems] = useState<any[]>([]);
  const [ovExpenses, setOvExpenses] = useState<any[]>([]);
  const [ovSuppliers, setOvSuppliers] = useState<any[]>([]);
  const [ovCreditSales, setOvCreditSales] = useState<any[]>([]);
  const [ovJobs, setOvJobs] = useState<any[]>([]);

  useEffect(() => {
    if (!canView) { setOvLoading(false); return; }
    setOvLoading(true);
    const { from, to } = rangeBounds(ovFromDate, ovToDate);
    Promise.all([
      getSales({ fromDate: from, toDate: to }),
      getExpenses({ fromDate: from, toDate: to }),
      getSuppliers(),
      getCreditSales(),
      getJobs({ fromDate: from, toDate: to }).catch(() => []),
    ]).then(async ([sales, exp, suppliers, creditSales, jobs]) => {
      const activeSales = (sales as any[]).filter((s) => s.status !== "cancelled");
      const items = await getSaleItemsForSales(activeSales.map((s) => s.id));
      setOvSales(activeSales);
      setOvSaleItems(items);
      setOvExpenses(exp as any[]);
      setOvSuppliers(suppliers as any[]);
      setOvCreditSales(creditSales as any[]);
      setOvJobs(jobs as any[]);
      setOvLoading(false);
    });
  }, [canView, ovFromDate, ovToDate]);

  // Revenue split into Products / Quick services / Repair jobs, each with its
  // cost. A job bill's total has the intake advance deducted, so that advance
  // is added back — revenue is the job's full value, not just the balance.
  const ov = (() => {
    let products = 0, productsCost = 0;
    for (const it of ovSaleItems) {
      products += Number(it.lineTotal) || 0;
      productsCost += (Number(it.costPrice) || 0) * (Number(it.qty) || 0);
    }
    let services = 0, servicesCost = 0, jobs = 0, jobsCost = 0, jobAdvancesBilled = 0, billed = 0;
    for (const s of ovSales) {
      billed += Number(s.totalAmount) || 0;
      for (const sv of s.services || []) {
        if (sv.chargeType !== "paid") continue;
        const price = Number(sv.price) || 0;
        const cost = Number(sv.costPrice) || 0;
        if (isJobAdvanceLine(sv)) jobAdvancesBilled += -price;
        else if (sv.serviceId) { services += price; servicesCost += cost; }
        else { jobs += price; jobsCost += cost; }
      }
    }
    const revenue = billed + jobAdvancesBilled;
    // Bill-level discounts, redeemed points and tax — whatever the line
    // totals don't explain — so the breakdown always adds up to revenue.
    const adjustments = revenue - (products + services + jobs);
    const cogs = productsCost + servicesCost + jobsCost;
    return { products, productsCost, services, servicesCost, jobs, jobsCost, jobAdvancesBilled, billed, revenue, adjustments, cogs };
  })();

  const revenue = ov.revenue;
  const cogs = ov.cogs;
  const grossProfit = revenue - cogs;
  const totalExpenses = ovExpenses.reduce((s, e) => s + (e.amount || 0), 0);
  const netProfit = grossProfit - totalExpenses;
  const margin = revenue > 0 ? (grossProfit / revenue) * 100 : 0;

  const ovCollected = (() => {
    const { from, to } = rangeBounds(ovFromDate, ovToDate);
    return collectedMoney(ovSales, ovCreditSales, ovJobs, from, to);
  })();
  const totalCollected = ovCollected.reduce((s, m) => s + m.amount, 0);
  // Still owed on the credit / advance bills raised in this range.
  const creditOutstanding = ovSales.reduce((s, x) => s + creditBalance(x), 0);

  const paymentBreakdown = (() => {
    const byMethod = new Map<string, number>();
    for (const m of ovCollected) byMethod.set(m.method, (byMethod.get(m.method) || 0) + m.amount);
    return Array.from(byMethod.entries())
      .map(([method, amount]) => ({ method, amount, pct: totalCollected > 0 ? (amount / totalCollected) * 100 : 0 }))
      .sort((a, b) => b.amount - a.amount);
  })();

  const revenueRows = [
    { label: "Products", revenue: ov.products, cost: ov.productsCost },
    { label: "Services", revenue: ov.services, cost: ov.servicesCost },
    { label: "Repair jobs", revenue: ov.jobs, cost: ov.jobsCost },
  ];

  const cashierBreakdown = (() => {
    const byCashier = new Map<string, { name: string; revenue: number; count: number }>();
    for (const s of ovSales) {
      const name = s.cashierName || "Unknown";
      const entry = byCashier.get(name) || { name, revenue: 0, count: 0 };
      entry.revenue += s.totalAmount || 0;
      entry.count += 1;
      byCashier.set(name, entry);
    }
    return Array.from(byCashier.values()).sort((a, b) => b.revenue - a.revenue);
  })();

  const outstandingSuppliers = ovSuppliers
    .filter((s) => (s.balance ?? 0) > 0)
    .sort((a, b) => (b.balance ?? 0) - (a.balance ?? 0));
  const totalPayables = outstandingSuppliers.reduce((s, x) => s + (x.balance || 0), 0);

  const kpiCards = [
    { label: "Revenue", value: `Rs. ${revenue.toLocaleString()}`, icon: TrendingUp },
    { label: "COGS", value: `Rs. ${cogs.toLocaleString()}`, icon: Receipt },
    { label: "Gross Profit", value: `Rs. ${grossProfit.toLocaleString()}`, icon: Wallet },
    { label: "Expenses", value: `Rs. ${totalExpenses.toLocaleString()}`, icon: Receipt },
    { label: "Net Profit", value: `Rs. ${netProfit.toLocaleString()}`, icon: Wallet },
    { label: "Margin", value: `${margin.toFixed(1)}%`, icon: TrendingUp },
    { label: "Collected", value: `Rs. ${totalCollected.toLocaleString()}`, icon: Wallet },
    { label: "Credit Owed", value: `Rs. ${creditOutstanding.toLocaleString()}`, icon: Receipt },
  ];

  const handleExportOverview = () => {
    const rows = [{
      "Date Range": `${ovFromDate} to ${ovToDate}`,
      "Products Revenue": ov.products,
      "Products Cost": ov.productsCost,
      "Services Revenue": ov.services,
      "Services Cost": ov.servicesCost,
      "Repair Jobs Revenue": ov.jobs,
      "Repair Jobs Cost": ov.jobsCost,
      "Discounts & Adjustments": ov.adjustments,
      Revenue: revenue,
      COGS: cogs,
      "Gross Profit": grossProfit,
      Expenses: totalExpenses,
      "Net Profit": netProfit,
      "Margin %": margin.toFixed(1),
      Collected: totalCollected,
      "Credit Owed": creditOutstanding,
    }];
    downloadCSV(`finance-overview-${ovFromDate}_to_${ovToDate}.csv`, rowsToCSV(rows));
  };

  // ─── Daily Balance ──────────────────────────────────────────────────────
  // There's no persistent cash-ledger field anywhere in the system to seed
  // this from, so the starting balance is an admin-entered number kept in
  // localStorage (per-browser) rather than a new Firestore field.
  const OPENING_BALANCE_KEY = "nexora-daily-balance-opening";
  const [dbFromDate, setDbFromDate] = useState(monthStartStr());
  const [dbToDate, setDbToDate] = useState(todayStr());
  const [dbLoading, setDbLoading] = useState(true);
  const [dbSales, setDbSales] = useState<any[]>([]);
  const [dbExpenses, setDbExpenses] = useState<any[]>([]);
  const [dbCreditSales, setDbCreditSales] = useState<any[]>([]);
  const [dbJobs, setDbJobs] = useState<any[]>([]);
  const [openingBalance, setOpeningBalance] = useState(0);

  useEffect(() => {
    const stored = typeof window !== "undefined" ? window.localStorage.getItem(OPENING_BALANCE_KEY) : null;
    if (stored) setOpeningBalance(Number(stored) || 0);
  }, []);

  const handleOpeningBalanceChange = (value: string) => {
    const n = Number(value) || 0;
    setOpeningBalance(n);
    if (typeof window !== "undefined") window.localStorage.setItem(OPENING_BALANCE_KEY, String(n));
  };

  useEffect(() => {
    if (!canView || tab !== "daily") return;
    setDbLoading(true);
    const { from, to } = rangeBounds(dbFromDate, dbToDate);
    Promise.all([
      getSales({ fromDate: from, toDate: to }),
      getExpenses({ fromDate: from, toDate: to }),
      getCreditSales(),
      getJobs({ fromDate: from, toDate: to }).catch(() => []),
    ]).then(([sales, exp, creditSales, jobs]) => {
      setDbSales((sales as any[]).filter((s) => s.status !== "cancelled"));
      setDbExpenses(exp as any[]);
      setDbCreditSales(creditSales as any[]);
      setDbJobs(jobs as any[]);
      setDbLoading(false);
    });
  }, [canView, tab, dbFromDate, dbToDate]);

  const dayKey = (ts: any) => {
    const d = ts?.toDate ? ts.toDate() : new Date(ts);
    return d.toLocaleDateString("en-CA");
  };

  // Income = money actually collected that day (see collectedMoney): an
  // unpaid credit bill adds nothing until a payment against it comes in.
  const dailyRows = (() => {
    const byDay = new Map<string, { income: number; expenses: number }>();
    const { from, to } = rangeBounds(dbFromDate, dbToDate);
    for (const m of collectedMoney(dbSales, dbCreditSales, dbJobs, from, to)) {
      const key = dayKey(m.when);
      const entry = byDay.get(key) || { income: 0, expenses: 0 };
      entry.income += m.amount;
      byDay.set(key, entry);
    }
    for (const e of dbExpenses) {
      if (!e.createdAt) continue;
      const key = dayKey(e.createdAt);
      const entry = byDay.get(key) || { income: 0, expenses: 0 };
      entry.expenses += e.amount || 0;
      byDay.set(key, entry);
    }
    let running = openingBalance;
    return Array.from(byDay.keys())
      .sort()
      .map((date) => {
        const { income, expenses } = byDay.get(date)!;
        const net = income - expenses;
        running += net;
        return { date, income, expenses, net, closingBalance: running };
      });
  })();

  const dbTotalIncome = dailyRows.reduce((s, r) => s + r.income, 0);
  const dbTotalExpenses = dailyRows.reduce((s, r) => s + r.expenses, 0);
  const dbNet = dbTotalIncome - dbTotalExpenses;
  const dbFinalBalance = dailyRows.length > 0 ? dailyRows[dailyRows.length - 1].closingBalance : openingBalance;

  const formatDayLabel = (dateStr: string) =>
    new Date(`${dateStr}T00:00:00`).toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

  const handleExportDailyBalance = () => {
    const rows = dailyRows.map((r) => ({
      Date: r.date,
      Collected: r.income,
      Expenses: r.expenses,
      Net: r.net,
      "Closing Balance": r.closingBalance,
    }));
    downloadCSV(`daily-balance-${dbFromDate}_to_${dbToDate}.csv`, rowsToCSV(rows));
  };

  // ─── Cash Shifts ────────────────────────────────────────────────────────
  const [shifts, setShifts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [fromDate, setFromDate] = useState(todayStr());
  const [toDate, setToDate] = useState(todayStr());
  const [statusFilter, setStatusFilter] = useState("");
  const [reviewFilter, setReviewFilter] = useState("");
  const [page, setPage] = useState(1);

  const [viewShift, setViewShift] = useState<any>(null);
  const [shiftSales, setShiftSales] = useState<any[]>([]);
  const [loadingSales, setLoadingSales] = useState(false);
  const [reviewNote, setReviewNote] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [reviewError, setReviewError] = useState("");

  useEffect(() => {
    if (!canView) { setLoading(false); return; }
    setLoading(true);
    const from = fromDate ? new Date(`${fromDate}T00:00:00`) : undefined;
    const to = toDate ? new Date(`${toDate}T23:59:59.999`) : undefined;
    getShifts({ fromDate: from, toDate: to }).then((s) => {
      setShifts(s);
      setLoading(false);
    });
  }, [canView, fromDate, toDate]);

  // Open shifts left sitting for a day or more, fetched independent of the
  // Cash Shifts tab's date filter (which defaults to today) — otherwise an
  // abandoned shift from days ago would silently never show up unless
  // someone thought to widen the date range.
  const [staleOpenShifts, setStaleOpenShifts] = useState<any[]>([]);

  const reloadStaleOpenShifts = async () => {
    const open = await getShifts({ status: "open" });
    setStaleOpenShifts((open as any[]).filter((s) => daysOpen(s.openedAt) >= 1));
  };

  useEffect(() => {
    if (!canView) return;
    reloadStaleOpenShifts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canView]);

  useEffect(() => {
    setPage(1);
  }, [search, fromDate, toDate, statusFilter, reviewFilter]);

  const filteredShifts = shifts.filter((s) => {
    const matchesSearch = !search || s.cashierName?.toLowerCase().includes(search.toLowerCase()) || s.shiftNo?.toLowerCase().includes(search.toLowerCase());
    if (!matchesSearch) return false;
    if (statusFilter && s.status !== statusFilter) return false;
    if (reviewFilter && (s.reviewStatus || (s.status === "open" ? "" : "pending")) !== reviewFilter) return false;
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filteredShifts.length / PAGE_SIZE));
  const paginatedShifts = filteredShifts.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const totalCash = filteredShifts.reduce((sum, s) => sum + (s.cashSalesTotal || 0), 0);
  const totalVariance = filteredShifts.reduce((sum, s) => sum + (s.variance || 0), 0);
  const openCount = filteredShifts.filter((s) => s.status === "open").length;
  const flaggedCount = filteredShifts.filter((s) => s.reviewStatus === "flagged").length;

  // Force-close (Admin override for a shift its cashier abandoned) — kept
  // as its own countedCash/note pair, distinct from the review form's
  // reviewNote, since they're different actions on the same modal.
  const [forceCountedCash, setForceCountedCash] = useState("");
  const [forceCloseNote, setForceCloseNote] = useState("");
  const [forceClosing, setForceClosing] = useState(false);
  const [forceCloseError, setForceCloseError] = useState("");

  const openShiftDetail = async (shift: any) => {
    setViewShift(shift);
    setReviewNote(shift.reviewNote || "");
    setReviewError("");
    setForceCountedCash("");
    setForceCloseNote("");
    setForceCloseError("");
    setLoadingSales(true);
    const sales = await getSalesByShift(shift.id);
    setShiftSales(sales);
    setLoadingSales(false);
  };

  const closeShiftDetail = () => {
    setViewShift(null);
    setShiftSales([]);
    setReviewNote("");
    setReviewError("");
    setForceCountedCash("");
    setForceCloseNote("");
    setForceCloseError("");
  };

  const handleReview = async (status: "approved" | "flagged") => {
    if (!viewShift || !user) return;
    setReviewing(true);
    setReviewError("");
    try {
      await reviewShift(viewShift.id, {
        reviewStatus: status,
        reviewNote: reviewNote || undefined,
        performedBy: { uid: user.uid, name: userDisplayName || "Manager" },
      });
      setShifts((prev) => prev.map((s) => (s.id === viewShift.id ? { ...s, reviewStatus: status, reviewNote } : s)));
      setViewShift((prev: any) => (prev ? { ...prev, reviewStatus: status, reviewNote } : prev));
    } catch (err: any) {
      setReviewError(err?.message || "Failed to update review status");
    }
    setReviewing(false);
  };

  const handleForceClose = async () => {
    if (!viewShift || !user) return;
    const countedCash = Number(forceCountedCash);
    if (!forceCountedCash || countedCash < 0) {
      setForceCloseError("Enter a valid counted cash amount");
      return;
    }
    setForceClosing(true);
    setForceCloseError("");
    try {
      const result = await adminCloseShift(viewShift.id, {
        countedCash,
        closeNote: forceCloseNote || undefined,
        performedBy: { uid: user.uid, name: userDisplayName || "Admin" },
      });
      const patch = {
        status: "closed",
        expectedCash: result.expectedCash,
        countedCash: result.countedCash,
        variance: result.variance,
        closeNote: forceCloseNote,
        forceClosed: true,
        closedByName: userDisplayName || "Admin",
        reviewStatus: "pending",
      };
      setShifts((prev) => prev.map((s) => (s.id === viewShift.id ? { ...s, ...patch } : s)));
      setViewShift((prev: any) => (prev ? { ...prev, ...patch } : prev));
      setStaleOpenShifts((prev) => prev.filter((s) => s.id !== viewShift.id));
      setForceCountedCash("");
      setForceCloseNote("");
    } catch (err: any) {
      setForceCloseError(err?.message || "Failed to force-close shift");
    }
    setForceClosing(false);
  };

  const handleExport = () => {
    const rows = filteredShifts.map((s) => ({
      "Shift No.": s.shiftNo,
      Cashier: s.cashierName,
      Status: s.status,
      Opened: s.openedAt,
      Closed: s.closedAt,
      "Opening Float": s.openingFloat,
      "Cash Sales": s.cashSalesTotal,
      "Card Sales": s.cardSalesTotal,
      "Transfer Sales": s.transferSalesTotal,
      "KokoPay Sales": s.kokoPaySalesTotal,
      "Cash Expenses": s.cashExpensesTotal,
      "Expected Cash": s.expectedCash,
      "Counted Cash": s.countedCash,
      Variance: s.variance,
      Review: s.reviewStatus,
    }));
    downloadCSV(`cash-shifts-${new Date().toISOString().slice(0, 10)}.csv`, rowsToCSV(rows));
  };

  // ─── Expenses ───────────────────────────────────────────────────────────
  const [expFromDate, setExpFromDate] = useState(monthStartStr());
  const [expToDate, setExpToDate] = useState(todayStr());
  const [expCategoryFilter, setExpCategoryFilter] = useState("");
  const [expenses, setExpenses] = useState<any[]>([]);
  const [expLoading, setExpLoading] = useState(true);
  const [expPage, setExpPage] = useState(1);
  const [showAddExpense, setShowAddExpense] = useState(false);
  const [newExpenseCategory, setNewExpenseCategory] = useState<ExpenseCategory>("other");
  const [newExpenseAmount, setNewExpenseAmount] = useState("");
  const [newExpenseNote, setNewExpenseNote] = useState("");
  const [savingExpense, setSavingExpense] = useState(false);
  const [expenseError, setExpenseError] = useState("");
  const [deleteExpenseId, setDeleteExpenseId] = useState<string | null>(null);
  const [deletingExpense, setDeletingExpense] = useState(false);

  // Custom (user-added) expense categories, merged after the built-ins.
  const [customCategories, setCustomCategories] = useState<{ id: string; name: string }[]>([]);
  const [addingCategory, setAddingCategory] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [savingCategory, setSavingCategory] = useState(false);
  const [managingCategories, setManagingCategories] = useState(false);
  const [deleteCategory, setDeleteCategory] = useState<{ id: string; name: string } | null>(null);
  const [deletingCategory, setDeletingCategory] = useState(false);

  const handleDeleteCategory = async () => {
    if (!deleteCategory) return;
    setDeletingCategory(true);
    try {
      await deleteExpenseCategory(deleteCategory.id);
      const removed = deleteCategory.name;
      setCustomCategories((prev) => {
        const next = prev.filter((c) => c.id !== deleteCategory.id);
        if (next.length === 0) setManagingCategories(false);
        return next;
      });
      if (newExpenseCategory === removed) setNewExpenseCategory("other");
      if (expCategoryFilter === removed) setExpCategoryFilter("");
      setDeleteCategory(null);
    } catch (err: any) {
      alert(err?.message || "Failed to delete category");
    }
    setDeletingCategory(false);
  };

  useEffect(() => {
    if (!canView) return;
    getExpenseCategories().then(setCustomCategories).catch(() => {});
  }, [canView]);

  const allCategories = useMemo(
    () => [...EXPENSE_CATEGORIES, ...customCategories.map((c) => ({ value: c.name, label: c.name }))],
    [customCategories]
  );
  const addableCategories = useMemo(() => allCategories.filter((c) => c.value !== "salaries"), [allCategories]);

  const handleSaveCategory = async () => {
    setSavingCategory(true);
    setExpenseError("");
    try {
      const reserved = EXPENSE_CATEGORIES.flatMap((c) => [c.value, c.label]);
      const created = await addExpenseCategory(newCategoryName, reserved);
      setCustomCategories((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      setNewExpenseCategory(created.name);
      setNewCategoryName("");
      setAddingCategory(false);
    } catch (err: any) {
      setExpenseError(err?.message || "Failed to add category");
    }
    setSavingCategory(false);
  };

  // Paying an expense out of a cashier's till debits that shift's cash
  // drawer (via addExpense's shiftId link) so closeShift() doesn't read the
  // payout as a shortage. Open shifts are fetched fresh each time the modal
  // opens rather than reused from the Cash Shifts tab's date-filtered list,
  // which may not include every currently-open shift.
  const [paidFromDrawer, setPaidFromDrawer] = useState(false);
  const [newExpenseShiftId, setNewExpenseShiftId] = useState("");
  const [openShiftsForExpense, setOpenShiftsForExpense] = useState<any[]>([]);
  const [loadingOpenShifts, setLoadingOpenShifts] = useState(false);

  useEffect(() => {
    if (!showAddExpense) return;
    setLoadingOpenShifts(true);
    getShifts({ status: "open" }).then((s) => {
      setOpenShiftsForExpense(s);
      setLoadingOpenShifts(false);
    });
  }, [showAddExpense]);

  const selectedDrawerShift = useMemo(
    () => openShiftsForExpense.find((s) => s.id === newExpenseShiftId) || null,
    [openShiftsForExpense, newExpenseShiftId]
  );

  // "Shop use" mode: the expense is the shop's own stock used internally
  // (e.g. a keyboard for the counter PC). addStockExpense() takes the items
  // out of inventory and logs their cost price as the expense amount.
  const [expenseMode, setExpenseMode] = useState<"paid" | "stock">("paid");
  const [stockLoc, setStockLoc] = useState<"showroom" | "stores">("showroom");
  const [stockProducts, setStockProducts] = useState<Product[]>([]);
  const [stockProductId, setStockProductId] = useState("");
  const [stockQty, setStockQty] = useState("1");
  const [stockUnits, setStockUnits] = useState<{ id: string; serialNumber: string; costPrice?: number }[]>([]);
  const [stockSerials, setStockSerials] = useState<string[]>([]);
  const [loadingStockUnits, setLoadingStockUnits] = useState(false);
  const [addingStockLine, setAddingStockLine] = useState(false);
  // costTotal is a preview (FIFO from the batches right now); the server
  // re-works the true cost on save. amount is what gets expensed — it starts
  // at the cost and can be edited; only an edited amount is sent.
  const [stockLines, setStockLines] = useState<
    {
      tempId: string; productId: string; productName: string; sku: string; qty: number; serialNumbers?: string[];
      costTotal: number; sellingPrice: number; amount: string; edited: boolean;
    }[]
  >([]);
  const stockCostTotal = stockLines.reduce((s, l) => s + l.costTotal, 0);
  const stockAmountTotal = stockLines.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const fmtRs = (n: number) => `Rs. ${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

  // FIFO cost of `qty` more units, skipping what's already queued in this expense.
  const estimateFifoCost = async (productId: string, qty: number, skip: number) => {
    const batches = (await getBatches(productId)) as any[];
    let toSkip = skip;
    let left = qty;
    let cost = 0;
    for (const b of batches.filter((b) => (b.location ?? "stores") === stockLoc)) {
      let avail = b.remainingQty || 0;
      const s = Math.min(toSkip, avail);
      toSkip -= s;
      avail -= s;
      const take = Math.min(left, avail);
      cost += take * (b.costPrice || 0);
      left -= take;
      if (left <= 0) break;
    }
    return Math.round(cost * 100) / 100;
  };

  useEffect(() => {
    if (!showAddExpense || expenseMode !== "stock") return;
    getProducts({ force: true }).then((p) => setStockProducts(p as Product[])).catch(() => {});
  }, [showAddExpense, expenseMode]);

  const stockField = stockLoc === "showroom" ? "showroomStock" : "storesStock";
  const stockEligible = stockProducts.filter((p) => ((p as any)[stockField] || 0) > 0);
  const stockSelected = stockProducts.find((p) => p.id === stockProductId);
  // Qty already queued in this expense, so the "available" figure stays honest.
  const queuedQty = (productId: string) => stockLines.filter((l) => l.productId === productId).reduce((s, l) => s + l.qty, 0);

  useEffect(() => {
    setStockProductId("");
    setStockQty("1");
    setStockSerials([]);
    setStockLines([]);
  }, [stockLoc]);

  useEffect(() => {
    setStockSerials([]);
    if (!stockSelected?.trackSerial) { setStockUnits([]); return; }
    setLoadingStockUnits(true);
    getAvailableUnits(stockSelected.id, stockLoc).then((units) => {
      setStockUnits(units as { id: string; serialNumber: string }[]);
      setLoadingStockUnits(false);
    });
  }, [stockProductId, stockLoc]);

  const handleAddStockLine = async () => {
    setExpenseError("");
    if (!stockSelected) { setExpenseError("Choose a product"); return; }
    const base = {
      tempId: Date.now().toString(),
      productId: stockSelected.id, productName: stockSelected.name, sku: stockSelected.sku,
      sellingPrice: stockSelected.sellingPrice || 0, edited: false,
    };
    if (stockSelected.trackSerial) {
      const taken = stockLines.flatMap((l) => l.serialNumbers || []);
      const picked = stockSerials.filter((s) => !taken.includes(s));
      if (picked.length === 0) { setExpenseError("Select at least one serial number"); return; }
      const costTotal = Math.round(
        stockUnits.filter((u) => picked.includes(u.serialNumber)).reduce((s, u) => s + (u.costPrice || 0), 0) * 100
      ) / 100;
      setStockLines([...stockLines, { ...base, qty: picked.length, serialNumbers: picked, costTotal, amount: String(costTotal) }]);
    } else {
      const n = Number(stockQty);
      const available = ((stockSelected as any)[stockField] || 0) - queuedQty(stockSelected.id);
      if (!n || n <= 0 || !Number.isInteger(n)) { setExpenseError("Enter a whole-number quantity"); return; }
      if (n > available) { setExpenseError(`Only ${available} available in ${stockLoc === "showroom" ? "Showroom" : "Stores"}`); return; }
      setAddingStockLine(true);
      try {
        const costTotal = await estimateFifoCost(stockSelected.id, n, queuedQty(stockSelected.id));
        setStockLines((prev) => [...prev, { ...base, qty: n, costTotal, amount: String(costTotal) }]);
      } catch (err: any) {
        setExpenseError(err?.message || "Couldn't load the cost price");
        setAddingStockLine(false);
        return;
      }
      setAddingStockLine(false);
    }
    setStockProductId("");
    setStockQty("1");
    setStockSerials([]);
  };

  const setStockLineAmount = (tempId: string, value: string) =>
    setStockLines((prev) => prev.map((l) => (l.tempId === tempId ? { ...l, amount: value, edited: true } : l)));

  const resetAddExpense = () => {
    setShowAddExpense(false);
    setNewExpenseAmount("");
    setNewExpenseNote("");
    setNewExpenseCategory("other");
    setPaidFromDrawer(false);
    setNewExpenseShiftId("");
    setManagingCategories(false);
    setAddingCategory(false);
    setNewCategoryName("");
    setExpenseMode("paid");
    setStockLines([]);
    setStockProductId("");
    setStockQty("1");
    setStockSerials([]);
    setExpenseError("");
  };

  const handleAddStockExpense = async () => {
    if (!user) return;
    if (stockLines.length === 0) { setExpenseError("Add at least one item"); return; }
    const bad = stockLines.find((l) => l.amount.trim() === "" || !(Number(l.amount) >= 0));
    if (bad) { setExpenseError(`Enter a valid amount for "${bad.productName}"`); return; }
    if (stockAmountTotal <= 0) { setExpenseError("Expense amount must be greater than zero"); return; }
    setSavingExpense(true);
    setExpenseError("");
    try {
      await addStockExpense({
        category: newExpenseCategory,
        note: newExpenseNote || undefined,
        paidById: user.uid,
        paidByName: userDisplayName || "Manager",
        location: stockLoc,
        items: stockLines.map((l) => ({
          productId: l.productId, productName: l.productName, sku: l.sku, qty: l.qty, serialNumbers: l.serialNumbers,
          ...(l.edited ? { amount: Number(l.amount) } : {}),
        })),
      });
      resetAddExpense();
      await reloadExpenses();
    } catch (err: any) {
      setExpenseError(err?.message || "Failed to add expense");
    }
    setSavingExpense(false);
  };

  const reloadExpenses = async () => {
    const from = expFromDate ? new Date(`${expFromDate}T00:00:00`) : undefined;
    const to = expToDate ? new Date(`${expToDate}T23:59:59.999`) : undefined;
    const e = await getExpenses({ fromDate: from, toDate: to, category: (expCategoryFilter || undefined) as ExpenseCategory | undefined });
    setExpenses(e);
  };

  useEffect(() => {
    if (!canView) { setExpLoading(false); return; }
    setExpLoading(true);
    reloadExpenses().then(() => setExpLoading(false));
  }, [canView, expFromDate, expToDate, expCategoryFilter]);

  useEffect(() => {
    setExpPage(1);
  }, [expFromDate, expToDate, expCategoryFilter]);

  const totalExpensesTab = expenses.reduce((s, e) => s + (e.amount || 0), 0);
  const expTotalPages = Math.max(1, Math.ceil(expenses.length / PAGE_SIZE));
  const paginatedExpenses = expenses.slice((expPage - 1) * PAGE_SIZE, expPage * PAGE_SIZE);

  const handleAddExpense = async () => {
    if (!user) return;
    const amount = Number(newExpenseAmount);
    if (!newExpenseAmount || amount <= 0) {
      setExpenseError("Enter a valid amount");
      return;
    }
    if (paidFromDrawer && !newExpenseShiftId) {
      setExpenseError("Pick which cashier's till this was paid from");
      return;
    }
    setSavingExpense(true);
    setExpenseError("");
    try {
      await addExpense({
        category: newExpenseCategory,
        amount,
        note: newExpenseNote || undefined,
        paidById: user.uid,
        paidByName: userDisplayName || "Manager",
        ...(paidFromDrawer && selectedDrawerShift
          ? { shiftId: selectedDrawerShift.id, shiftNo: selectedDrawerShift.shiftNo }
          : {}),
      });
      resetAddExpense();
      await reloadExpenses();
    } catch (err: any) {
      setExpenseError(err?.message || "Failed to add expense");
    }
    setSavingExpense(false);
  };

  // ─── Edit a saved expense ───
  const [editingExpense, setEditingExpense] = useState<any | null>(null);
  const [editCategory, setEditCategory] = useState<ExpenseCategory>("other");
  const [editNote, setEditNote] = useState("");
  const [editAmount, setEditAmount] = useState("");
  const [editLineAmounts, setEditLineAmounts] = useState<string[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState("");

  const openEditExpense = (e: any) => {
    setEditingExpense(e);
    setEditCategory(e.category || "other");
    setEditNote(e.note || "");
    setEditAmount(String(e.amount ?? ""));
    // Older stock lines may predate per-line amounts — fall back to their cost.
    setEditLineAmounts(
      (e.stockItems || []).map((it: any) =>
        String(it.amount ?? it.costTotal ?? Math.round((it.costPrice || 0) * (it.qty || 0) * 100) / 100)
      )
    );
    setEditError("");
  };

  const editIsStock = editingExpense?.source === "stock";
  const editLineTotal = editLineAmounts.reduce((s, a) => s + (Number(a) || 0), 0);
  // A deleted custom category is still shown for the expense being edited.
  const editCategoryOptions = useMemo(() => {
    if (!editingExpense) return addableCategories;
    const cur = editingExpense.category;
    return cur && !addableCategories.some((c) => c.value === cur)
      ? [{ value: cur, label: EXPENSE_CATEGORY_LABEL[cur] || cur }, ...addableCategories]
      : addableCategories;
  }, [editingExpense, addableCategories]);

  const handleSaveEdit = async () => {
    if (!user || !editingExpense) return;
    setEditError("");
    let patch: { category: ExpenseCategory; note: string; amount?: number; lineAmounts?: number[] } = {
      category: editCategory,
      note: editNote,
    };
    if (editIsStock) {
      const bad = editLineAmounts.findIndex((a) => a.trim() === "" || !(Number(a) >= 0));
      if (bad >= 0) { setEditError(`Enter a valid amount for "${editingExpense.stockItems[bad].productName}"`); return; }
      if (editLineTotal <= 0) { setEditError("Expense amount must be greater than zero"); return; }
      patch.lineAmounts = editLineAmounts.map(Number);
    } else {
      const n = Number(editAmount);
      if (!editAmount || !(n > 0)) { setEditError("Enter a valid amount"); return; }
      patch.amount = n;
    }
    setSavingEdit(true);
    try {
      await updateExpense(editingExpense.id, patch, { uid: user.uid, name: userDisplayName || "Manager" });
      setEditingExpense(null);
      await reloadExpenses();
    } catch (err: any) {
      setEditError(err?.message || "Failed to save changes");
    }
    setSavingEdit(false);
  };

  const handleDeleteExpense = async () => {
    if (!deleteExpenseId) return;
    setDeletingExpense(true);
    try {
      await deleteExpense(deleteExpenseId, { uid: user?.uid ?? "", name: userDisplayName || "Manager" });
      setExpenses((prev) => prev.filter((e) => e.id !== deleteExpenseId));
      setDeleteExpenseId(null);
    } catch (err: any) {
      alert(err?.message || "Failed to delete expense");
    }
    setDeletingExpense(false);
  };

  const handleExportExpenses = () => {
    const rows = expenses.map((e) => ({
      "Expense No.": e.expenseNo,
      Category: EXPENSE_CATEGORY_LABEL[e.category] || e.category,
      Amount: e.amount,
      Note: e.note,
      "Paid By": e.paidByName,
      Drawer: e.source === "stock" ? `From stock (${e.stockLocation === "showroom" ? "Showroom" : "Stores"})` : e.shiftNo || "",
      Date: e.createdAt,
    }));
    downloadCSV(`expenses-${expFromDate}_to_${expToDate}.csv`, rowsToCSV(rows));
  };

  if (!canView) {
    return (
      <div className="p-4 sm:p-8">
        <div className="nexora-card p-8 text-center max-w-md mx-auto">
          <Wallet size={24} className="text-zinc-300 mx-auto mb-3" />
          <h1 className="font-prata text-lg text-ink mb-1">Access Restricted</h1>
          <p className="text-sm text-zinc-500">Only Manager and above can view the Finance section.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-8">
      <div className="flex items-center justify-between gap-4 mb-6 flex-wrap">
        <h1 className="font-prata text-2xl text-ink">Finance</h1>
        <div className="flex items-center gap-1 bg-zinc-100 rounded p-1">
          {(["overview", "daily", "shifts", "expenses"] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`px-3 py-1.5 text-xs font-medium rounded capitalize transition-colors ${
                tab === t ? "bg-white text-ink shadow-sm" : "text-zinc-500 hover:text-ink"
              }`}
            >
              {t === "shifts" ? "Cash Shifts" : t === "daily" ? "Daily Balance" : t}
            </button>
          ))}
        </div>
      </div>

      {/* ─── Overview tab ─── */}
      {tab === "overview" && (
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-6">
            <input type="date" aria-label="From date" className="nexora-input w-auto" value={ovFromDate} max={ovToDate || undefined} onChange={(e) => setOvFromDate(e.target.value)} />
            <span className="text-zinc-300 text-xs">–</span>
            <input type="date" aria-label="To date" className="nexora-input w-auto" value={ovToDate} min={ovFromDate || undefined} onChange={(e) => setOvToDate(e.target.value)} />
            {(ovFromDate !== monthStartStr() || ovToDate !== todayStr()) && (
              <button onClick={() => { setOvFromDate(monthStartStr()); setOvToDate(todayStr()); }} className="nexora-btn nexora-btn-ghost text-xs py-2">Reset</button>
            )}
            <button onClick={handleExportOverview} className="nexora-btn nexora-btn-outline text-xs">
              <Download size={12} /> Download CSV
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4 mb-4">
            {kpiCards.map((card) => {
              const Icon = card.icon;
              return (
                <div key={card.label} className="nexora-card p-4 sm:p-5 min-w-0">
                  <div className="flex items-start justify-between mb-2 sm:mb-3 gap-2">
                    <p className="text-[11px] sm:text-xs text-zinc-500 uppercase tracking-wider">{card.label}</p>
                    <Icon size={14} className="text-zinc-400 shrink-0" />
                  </div>
                  <p className="font-prata text-lg sm:text-2xl text-ink truncate">{ovLoading ? "…" : card.value}</p>
                </div>
              );
            })}
          </div>
          <p className="text-xs text-zinc-400 mb-8">
            Revenue = bills raised in range (repair jobs at full value, intake advance included). COGS = product FIFO cost + paid
            service cost. Net Profit = Gross Profit − Expenses logged here; supplier payments aren&apos;t subtracted again — they fund
            stock already priced into COGS. Collected = money actually received in range, including credit payments on older bills
            and job advances taken at intake.
          </p>

          <div className="nexora-card overflow-x-auto mb-8">
            <p className="text-xs text-zinc-500 uppercase tracking-wider px-4 sm:px-5 pt-4 sm:pt-5 mb-2">Revenue &amp; Cost by Type</p>
            <table className="w-full text-sm min-w-[560px]">
              <thead>
                <tr className="border-b border-zinc-100">
                  <th className="text-left px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Type</th>
                  <th className="text-right px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Revenue</th>
                  <th className="text-right px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Cost</th>
                  <th className="text-right px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Profit</th>
                  <th className="text-right px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Margin</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-50">
                {ovLoading ? (
                  <tr><td colSpan={5} className="text-center py-8 text-zinc-400">Loading…</td></tr>
                ) : (
                  <>
                    {revenueRows.map((r) => {
                      const profit = r.revenue - r.cost;
                      return (
                        <tr key={r.label}>
                          <td className="px-4 py-2.5 font-medium text-ink">{r.label}</td>
                          <td className="px-4 py-2.5 text-right">Rs. {r.revenue.toLocaleString()}</td>
                          <td className="px-4 py-2.5 text-right text-zinc-500">Rs. {r.cost.toLocaleString()}</td>
                          <td className={`px-4 py-2.5 text-right font-medium ${profit < 0 ? "text-red-600" : ""}`}>Rs. {profit.toLocaleString()}</td>
                          <td className="px-4 py-2.5 text-right text-zinc-500">{r.revenue > 0 ? `${((profit / r.revenue) * 100).toFixed(1)}%` : "—"}</td>
                        </tr>
                      );
                    })}
                    {ov.adjustments !== 0 && (
                      <tr>
                        <td className="px-4 py-2.5 text-zinc-600">Discounts &amp; adjustments</td>
                        <td className={`px-4 py-2.5 text-right ${ov.adjustments < 0 ? "text-red-600" : ""}`}>Rs. {ov.adjustments.toLocaleString()}</td>
                        <td className="px-4 py-2.5 text-right text-zinc-500">—</td>
                        <td className={`px-4 py-2.5 text-right ${ov.adjustments < 0 ? "text-red-600" : ""}`}>Rs. {ov.adjustments.toLocaleString()}</td>
                        <td className="px-4 py-2.5" />
                      </tr>
                    )}
                  </>
                )}
              </tbody>
              {!ovLoading && (
                <tfoot>
                  <tr className="border-t border-zinc-100">
                    <td className="px-4 py-2.5 font-medium">Total</td>
                    <td className="px-4 py-2.5 text-right font-medium">Rs. {revenue.toLocaleString()}</td>
                    <td className="px-4 py-2.5 text-right font-medium text-zinc-500">Rs. {cogs.toLocaleString()}</td>
                    <td className={`px-4 py-2.5 text-right font-medium ${grossProfit < 0 ? "text-red-600" : ""}`}>Rs. {grossProfit.toLocaleString()}</td>
                    <td className="px-4 py-2.5 text-right font-medium text-zinc-500">{margin.toFixed(1)}%</td>
                  </tr>
                  {ov.jobAdvancesBilled > 0 && (
                    <tr>
                      <td colSpan={5} className="px-4 pb-3 text-[11px] text-zinc-400">
                        Bills total Rs. {ov.billed.toLocaleString()} + Rs. {ov.jobAdvancesBilled.toLocaleString()} job advances taken at intake and deducted on those bills.
                      </td>
                    </tr>
                  )}
                </tfoot>
              )}
            </table>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 mb-8">
            <div className="nexora-card p-4 sm:p-5 min-w-0">
              <p className="text-xs text-zinc-500 uppercase tracking-wider mb-4">Money Collected</p>
              {ovLoading ? (
                <p className="text-sm text-zinc-400 text-center py-10">Loading…</p>
              ) : paymentBreakdown.length === 0 ? (
                <p className="text-sm text-zinc-400 text-center py-10">Nothing collected in range</p>
              ) : (
                <div className="space-y-3">
                  {paymentBreakdown.map((p) => (
                    <div key={p.method}>
                      <div className="flex justify-between text-sm mb-1">
                        <span className="text-zinc-600">{COLLECTED_LABEL[p.method] || p.method}</span>
                        <span className="font-medium">Rs. {p.amount.toLocaleString()}</span>
                      </div>
                      <div className="h-1.5 bg-zinc-100 rounded-full overflow-hidden">
                        <div className="h-full bg-black rounded-full" style={{ width: `${p.pct}%` }} />
                      </div>
                    </div>
                  ))}
                  <div className="flex justify-between text-sm font-medium border-t border-zinc-100 pt-2">
                    <span>Total collected</span><span>Rs. {totalCollected.toLocaleString()}</span>
                  </div>
                </div>
              )}
              {!ovLoading && creditOutstanding > 0 && (
                <p className="text-xs text-amber-700 mt-3">Still owed on credit / advance bills in range: Rs. {creditOutstanding.toLocaleString()}</p>
              )}
            </div>

            <div className="lg:col-span-2 nexora-card overflow-x-auto min-w-0">
              <p className="text-xs text-zinc-500 uppercase tracking-wider px-4 sm:px-5 pt-4 sm:pt-5 mb-2">Cashier Performance</p>
              <table className="w-full text-sm min-w-[420px]">
                <thead>
                  <tr className="border-b border-zinc-100">
                    <th className="text-left px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Cashier</th>
                    <th className="text-left px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Sales</th>
                    <th className="text-left px-4 py-2 text-xs text-zinc-500 font-medium uppercase tracking-wider">Revenue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-50">
                  {ovLoading ? (
                    <tr><td colSpan={3} className="text-center py-8 text-zinc-400">Loading…</td></tr>
                  ) : cashierBreakdown.length === 0 ? (
                    <tr><td colSpan={3} className="text-center py-8 text-zinc-400">No sales in range</td></tr>
                  ) : (
                    cashierBreakdown.map((c) => (
                      <tr key={c.name}>
                        <td className="px-4 py-2.5 font-medium text-ink">{c.name}</td>
                        <td className="px-4 py-2.5 text-zinc-600">{c.count}</td>
                        <td className="px-4 py-2.5">Rs. {c.revenue.toLocaleString()}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="flex items-center justify-between mb-3">
            <h2 className="font-prata text-lg text-ink">Supplier Payables</h2>
            <a href="/suppliers/payments" className="text-xs text-zinc-500 hover:text-ink underline">View full report →</a>
          </div>
          <div className="nexora-card overflow-x-auto">
            <table className="w-full text-sm min-w-[480px]">
              <thead>
                <tr className="border-b border-zinc-100">
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Supplier</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-50">
                {ovLoading ? (
                  <tr><td colSpan={2} className="text-center py-8 text-zinc-400">Loading…</td></tr>
                ) : outstandingSuppliers.length === 0 ? (
                  <tr><td colSpan={2} className="text-center py-8 text-zinc-400">Nothing outstanding</td></tr>
                ) : (
                  outstandingSuppliers.slice(0, 5).map((s) => (
                    <tr key={s.id}>
                      <td className="px-4 py-2.5 font-medium text-ink">{s.name}</td>
                      <td className="px-4 py-2.5">Rs. {s.balance?.toLocaleString()}</td>
                    </tr>
                  ))
                )}
              </tbody>
              {outstandingSuppliers.length > 0 && (
                <tfoot>
                  <tr className="border-t border-zinc-100">
                    <td className="px-4 py-2.5 font-medium">Total outstanding</td>
                    <td className="px-4 py-2.5 font-medium">Rs. {totalPayables.toLocaleString()}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      )}

      {/* ─── Daily Balance tab ─── */}
      {tab === "daily" && (
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-6">
            <input type="date" aria-label="From date" className="nexora-input w-auto" value={dbFromDate} max={dbToDate || undefined} onChange={(e) => setDbFromDate(e.target.value)} />
            <span className="text-zinc-300 text-xs">–</span>
            <input type="date" aria-label="To date" className="nexora-input w-auto" value={dbToDate} min={dbFromDate || undefined} onChange={(e) => setDbToDate(e.target.value)} />
            <div className="flex items-center gap-2 ml-1">
              <label className="text-xs text-zinc-500 whitespace-nowrap">Opening Balance (Rs.)</label>
              <input
                type="number"
                className="nexora-input w-32"
                value={openingBalance}
                onChange={(e) => handleOpeningBalanceChange(e.target.value)}
              />
            </div>
            <button onClick={handleExportDailyBalance} disabled={dailyRows.length === 0} className="nexora-btn nexora-btn-outline text-xs ml-auto disabled:opacity-50 disabled:cursor-not-allowed">
              <Download size={12} /> Download CSV
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4 mb-6">
            <div className="nexora-card p-4 sm:p-5 min-w-0">
              <p className="text-[11px] sm:text-xs text-zinc-500 uppercase tracking-wider mb-2">Total Collected</p>
              <p className="font-prata text-lg sm:text-2xl text-ink truncate">{dbLoading ? "…" : `Rs. ${dbTotalIncome.toLocaleString()}`}</p>
            </div>
            <div className="nexora-card p-4 sm:p-5 min-w-0">
              <p className="text-[11px] sm:text-xs text-zinc-500 uppercase tracking-wider mb-2">Total Expenses</p>
              <p className="font-prata text-lg sm:text-2xl text-ink truncate">{dbLoading ? "…" : `Rs. ${dbTotalExpenses.toLocaleString()}`}</p>
            </div>
            <div className="nexora-card p-4 sm:p-5 min-w-0">
              <p className="text-[11px] sm:text-xs text-zinc-500 uppercase tracking-wider mb-2">Net Change</p>
              <p className={`font-prata text-lg sm:text-2xl truncate ${dbNet < 0 ? "text-red-600" : "text-ink"}`}>{dbLoading ? "…" : `Rs. ${dbNet.toLocaleString()}`}</p>
            </div>
            <div className="nexora-card p-4 sm:p-5 min-w-0">
              <p className="text-[11px] sm:text-xs text-zinc-500 uppercase tracking-wider mb-2">Closing Balance</p>
              <p className="font-prata text-lg sm:text-2xl text-ink truncate">{dbLoading ? "…" : `Rs. ${dbFinalBalance.toLocaleString()}`}</p>
            </div>
          </div>

          <div className="nexora-card overflow-x-auto">
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="border-b border-zinc-100">
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Date</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Collected</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Expenses</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Net</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Closing Balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-50">
                {dbLoading ? (
                  <tr><td colSpan={5} className="text-center py-10 text-zinc-400">Loading…</td></tr>
                ) : dailyRows.length === 0 ? (
                  <tr><td colSpan={5} className="text-center py-10 text-zinc-400">No activity in range</td></tr>
                ) : (
                  dailyRows.map((r) => (
                    <tr key={r.date} className="hover:bg-zinc-50 transition-colors">
                      <td className="px-4 py-3 font-medium text-ink">{formatDayLabel(r.date)}</td>
                      <td className="px-4 py-3">Rs. {r.income.toLocaleString()}</td>
                      <td className="px-4 py-3">Rs. {r.expenses.toLocaleString()}</td>
                      <td className={`px-4 py-3 font-medium ${r.net < 0 ? "text-red-600" : ""}`}>Rs. {r.net.toLocaleString()}</td>
                      <td className="px-4 py-3 font-medium">Rs. {r.closingBalance.toLocaleString()}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ─── Cash Shifts tab ─── */}
      {tab === "shifts" && (
        <div>
          {staleOpenShifts.length > 0 && (
            <div className="nexora-card border border-amber-200 bg-amber-50 p-4 mb-6">
              <div className="flex items-start gap-3">
                <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-amber-800">
                    {staleOpenShifts.length} shift{staleOpenShifts.length > 1 ? "s" : ""} left open for a day or more
                  </p>
                  <p className="text-xs text-amber-700 mt-0.5">
                    These cashiers never closed their till. Open one below to review it{canForceClose ? " or force-close it" : ""}.
                  </p>
                  <div className="mt-2 space-y-1.5">
                    {staleOpenShifts.map((s) => (
                      <button
                        key={s.id}
                        onClick={() => openShiftDetail(s)}
                        className="w-full text-left flex items-center justify-between gap-2 bg-white border border-amber-200 rounded px-3 py-1.5 text-xs hover:border-amber-400 transition-colors"
                      >
                        <span>
                          <span className="font-medium text-ink">{s.shiftNo}</span>
                          <span className="text-zinc-500"> — {s.cashierName}</span>
                        </span>
                        <span className="text-amber-700 shrink-0">Open {daysOpen(s.openedAt)} day{daysOpen(s.openedAt) !== 1 ? "s" : ""}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 mb-6">
            <p className="text-zinc-500 text-sm">{filteredShifts.length} shifts in range · {openCount} still open · {flaggedCount} flagged</p>
            <div className="flex gap-6 sm:text-right">
              <div>
                <p className="text-xs text-zinc-400 uppercase tracking-wider">Cash Sales</p>
                <p className="font-poppins font-semibold text-lg text-ink">Rs. {totalCash.toLocaleString()}</p>
              </div>
              <div>
                <p className="text-xs text-zinc-400 uppercase tracking-wider">Variance</p>
                <p className={`font-poppins font-semibold text-lg ${totalVariance === 0 ? "text-ink" : "text-red-600"}`}>Rs. {totalVariance.toLocaleString()}</p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 mb-6">
            <div className="relative flex-1 min-w-[200px] sm:max-w-sm">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
              <input className="nexora-input pl-9" placeholder="Search cashier or shift no…" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <input type="date" aria-label="From date" className="nexora-input w-auto" value={fromDate} max={toDate || undefined} onChange={(e) => setFromDate(e.target.value)} />
            <span className="text-zinc-300 text-xs">–</span>
            <input type="date" aria-label="To date" className="nexora-input w-auto" value={toDate} min={fromDate || undefined} onChange={(e) => setToDate(e.target.value)} />
            <select className="nexora-input w-auto" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">All statuses</option>
              <option value="open">Open</option>
              <option value="closed">Closed</option>
            </select>
            <select className="nexora-input w-auto" value={reviewFilter} onChange={(e) => setReviewFilter(e.target.value)}>
              <option value="">All reviews</option>
              <option value="pending">Pending</option>
              <option value="approved">Approved</option>
              <option value="flagged">Flagged</option>
            </select>
            {(search || statusFilter || reviewFilter) && (
              <button onClick={() => { setSearch(""); setStatusFilter(""); setReviewFilter(""); }} className="nexora-btn nexora-btn-ghost text-xs py-2">Clear</button>
            )}
            <button onClick={handleExport} disabled={filteredShifts.length === 0} className="nexora-btn nexora-btn-outline text-xs disabled:opacity-50 disabled:cursor-not-allowed">
              <Download size={12} /> Download CSV
            </button>
          </div>

          <div className="nexora-card overflow-x-auto">
            <table className="w-full text-sm min-w-[1080px]">
              <thead>
                <tr className="border-b border-zinc-100">
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Shift No.</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Cashier</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Opened</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Closed</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Float</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Cash</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Card</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">KokoPay</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Expected</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Counted</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Variance</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Review</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-50">
                {loading ? (
                  <tr><td colSpan={12} className="text-center py-10 text-zinc-400">Loading…</td></tr>
                ) : filteredShifts.length === 0 ? (
                  <tr><td colSpan={12} className="text-center py-10 text-zinc-400">No shifts found</td></tr>
                ) : (
                  paginatedShifts.map((s) => (
                    <tr key={s.id} onClick={() => openShiftDetail(s)} className="hover:bg-zinc-50 transition-colors cursor-pointer">
                      <td className="px-4 py-3 font-medium text-ink hover:underline">{s.shiftNo}</td>
                      <td className="px-4 py-3 text-zinc-600">{s.cashierName}</td>
                      <td className="px-4 py-3 text-zinc-500 text-xs">{formatDate(s.openedAt)}</td>
                      <td className="px-4 py-3 text-zinc-500 text-xs">
                        {s.status === "open" ? (
                          <span className="flex items-center gap-1.5">
                            <span className="badge badge-warning">Open</span>
                            {daysOpen(s.openedAt) >= 1 && (
                              <span className="text-amber-600 font-medium">{daysOpen(s.openedAt)}d</span>
                            )}
                          </span>
                        ) : (
                          formatDate(s.closedAt)
                        )}
                      </td>
                      <td className="px-4 py-3">Rs. {s.openingFloat?.toLocaleString()}</td>
                      <td className="px-4 py-3">Rs. {s.cashSalesTotal?.toLocaleString()}</td>
                      <td className="px-4 py-3">Rs. {s.cardSalesTotal?.toLocaleString()}</td>
                      <td className="px-4 py-3">Rs. {s.kokoPaySalesTotal?.toLocaleString()}</td>
                      <td className="px-4 py-3">{s.status === "closed" ? `Rs. ${s.expectedCash?.toLocaleString()}` : "—"}</td>
                      <td className="px-4 py-3">{s.status === "closed" ? `Rs. ${s.countedCash?.toLocaleString()}` : "—"}</td>
                      <td className={`px-4 py-3 font-medium ${s.status === "closed" && s.variance !== 0 ? "text-red-600" : ""}`}>
                        {s.status === "closed" ? `Rs. ${s.variance?.toLocaleString()}` : "—"}
                      </td>
                      <td className="px-4 py-3">
                        {s.status === "closed" && (
                          <span className={`badge ${REVIEW_BADGE[s.reviewStatus || "pending"]}`}>{REVIEW_LABEL[s.reviewStatus || "pending"]}</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <Pagination page={page} totalPages={totalPages} totalItems={filteredShifts.length} pageSize={PAGE_SIZE} onPageChange={setPage} />

          {viewShift && (
            <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
              <div className="bg-white rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
                <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100 sticky top-0 bg-white">
                  <h2 className="font-prata text-base">{viewShift.shiftNo} — {viewShift.cashierName}</h2>
                  <button onClick={closeShiftDetail}><X size={16} className="text-zinc-400" /></button>
                </div>
                <div className="p-4 space-y-4">
                  <div className="bg-zinc-50 rounded p-3 space-y-1 text-sm">
                    <div className="flex justify-between">
                      <span className="text-zinc-500">Status</span>
                      <span className="flex items-center gap-2">
                        {viewShift.status === "open" ? <span className="badge badge-warning">Open</span> : "Closed"}
                        {viewShift.status === "open" && daysOpen(viewShift.openedAt) >= 1 && (
                          <span className="text-xs text-amber-600 font-medium">
                            open {daysOpen(viewShift.openedAt)} day{daysOpen(viewShift.openedAt) !== 1 ? "s" : ""}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between"><span className="text-zinc-500">Opened</span><span>{formatDate(viewShift.openedAt)}</span></div>
                    {viewShift.status === "closed" && <div className="flex justify-between"><span className="text-zinc-500">Closed</span><span>{formatDate(viewShift.closedAt)}</span></div>}
                    <div className="flex justify-between"><span className="text-zinc-500">Opening float</span><span>Rs. {viewShift.openingFloat?.toLocaleString()}</span></div>
                    <div className="flex justify-between"><span className="text-zinc-500">Cash sales</span><span>Rs. {viewShift.cashSalesTotal?.toLocaleString()}</span></div>
                    <div className="flex justify-between"><span className="text-zinc-500">Card sales</span><span>Rs. {viewShift.cardSalesTotal?.toLocaleString()}</span></div>
                    <div className="flex justify-between"><span className="text-zinc-500">Transfer sales</span><span>Rs. {viewShift.transferSalesTotal?.toLocaleString()}</span></div>
                    <div className="flex justify-between"><span className="text-zinc-500">KokoPay sales</span><span>Rs. {viewShift.kokoPaySalesTotal?.toLocaleString()}</span></div>
                    {viewShift.cashExpensesTotal > 0 && (
                      <div className="flex justify-between"><span className="text-zinc-500">Cash expenses paid out</span><span>− Rs. {viewShift.cashExpensesTotal?.toLocaleString()}</span></div>
                    )}
                    {viewShift.status === "closed" && (
                      <>
                        <div className="flex justify-between border-t border-zinc-200 pt-1 mt-1"><span className="text-zinc-500">Expected cash</span><span>Rs. {viewShift.expectedCash?.toLocaleString()}</span></div>
                        <div className="flex justify-between"><span className="text-zinc-500">Counted cash</span><span>Rs. {viewShift.countedCash?.toLocaleString()}</span></div>
                        <div className={`flex justify-between font-medium ${viewShift.variance === 0 ? "text-green-600" : "text-red-600"}`}>
                          <span>Variance</span><span>{viewShift.variance === 0 ? "Balanced" : `Rs. ${viewShift.variance?.toLocaleString()}`}</span>
                        </div>
                      </>
                    )}
                    {viewShift.closeNote && <div className="pt-1"><span className="text-zinc-500">Note: </span>{viewShift.closeNote}</div>}
                    {viewShift.forceClosed && (
                      <div className="pt-1 text-amber-700">Force-closed by {viewShift.closedByName || "an Admin"} — not the owning cashier.</div>
                    )}
                  </div>

                  <div>
                    <h3 className="text-xs text-zinc-500 font-medium uppercase tracking-wider mb-2">Sales this shift ({shiftSales.length})</h3>
                    {loadingSales ? (
                      <p className="text-xs text-zinc-400 text-center py-3">Loading…</p>
                    ) : shiftSales.length === 0 ? (
                      <p className="text-xs text-zinc-400 text-center py-3">No sales recorded</p>
                    ) : (
                      <div className="divide-y divide-zinc-50 max-h-40 overflow-y-auto border border-zinc-100 rounded">
                        {shiftSales.map((sale) => (
                          <div key={sale.id} className="flex items-center justify-between px-3 py-2 text-sm">
                            <span>{sale.invoiceNo}</span>
                            <span className="text-zinc-400 text-xs">
                              {(sale as any).payments?.length > 0
                                ? (sale as any).payments.map((p: any) => SALE_PAYMENT_METHOD_LABEL[p.method] || p.method).join(" + ")
                                : SALE_PAYMENT_METHOD_LABEL[sale.paymentMethod] || sale.paymentMethod}
                            </span>
                            <span className="font-medium">Rs. {sale.totalAmount?.toLocaleString()}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {viewShift.status === "open" && canForceClose && (
                    <div className="space-y-2 border-t border-zinc-100 pt-3">
                      <h3 className="text-xs text-zinc-500 font-medium uppercase tracking-wider">Force Close (Admin Override)</h3>
                      <p className="text-xs text-zinc-400">
                        Use this only if {viewShift.cashierName} can't close this shift themselves (e.g. an abandoned till).
                        Counted cash is compared against expected cash the same way a normal close-out works.
                      </p>
                      <input
                        type="number"
                        min={0}
                        className="nexora-input"
                        placeholder="Counted cash"
                        value={forceCountedCash}
                        onChange={(e) => setForceCountedCash(e.target.value)}
                      />
                      <input
                        className="nexora-input"
                        placeholder="Note (optional) — e.g. why this was force-closed"
                        value={forceCloseNote}
                        onChange={(e) => setForceCloseNote(e.target.value)}
                      />
                      {forceCloseError && <p className="text-xs text-red-600">{forceCloseError}</p>}
                      <button
                        onClick={handleForceClose}
                        disabled={forceClosing}
                        className="nexora-btn nexora-btn-outline w-full justify-center text-amber-700 border-amber-200 hover:border-amber-400"
                      >
                        {forceClosing ? "Closing…" : "Force Close Shift"}
                      </button>
                    </div>
                  )}

                  {viewShift.status === "closed" && canReview && (
                    <div className="space-y-2 border-t border-zinc-100 pt-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs text-zinc-500 font-medium uppercase tracking-wider">Review</h3>
                        <span className={`badge ${REVIEW_BADGE[viewShift.reviewStatus || "pending"]}`}>{REVIEW_LABEL[viewShift.reviewStatus || "pending"]}</span>
                      </div>
                      <input
                        className="nexora-input"
                        placeholder="Review note (optional)"
                        value={reviewNote}
                        onChange={(e) => setReviewNote(e.target.value)}
                      />
                      {reviewError && <p className="text-xs text-red-600">{reviewError}</p>}
                      <div className="grid grid-cols-2 gap-2">
                        <button onClick={() => handleReview("approved")} disabled={reviewing} className="nexora-btn nexora-btn-outline justify-center">
                          Approve
                        </button>
                        <button onClick={() => handleReview("flagged")} disabled={reviewing} className="nexora-btn nexora-btn-outline justify-center text-red-600 border-red-200 hover:border-red-400">
                          Flag
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ─── Expenses tab ─── */}
      {tab === "expenses" && (
        <div>
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 mb-6">
            <p className="text-zinc-500 text-sm">{expenses.length} expenses in range</p>
            <div className="sm:text-right">
              <p className="text-xs text-zinc-400 uppercase tracking-wider">Total Expenses</p>
              <p className="font-poppins font-semibold text-xl text-ink">Rs. {totalExpensesTab.toLocaleString()}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 mb-6">
            <input type="date" aria-label="From date" className="nexora-input w-auto" value={expFromDate} max={expToDate || undefined} onChange={(e) => setExpFromDate(e.target.value)} />
            <span className="text-zinc-300 text-xs">–</span>
            <input type="date" aria-label="To date" className="nexora-input w-auto" value={expToDate} min={expFromDate || undefined} onChange={(e) => setExpToDate(e.target.value)} />
            <select className="nexora-input w-auto" value={expCategoryFilter} onChange={(e) => setExpCategoryFilter(e.target.value)}>
              <option value="">All categories</option>
              {allCategories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
            </select>
            {expCategoryFilter && (
              <button onClick={() => setExpCategoryFilter("")} className="nexora-btn nexora-btn-ghost text-xs py-2">Clear</button>
            )}
            <button onClick={handleExportExpenses} disabled={expenses.length === 0} className="nexora-btn nexora-btn-outline text-xs disabled:opacity-50 disabled:cursor-not-allowed">
              <Download size={12} /> Download CSV
            </button>
            {canAddExpense && (
              <button onClick={() => setShowAddExpense(true)} className="nexora-btn nexora-btn-primary text-xs ml-auto">
                <Plus size={12} /> Add Expense
              </button>
            )}
          </div>

          <div className="nexora-card overflow-x-auto">
            <table className="w-full text-sm min-w-[720px]">
              <thead>
                <tr className="border-b border-zinc-100">
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Expense No.</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Category</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Amount</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Note</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Paid By</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Drawer</th>
                  <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Date</th>
                  {(canDeleteExpense || canEditExpense) && <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider"></th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-50">
                {expLoading ? (
                  <tr><td colSpan={8} className="text-center py-10 text-zinc-400">Loading…</td></tr>
                ) : expenses.length === 0 ? (
                  <tr><td colSpan={8} className="text-center py-10 text-zinc-400">No expenses found</td></tr>
                ) : (
                  paginatedExpenses.map((e) => (
                    <tr key={e.id} className="hover:bg-zinc-50 transition-colors">
                      <td className="px-4 py-3 font-medium text-ink">{e.expenseNo}</td>
                      <td className="px-4 py-3">{EXPENSE_CATEGORY_LABEL[e.category] || e.category}</td>
                      <td className="px-4 py-3 font-medium">Rs. {e.amount?.toLocaleString()}</td>
                      <td className="px-4 py-3 text-zinc-600">{e.note || "—"}</td>
                      <td className="px-4 py-3 text-zinc-600">{e.paidByName}</td>
                      <td className="px-4 py-3 text-zinc-500 text-xs">
                        {e.source === "stock" ? (
                          <span className="inline-flex items-center gap-1 text-blue-600"><Package size={11} /> From stock</span>
                        ) : e.shiftNo || "—"}
                      </td>
                      <td className="px-4 py-3 text-zinc-500 text-xs">{formatDate(e.createdAt)}</td>
                      {(canDeleteExpense || canEditExpense) && (
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            {canEditExpense && !e.linkedSalaryPaymentId && (
                              <button onClick={() => openEditExpense(e)} className="text-zinc-300 hover:text-ink transition-colors" aria-label="Edit expense">
                                <Pencil size={14} />
                              </button>
                            )}
                            {canDeleteExpense && (
                              <button onClick={() => setDeleteExpenseId(e.id)} className="text-zinc-300 hover:text-red-500 transition-colors" aria-label="Delete expense">
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <Pagination page={expPage} totalPages={expTotalPages} totalItems={expenses.length} pageSize={PAGE_SIZE} onPageChange={setExpPage} />
        </div>
      )}

      {/* Add expense modal */}
      {showAddExpense && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className={`bg-white rounded-xl w-full ${expenseMode === "stock" ? "max-w-lg sm:max-w-xl lg:max-w-2xl" : "max-w-sm sm:max-w-md"} mx-3 sm:mx-4 max-h-[90vh] overflow-y-auto transition-[max-width] duration-200`}>
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Add Expense</h2>
              <button onClick={resetAddExpense}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-100 rounded-lg">
                <button
                  type="button"
                  onClick={() => { setExpenseMode("paid"); setExpenseError(""); }}
                  className={`text-xs py-1.5 rounded-md transition-colors ${expenseMode === "paid" ? "bg-white shadow-sm text-ink font-medium" : "text-zinc-500"}`}
                >
                  Paid expense
                </button>
                <button
                  type="button"
                  onClick={() => { setExpenseMode("stock"); setPaidFromDrawer(false); setNewExpenseShiftId(""); setExpenseError(""); }}
                  className={`text-xs py-1.5 rounded-md transition-colors inline-flex items-center justify-center gap-1 ${expenseMode === "stock" ? "bg-white shadow-sm text-ink font-medium" : "text-zinc-500"}`}
                >
                  <Package size={12} /> Shop use (from stock)
                </button>
              </div>
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-zinc-500 block">Category</label>
                  {!addingCategory && !managingCategories && (
                    <div className="flex items-center gap-3">
                      {canDeleteExpense && customCategories.length > 0 && (
                        <button type="button" onClick={() => { setManagingCategories(true); setExpenseError(""); }} className="text-xs text-zinc-500 hover:underline flex items-center gap-1">
                          <Settings2 size={11} /> Manage
                        </button>
                      )}
                      <button type="button" onClick={() => { setAddingCategory(true); setExpenseError(""); }} className="text-xs text-red-600 hover:underline flex items-center gap-1">
                        <Plus size={11} /> New category
                      </button>
                    </div>
                  )}
                  {managingCategories && (
                    <button type="button" onClick={() => setManagingCategories(false)} className="text-xs text-zinc-500 hover:underline">
                      Done
                    </button>
                  )}
                </div>
                {managingCategories ? (
                  <div className="border border-zinc-200 rounded-lg divide-y divide-zinc-100 max-h-52 overflow-y-auto">
                    {customCategories.length === 0 ? (
                      <p className="text-xs text-zinc-400 px-3 py-3">No custom categories yet.</p>
                    ) : (
                      customCategories.map((c) => (
                        <div key={c.id} className="flex items-center justify-between px-3 py-2">
                          <span className="text-sm text-ink">{c.name}</span>
                          <button
                            type="button"
                            onClick={() => setDeleteCategory(c)}
                            className="text-zinc-300 hover:text-red-500 transition-colors"
                            aria-label={`Delete ${c.name}`}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      ))
                    )}
                    <p className="text-[11px] text-zinc-400 px-3 py-2">Built-in categories can't be removed. Deleting a category doesn't change past expenses.</p>
                  </div>
                ) : addingCategory ? (
                  <div className="flex gap-2">
                    <input
                      autoFocus
                      className="nexora-input"
                      placeholder="e.g. Internet, Transport"
                      maxLength={40}
                      value={newCategoryName}
                      onChange={(e) => setNewCategoryName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { e.preventDefault(); handleSaveCategory(); }
                        if (e.key === "Escape") { setAddingCategory(false); setNewCategoryName(""); }
                      }}
                    />
                    <button type="button" onClick={handleSaveCategory} disabled={savingCategory || !newCategoryName.trim()} className="nexora-btn nexora-btn-primary text-xs disabled:opacity-50">
                      {savingCategory ? "…" : "Save"}
                    </button>
                    <button type="button" onClick={() => { setAddingCategory(false); setNewCategoryName(""); }} className="nexora-btn nexora-btn-ghost text-xs">
                      Cancel
                    </button>
                  </div>
                ) : (
                  <select className="nexora-input" value={newExpenseCategory} onChange={(e) => setNewExpenseCategory(e.target.value as ExpenseCategory)}>
                    {addableCategories.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                )}
              </div>
              {expenseMode === "stock" ? (
                <div className="space-y-3">
                  <div>
                    <label className="text-xs text-zinc-500 mb-1 block">Take from</label>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setStockLoc("showroom")} className={`nexora-btn text-xs ${stockLoc === "showroom" ? "nexora-btn-primary" : "nexora-btn-outline"}`}>Showroom</button>
                      <button type="button" onClick={() => setStockLoc("stores")} className={`nexora-btn text-xs ${stockLoc === "stores" ? "nexora-btn-primary" : "nexora-btn-outline"}`}>Stores</button>
                    </div>
                  </div>
                  <div>
                    <label className="text-xs text-zinc-500 mb-1 block">Product</label>
                    <SearchableSelect
                      value={stockProductId}
                      onChange={setStockProductId}
                      placeholder="Search a product (e.g. keyboard)"
                      options={stockEligible.map((p) => ({
                        id: p.id,
                        label: `${p.name} — ${((p as any)[stockField] || 0) - queuedQty(p.id)} available`,
                        sublabel: p.sku,
                      }))}
                    />
                  </div>
                  {stockSelected?.trackSerial ? (
                    <div>
                      <label className="text-xs text-zinc-500 mb-1 block">Serial numbers — {stockSerials.length} selected</label>
                      {loadingStockUnits ? (
                        <p className="text-xs text-zinc-400 py-1">Loading…</p>
                      ) : stockUnits.length === 0 ? (
                        <p className="text-xs text-zinc-400 py-1">No serialized units available here.</p>
                      ) : (
                        <div className="max-h-36 overflow-y-auto space-y-1 border border-zinc-200 rounded-lg p-2">
                          {stockUnits
                            .filter((u) => !stockLines.some((l) => l.serialNumbers?.includes(u.serialNumber)))
                            .map((u) => (
                              <label key={u.id} className="flex items-center gap-2 text-xs font-mono px-1 py-1 rounded hover:bg-zinc-50 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={stockSerials.includes(u.serialNumber)}
                                  onChange={() => setStockSerials((s) => (s.includes(u.serialNumber) ? s.filter((x) => x !== u.serialNumber) : [...s, u.serialNumber]))}
                                />
                                {u.serialNumber}
                              </label>
                            ))}
                        </div>
                      )}
                    </div>
                  ) : stockSelected ? (
                    <div>
                      <label className="text-xs text-zinc-500 mb-1 block">Quantity</label>
                      <input type="number" min={1} step={1} className="nexora-input" value={stockQty} onChange={(e) => setStockQty(e.target.value)} />
                    </div>
                  ) : null}
                  <button type="button" onClick={handleAddStockLine} disabled={!stockSelected || addingStockLine} className="nexora-btn nexora-btn-outline text-xs disabled:opacity-50">
                    <Plus size={12} /> {addingStockLine ? "Adding…" : "Add item"}
                  </button>
                  {stockLines.length > 0 && (
                    <div className="space-y-1.5">
                      {stockLines.map((l) => (
                        <div key={l.tempId} className="px-3 py-2 bg-zinc-50 rounded-lg space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-sm text-ink truncate">{l.productName}</p>
                              <p className="text-[11px] text-zinc-400 truncate">
                                Qty {l.qty}{l.serialNumbers?.length ? ` · ${l.serialNumbers.join(", ")}` : ""}
                              </p>
                            </div>
                            <button type="button" onClick={() => setStockLines(stockLines.filter((x) => x.tempId !== l.tempId))} className="text-zinc-300 hover:text-red-500 mt-0.5">
                              <Trash2 size={13} />
                            </button>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 items-end">
                            <div>
                              <p className="text-[10px] text-zinc-400 uppercase tracking-wider">Cost price</p>
                              <p className="text-xs text-ink">{fmtRs(l.qty ? l.costTotal / l.qty : 0)}<span className="text-zinc-400"> /unit</span></p>
                            </div>
                            <div>
                              <p className="text-[10px] text-zinc-400 uppercase tracking-wider">Selling price</p>
                              <p className="text-xs text-ink">{fmtRs(l.sellingPrice)}<span className="text-zinc-400"> /unit</span></p>
                            </div>
                            <div className="col-span-2 sm:col-span-1">
                              <label className="text-[10px] text-zinc-400 uppercase tracking-wider block">Expense amount</label>
                              <input
                                type="number"
                                min={0}
                                step="0.01"
                                className="nexora-input py-1 text-sm"
                                value={l.amount}
                                onChange={(e) => setStockLineAmount(l.tempId, e.target.value)}
                              />
                            </div>
                          </div>
                          {l.edited && Number(l.amount) !== l.costTotal && (
                            <button
                              type="button"
                              onClick={() => setStockLines((prev) => prev.map((x) => (x.tempId === l.tempId ? { ...x, amount: String(x.costTotal), edited: false } : x)))}
                              className="text-[11px] text-red-600 hover:underline"
                            >
                              Reset to cost ({fmtRs(l.costTotal)})
                            </button>
                          )}
                        </div>
                      ))}
                      <div className="flex items-center justify-between px-3 pt-1">
                        <span className="text-xs text-zinc-500">
                          Total expense{stockAmountTotal !== stockCostTotal ? ` (cost ${fmtRs(stockCostTotal)})` : ""}
                        </span>
                        <span className="font-poppins font-semibold text-ink">{fmtRs(stockAmountTotal)}</span>
                      </div>
                    </div>
                  )}
                  <p className="text-[11px] text-zinc-400">
                    These items are removed from stock. The expense amount starts at the cost price and you can change it. If you don&apos;t change it, the exact cost from the stock batches is used when you save.
                  </p>
                </div>
              ) : (
                <div>
                  <label className="text-xs text-zinc-500 mb-1 block">Amount</label>
                  <input type="number" min={0} autoFocus className="nexora-input" placeholder="0" value={newExpenseAmount} onChange={(e) => setNewExpenseAmount(e.target.value)} />
                </div>
              )}
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Note (optional)</label>
                <input className="nexora-input" placeholder={expenseMode === "stock" ? "e.g. Keyboard for front counter PC" : "e.g. July shop rent"} value={newExpenseNote} onChange={(e) => setNewExpenseNote(e.target.value)} />
              </div>
              {expenseMode === "paid" && (
              <div className="border-t border-zinc-100 pt-3">
                <label className="flex items-center gap-2 text-xs text-zinc-600">
                  <input
                    type="checkbox"
                    checked={paidFromDrawer}
                    onChange={(e) => { setPaidFromDrawer(e.target.checked); if (!e.target.checked) setNewExpenseShiftId(""); }}
                  />
                  Paid out of a cashier's till
                </label>
                {paidFromDrawer && (
                  <div className="mt-2">
                    <label className="text-xs text-zinc-500 mb-1 block">Which shift?</label>
                    {loadingOpenShifts ? (
                      <p className="text-xs text-zinc-400">Loading open shifts…</p>
                    ) : openShiftsForExpense.length === 0 ? (
                      <p className="text-xs text-amber-600">No open shifts right now — this can't be debited from a drawer.</p>
                    ) : (
                      <select className="nexora-input" value={newExpenseShiftId} onChange={(e) => setNewExpenseShiftId(e.target.value)}>
                        <option value="">Select a shift…</option>
                        {openShiftsForExpense.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.shiftNo} — {s.cashierName}
                            {daysOpen(s.openedAt) >= 1 ? ` (open ${daysOpen(s.openedAt)}d — check this is still live)` : " (opened today)"}
                          </option>
                        ))}
                      </select>
                    )}
                    <p className="text-[11px] text-zinc-400 mt-1">This amount is deducted from that shift's expected cash at close.</p>
                  </div>
                )}
              </div>
              )}
              {expenseError && <p className="text-xs text-red-600">{expenseError}</p>}
              <button
                onClick={expenseMode === "stock" ? handleAddStockExpense : handleAddExpense}
                disabled={savingExpense || (expenseMode === "stock" && stockLines.length === 0)}
                className="nexora-btn nexora-btn-primary w-full justify-center disabled:opacity-60"
              >
                {savingExpense ? "Saving…" : "Add Expense"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit expense modal */}
      {editingExpense && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className={`bg-white rounded-xl w-full ${editIsStock ? "max-w-lg sm:max-w-xl lg:max-w-2xl" : "max-w-sm sm:max-w-md"} mx-3 sm:mx-4 max-h-[90vh] overflow-y-auto`}>
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Edit {editingExpense.expenseNo}</h2>
              <button onClick={() => setEditingExpense(null)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Category</label>
                <select className="nexora-input" value={editCategory} onChange={(e) => setEditCategory(e.target.value as ExpenseCategory)}>
                  {editCategoryOptions.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                </select>
              </div>

              {editIsStock ? (
                <div className="space-y-1.5">
                  <label className="text-xs text-zinc-500 block">
                    Items taken from {editingExpense.stockLocation === "showroom" ? "Showroom" : "Stores"} stock
                  </label>
                  {(editingExpense.stockItems || []).map((it: any, i: number) => {
                    const cost = it.costTotal ?? Math.round((it.costPrice || 0) * (it.qty || 0) * 100) / 100;
                    return (
                      <div key={i} className="px-3 py-2 bg-zinc-50 rounded-lg space-y-2">
                        <div>
                          <p className="text-sm text-ink truncate">{it.productName}</p>
                          <p className="text-[11px] text-zinc-400 truncate">
                            Qty {it.qty}{it.serialNumbers?.length ? ` · ${it.serialNumbers.join(", ")}` : ""}
                          </p>
                        </div>
                        <div className="grid grid-cols-2 gap-2 items-end">
                          <div>
                            <p className="text-[10px] text-zinc-400 uppercase tracking-wider">Cost</p>
                            <p className="text-xs text-ink">{fmtRs(cost)}</p>
                          </div>
                          <div>
                            <label className="text-[10px] text-zinc-400 uppercase tracking-wider block">Expense amount</label>
                            <input
                              type="number"
                              min={0}
                              step="0.01"
                              className="nexora-input py-1 text-sm"
                              value={editLineAmounts[i] ?? ""}
                              onChange={(e) => setEditLineAmounts((prev) => prev.map((a, j) => (j === i ? e.target.value : a)))}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  <div className="flex items-center justify-between px-3 pt-1">
                    <span className="text-xs text-zinc-500">Total expense</span>
                    <span className="font-poppins font-semibold text-ink">{fmtRs(editLineTotal)}</span>
                  </div>
                  <p className="text-[11px] text-zinc-400">Items and quantities can&apos;t be changed. To change them, delete this expense (the stock goes back) and add it again.</p>
                </div>
              ) : (
                <div>
                  <label className="text-xs text-zinc-500 mb-1 block">Amount</label>
                  <input type="number" min={0} className="nexora-input" value={editAmount} onChange={(e) => setEditAmount(e.target.value)} />
                  {editingExpense.shiftNo && (
                    <p className="text-[11px] text-zinc-400 mt-1">
                      Paid from {editingExpense.shiftNo}&apos;s till — changing the amount updates that shift&apos;s expected cash (only while the shift is open).
                    </p>
                  )}
                </div>
              )}

              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Note</label>
                <input className="nexora-input" value={editNote} onChange={(e) => setEditNote(e.target.value)} />
              </div>

              {editError && <p className="text-xs text-red-600">{editError}</p>}
              <div className="flex gap-2">
                <button onClick={() => setEditingExpense(null)} className="nexora-btn nexora-btn-outline flex-1 justify-center">Cancel</button>
                <button onClick={handleSaveEdit} disabled={savingEdit} className="nexora-btn nexora-btn-primary flex-1 justify-center disabled:opacity-60">
                  {savingEdit ? "Saving…" : "Save changes"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!deleteExpenseId}
        title="Delete expense?"
        message={
          expenses.find((e) => e.id === deleteExpenseId)?.source === "stock"
            ? "This shop-use expense will be removed and its items put back into stock. This action cannot be undone."
            : "This expense will be permanently removed. This action cannot be undone."
        }
        loading={deletingExpense}
        onConfirm={handleDeleteExpense}
        onCancel={() => setDeleteExpenseId(null)}
      />

      <ConfirmDialog
        open={!!deleteCategory}
        title="Delete category?"
        message={`"${deleteCategory?.name ?? ""}" will be removed from the category list. Existing expenses in this category keep their label.`}
        loading={deletingCategory}
        onConfirm={handleDeleteCategory}
        onCancel={() => setDeleteCategory(null)}
      />
    </div>
  );
}
