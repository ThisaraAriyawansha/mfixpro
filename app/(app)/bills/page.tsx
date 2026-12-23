"use client";
import { useEffect, useState, useRef } from "react";
import { getSale, getSales, getSalesStats, cancelSale, adminUpdateSale, adminRenumberSale, parseInvoiceNo, recordCreditPayment, getOpenCreditSales, getCurrentOpenShift, getSaleItemsForSales } from "@/lib/firestore";
import { Search, Printer, Eye, X, Ban, Download, Mail, Pencil, Clock, AlertTriangle } from "lucide-react";
import BillPrint from "@/components/pos/BillPrint";
import { useReactToPrint } from "react-to-print";
import Pagination from "@/components/ui/Pagination";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useAuth } from "@/hooks/useAuth";
import { downloadElementAsPdf, getElementPdfBase64 } from "@/lib/pdf";
import AccessRestricted from "@/components/ui/AccessRestricted";
import type { Sale, SalePaymentMethod } from "@/types";
import { SALE_PAYMENT_METHODS, SALE_PAYMENT_METHOD_LABEL, CREDIT_SETTLE_METHODS, creditBalance, isCreditOverdue, isAdvanceSale, salePaymentSplits, saleBillCharges, saleBillChargesTotal } from "@/types";

type CreditFilter = "all" | "credit" | "advance" | "outstanding" | "overdue";
type MethodFilter = "all" | SalePaymentMethod | "advance";

const METHOD_FILTERS: [MethodFilter, string][] = [
  ["all", "All methods"],
  ...SALE_PAYMENT_METHODS.map((m) => [m.value, m.label] as [MethodFilter, string]),
  ["credit", "Credit"],
  ["advance", "Advance"],
];

// Soft, low-contrast tone per payment method — enough to tell methods apart
// at a glance without pulling the eye away from the numbers.
const METHOD_TONE: Record<string, { badge: string; dot: string; active: string }> = {
  cash: { badge: "bg-emerald-50 text-emerald-700 ring-1 ring-inset ring-emerald-200", dot: "bg-emerald-500", active: "bg-emerald-600 text-white border-emerald-600" },
  card: { badge: "bg-sky-50 text-sky-700 ring-1 ring-inset ring-sky-200", dot: "bg-sky-500", active: "bg-sky-600 text-white border-sky-600" },
  transfer: { badge: "bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200", dot: "bg-indigo-500", active: "bg-indigo-600 text-white border-indigo-600" },
  kokopay: { badge: "bg-rose-50 text-rose-700 ring-1 ring-inset ring-rose-200", dot: "bg-rose-400", active: "bg-rose-500 text-white border-rose-500" },
  credit: { badge: "bg-amber-50 text-amber-800 ring-1 ring-inset ring-amber-200", dot: "bg-amber-500", active: "bg-amber-500 text-white border-amber-500" },
  advance: { badge: "bg-violet-50 text-violet-700 ring-1 ring-inset ring-violet-200", dot: "bg-violet-500", active: "bg-violet-600 text-white border-violet-600" },
};
const NEUTRAL_BADGE = "bg-zinc-100 text-zinc-700 ring-1 ring-inset ring-zinc-200";

function MethodBadge({ method, children }: { method: string; children: React.ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${METHOD_TONE[method]?.badge || NEUTRAL_BADGE}`}>
      {children}
    </span>
  );
}

// Money a bill brought in through one method: its own payment legs, plus
// any credit-bill payments received with that method. "credit" means the
// bill was sold on credit (its full value).
function saleMethodAmount(s: Sale, m: SalePaymentMethod | "advance") {
  if (m === "credit") return s.isCredit && !isAdvanceSale(s) ? s.totalAmount || 0 : 0;
  if (m === "advance") return isAdvanceSale(s) ? s.totalAmount || 0 : 0;
  const direct = s.isCredit ? 0 : salePaymentSplits(s).filter((p) => p.method === m).reduce((t, p) => t + (p.amount || 0), 0);
  const credit = (s.creditPayments || []).filter((p) => p.method === m).reduce((t, p) => t + (p.amount || 0), 0);
  return direct + credit;
}

function formatDay(ts: any) {
  if (!ts) return "—";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

const PAGE_SIZE = 10;

// A sale carries at most one surcharge — KokoPay or Card, never both — and
// its % is already baked into each item price.
type ChargeFields = Pick<Sale, "kokoPayChargePercent" | "kokoPayChargeAmount" | "cardChargePercent" | "cardChargeAmount">;
function saleChargePercent(s: ChargeFields) {
  return s.kokoPayChargePercent || s.cardChargePercent || 0;
}
function saleChargeAmount(s: ChargeFields) {
  return s.kokoPayChargeAmount || s.cardChargeAmount || 0;
}
// On a split sale (e.g. Cash + Card) the card % applied to the card portion
// only, so the per-item markup isn't the % itself. Deriving it from the
// stored amounts works for both shapes.
function saleChargeMultiplier(s: ChargeFields & Pick<Sale, "subtotal">) {
  const amount = saleChargeAmount(s);
  if (amount <= 0 || !s.subtotal || s.subtotal <= amount) return 1;
  return s.subtotal / (s.subtotal - amount);
}
function saleChargeLabel(s: ChargeFields & Pick<Sale, "payments">) {
  if (s.kokoPayChargePercent) return `${s.kokoPayChargePercent}% KokoPay`;
  return s.payments && s.payments.length > 1 ? "Card charge share" : `${s.cardChargePercent}% Card`;
}

// Local calendar date (YYYY-MM-DD) — toISOString() is UTC, which shows
// yesterday's date before 05:30 in Sri Lanka.
function localDateStr(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function todayStr() {
  return localDateStr(new Date());
}

// Bills defaults to the last 30 days instead of loading every invoice ever
// issued — total lifetime invoice count still shows via getSalesStats(),
// and picking an earlier date range (or Clear, for the full history) fetches
// exactly that range instead of scanning everything up front.
function daysAgoStr(n: number) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return localDateStr(d);
}

export default function BillsPage() {
  const { user, userDisplayName, can } = useAuth();
  const canView = can("bills.view");
  const [sales, setSales] = useState<Sale[]>([]);
  const [totalInvoices, setTotalInvoices] = useState(0);
  const [search, setSearch] = useState("");
  const [fromDate, setFromDate] = useState(daysAgoStr(30));
  const [toDate, setToDate] = useState(todayStr());
  const [viewSale, setViewSale] = useState<Sale | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const printRef = useRef<HTMLDivElement>(null);
  const handlePrint = useReactToPrint({ content: () => printRef.current });
  const [downloadingBill, setDownloadingBill] = useState(false);

  const [confirmingEmailBill, setConfirmingEmailBill] = useState(false);
  const [sendingBillEmail, setSendingBillEmail] = useState(false);
  const [billEmailNotice, setBillEmailNotice] = useState("");

  const [editingBill, setEditingBill] = useState(false);
  const [billEditForm, setBillEditForm] = useState({ customerName: "", customerPhone: "", customerEmail: "", note: "", paymentMethod: "cash" as SalePaymentMethod });
  const [savingBillEdit, setSavingBillEdit] = useState(false);
  const [billInvoiceNo, setBillInvoiceNo] = useState("");
  const [billEditError, setBillEditError] = useState("");

  // Credit sales: every unpaid credit bill (any date), the list filter, and
  // the "record payment" form in the bill modal.
  const [openCredit, setOpenCredit] = useState<Sale[]>([]);
  const [creditFilter, setCreditFilter] = useState<CreditFilter>("all");
  const [methodFilter, setMethodFilter] = useState<MethodFilter>("all");
  const [payForm, setPayForm] = useState<{ amount: string; method: SalePaymentMethod; note: string } | null>(null);
  const [savingPayment, setSavingPayment] = useState(false);
  const [payError, setPayError] = useState("");
  const [myShift, setMyShift] = useState<{ id: string; shiftNo: string } | null>(null);
  const canTakePayment = can("sales.view") || can("bills.edit");

  const handleDownloadBill = async () => {
    if (!printRef.current || downloadingBill) return;
    setDownloadingBill(true);
    try {
      await downloadElementAsPdf(printRef.current, `${viewSale?.invoiceNo || "invoice"}.pdf`);
    } finally {
      setDownloadingBill(false);
    }
  };

  const handleSendBillEmail = async () => {
    if (!printRef.current || !viewSale?.customerEmail || sendingBillEmail) return;
    setSendingBillEmail(true);
    setBillEmailNotice("");
    try {
      const [pdfBase64, idToken] = await Promise.all([
        getElementPdfBase64(printRef.current),
        user!.getIdToken(),
      ]);
      const res = await fetch("/api/bills/send-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idToken,
          saleId: viewSale.id,
          pdfBase64,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send email");
      setBillEmailNotice(`Emailed ${viewSale.customerEmail}.`);
    } catch (err: any) {
      setBillEmailNotice(err?.message || "Failed to send email.");
    } finally {
      setSendingBillEmail(false);
      setConfirmingEmailBill(false);
    }
  };

  const canEditBills = can("bills.edit");
  // Cost / profit on the bill view and Bills summary — its own permission,
  // Admin / Super Admin by default, grantable per user from Settings > Team.
  const canViewCost = can("bills.viewProfit");
  const canCancelBills = can("bills.cancel");

  const loadSales = () => {
    const from = fromDate ? new Date(`${fromDate}T00:00:00`) : undefined;
    const to = toDate ? new Date(`${toDate}T23:59:59.999`) : undefined;
    return getSales({ fromDate: from, toDate: to }).then((s) => { setSales(s as Sale[]); setLoading(false); });
  };

  useEffect(() => {
    setLoading(true);
    loadSales();
  }, [fromDate, toDate]);

  const loadOpenCredit = () =>
    getOpenCreditSales().then((s) => setOpenCredit(s as Sale[])).catch((err) => console.error("Failed to load credit bills:", err));

  useEffect(() => {
    getSalesStats().then((s) => setTotalInvoices(s.totalSalesCount));
    loadOpenCredit();
  }, []);

  useEffect(() => {
    if (!user) return;
    getCurrentOpenShift(user.uid)
      .then((sh: any) => setMyShift(sh ? { id: sh.id, shiftNo: sh.shiftNo } : null))
      .catch(() => setMyShift(null));
  }, [user]);

  useEffect(() => {
    setPage(1);
  }, [search, fromDate, toDate, creditFilter, methodFilter]);

  // Product cost per loaded bill, for the Cost / Profit summary. Re-fetched
  // whenever the bill lists reload (date change, edit, payment, reversal) so
  // edited bills never show a stale cost.
  const [itemCostBySale, setItemCostBySale] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!canViewCost) return;
    const ids = Array.from(new Set([...sales, ...openCredit].filter((s) => s.status !== "cancelled").map((s) => s.id)));
    let cancelled = false;
    getSaleItemsForSales(ids)
      .then((items) => {
        if (cancelled) return;
        const map: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]));
        for (const it of items as any[]) map[it.saleId] += (Number(it.costPrice) || 0) * (Number(it.qty) || 0);
        setItemCostBySale(map);
      })
      .catch((err) => console.error("Failed to load bill costs:", err));
    return () => { cancelled = true; };
  }, [sales, openCredit, canViewCost]);

  const openSale = async (id: string) => {
    const full = await getSale(id);
    setViewSale(full as Sale | null);
    setConfirmingCancel(false);
    setCancelReason("");
    setCancelError("");
    setBillEmailNotice("");
    setEditingBill(false);
    setPayForm(null);
    setPayError("");
  };

  const openPayForm = () => {
    if (!viewSale) return;
    setPayForm({ amount: String(creditBalance(viewSale)), method: "cash", note: "" });
    setPayError("");
  };

  const handleRecordPayment = async () => {
    if (!viewSale || !payForm || savingPayment) return;
    setSavingPayment(true);
    setPayError("");
    try {
      await recordCreditPayment(
        viewSale.id,
        { amount: Number(payForm.amount), method: payForm.method, note: payForm.note },
        { uid: user!.uid, name: userDisplayName || user?.email || "Staff" },
        myShift
      );
      await Promise.all([loadSales(), loadOpenCredit()]);
      const refreshed = await getSale(viewSale.id);
      setViewSale(refreshed as Sale | null);
      setPayForm(null);
    } catch (err: any) {
      setPayError(err?.message || "Failed to record payment");
    } finally {
      setSavingPayment(false);
    }
  };

  const closeSale = () => {
    setViewSale(null);
    setConfirmingCancel(false);
    setCancelReason("");
    setCancelError("");
  };

  const openEditBill = () => {
    if (!viewSale) return;
    setBillEditForm({
      customerName: viewSale.customerName || "",
      customerPhone: viewSale.customerPhone || "",
      customerEmail: viewSale.customerEmail || "",
      note: viewSale.note || "",
      paymentMethod: viewSale.paymentMethod || "cash",
    });
    setBillInvoiceNo(viewSale.invoiceNo || "");
    setBillEditError("");
    setEditingBill(true);
  };

  const handleSaveBillEdit = async () => {
    if (!viewSale) return;
    const performedBy = { uid: user!.uid, name: userDisplayName || user?.email || "Admin" };
    const parsedNo = parseInvoiceNo(billInvoiceNo);
    if (!parsedNo) {
      setBillEditError("Enter a valid invoice number, e.g. INV-00001 or 1.");
      return;
    }
    setSavingBillEdit(true);
    setBillEditError("");
    try {
      if (parsedNo.invoiceNo !== viewSale.invoiceNo) {
        await adminRenumberSale(viewSale.id, parsedNo.invoiceNo, performedBy);
      }
      await adminUpdateSale(viewSale.id, billEditForm, performedBy);
      await loadSales();
      const refreshed = await getSale(viewSale.id);
      setViewSale(refreshed as Sale | null);
      setEditingBill(false);
    } catch (err: any) {
      setBillEditError(err?.message || "Failed to save bill");
    } finally {
      setSavingBillEdit(false);
    }
  };

  const handleCancelSale = async () => {
    if (!viewSale || !cancelReason.trim()) return;
    setCancelling(true);
    setCancelError("");
    try {
      await cancelSale(
        viewSale.id,
        { uid: user!.uid, name: userDisplayName || user?.email || "Admin" },
        cancelReason.trim()
      );
      await Promise.all([loadSales(), loadOpenCredit()]);
      const refreshed = await getSale(viewSale.id);
      setViewSale(refreshed as Sale | null);
      setConfirmingCancel(false);
      setCancelReason("");
    } catch (err: any) {
      setCancelError(err?.message || "Failed to cancel bill");
    } finally {
      setCancelling(false);
    }
  };

  // Date range is already applied server-side in loadSales(), so this only
  // needs to filter the (bounded) loaded set by the search text. The
  // "outstanding"/"overdue" credit filters ignore the date range — an old
  // unpaid credit bill must never drop out of sight just because it's old.
  const source = creditFilter === "outstanding" || creditFilter === "overdue" ? openCredit : sales;
  // Everything except the payment-method filter — the per-method totals use
  // this so every method's figure stays visible while one method is picked.
  const beforeMethod = source
    .filter((s) =>
      creditFilter === "credit" ? s.isCredit && !isAdvanceSale(s)
        : creditFilter === "advance" ? isAdvanceSale(s)
        : creditFilter === "overdue" ? isCreditOverdue(s)
        : true
    )
    .filter((s) => {
      const q = search.trim().toLowerCase();
      if (!q) return true;
      const qDigits = q.replace(/\D/g, "");
      return (
        s.invoiceNo?.toLowerCase().includes(q) ||
        s.customerName?.toLowerCase().includes(q) ||
        s.customerPhone?.toLowerCase().includes(q) ||
        (qDigits.length >= 3 && !!s.customerPhone && s.customerPhone.replace(/\D/g, "").includes(qDigits))
      );
    });
  const filtered = beforeMethod
    .filter((s) => methodFilter === "all" || saleMethodAmount(s, methodFilter) > 0)
    .sort((a, b) => {
      if (creditFilter !== "outstanding" && creditFilter !== "overdue") return 0;
      const da = a.creditDueDate?.toDate ? a.creditDueDate.toDate().getTime() : 0;
      const db = b.creditDueDate?.toDate ? b.creditDueDate.toDate().getTime() : 0;
      return da - db;
    });
  // Cost / profit for the listed bills (cost-permitted users only). Product
  // cost lives in each sale's saleItems, so those are fetched for the loaded
  // bills and cached by sale id; paid service cost comes off the sale doc.
  const saleCost = (s: Sale) =>
    (itemCostBySale[s.id] || 0) +
    ((s as any).services || []).reduce((t: number, sv: any) => t + (sv.chargeType === "free" ? 0 : Number(sv.costPrice) || 0), 0);
  const listedCost = filtered.filter((s) => s.status !== "cancelled").reduce((t, s) => t + saleCost(s), 0);
  const listedRevenue = filtered.filter((s) => s.status !== "cancelled").reduce((t, s) => t + (s.totalAmount || 0), 0);
  const listedProfit = listedRevenue - listedCost;
  const listedMargin = listedRevenue > 0 ? (listedProfit / listedRevenue) * 100 : 0;
  const costPending = filtered.some((s) => s.status !== "cancelled" && !(s.id in itemCostBySale));

  const outstandingTotal = openCredit.reduce((sum, s) => sum + creditBalance(s), 0);
  const overdueBills = openCredit.filter((s) => isCreditOverdue(s));

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const paginated = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  // With a method picked, the header total is the money taken through that
  // method (a Cash + Card split bill only counts its cash leg under Cash).
  const filteredTotal = filtered
    .filter((s) => s.status !== "cancelled")
    .reduce((sum, s) => sum + (methodFilter === "all" ? s.totalAmount || 0 : saleMethodAmount(s, methodFilter)), 0);

  // Per-method totals for the bills currently listed (same date range,
  // search and Bills tab), so each method's takings show side by side.
  const listedActive = filtered.filter((s) => s.status !== "cancelled");
  const beforeMethodActive = beforeMethod.filter((s) => s.status !== "cancelled");
  const methodTotals = METHOD_FILTERS.filter(([k]) => k !== "all").map(([key, label]) => ({
    key: key as SalePaymentMethod | "advance",
    label: key === "credit" ? "On credit" : key === "advance" ? "On advance" : label,
    amount: beforeMethodActive.reduce((t, s) => t + saleMethodAmount(s, key as SalePaymentMethod | "advance"), 0),
  }));

  const isToday = fromDate === todayStr() && toDate === todayStr();
  const isYesterday = fromDate === daysAgoStr(1) && toDate === daysAgoStr(1);
  const rangeLabel = isToday
    ? "Today"
    : isYesterday
      ? "Yesterday"
    : fromDate && toDate
      ? fromDate === toDate ? formatDay(new Date(`${fromDate}T00:00:00`)) : `${formatDay(new Date(`${fromDate}T00:00:00`))} – ${formatDay(new Date(`${toDate}T00:00:00`))}`
      : "All time";

  const formatDate = (ts: any) => {
    if (!ts) return "—";
    const d = ts.toDate ? ts.toDate() : new Date(ts);
    return d.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  };

  if (!canView) return <AccessRestricted message="You don't have permission to view Bills." />;

  return (
    <div className="p-4 sm:p-8">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 mb-6">
        <div>
          <h1 className="font-prata text-2xl text-ink">Bills</h1>
          <p className="text-zinc-500 text-sm mt-1">{totalInvoices} total invoices</p>
        </div>
      </div>

      {openCredit.length > 0 && (
        <button
          onClick={() => setCreditFilter(overdueBills.length > 0 ? "overdue" : "outstanding")}
          className={`w-full mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-left transition-colors ${
            overdueBills.length > 0 ? "border-red-200 bg-red-50 hover:bg-red-100" : "border-amber-200 bg-amber-50 hover:bg-amber-100"
          }`}
        >
          <div className="flex items-center gap-3">
            {overdueBills.length > 0 ? <AlertTriangle size={18} className="text-red-600" /> : <Clock size={18} className="text-amber-600" />}
            <div>
              <p className={`text-sm font-medium ${overdueBills.length > 0 ? "text-red-800" : "text-amber-800"}`}>
                Outstanding balances (credit / advance) — {openCredit.length} bill{openCredit.length > 1 ? "s" : ""} unpaid
                {overdueBills.length > 0 && <span className="text-red-600"> · {overdueBills.length} overdue</span>}
              </p>
              <p className="text-xs text-zinc-500">Tap to see who owes and when it's due</p>
            </div>
          </div>
          <p className={`font-poppins font-semibold text-lg ${overdueBills.length > 0 ? "text-red-700" : "text-amber-700"}`}>
            Rs. {outstandingTotal.toLocaleString()}
          </p>
        </button>
      )}

      <div className="nexora-card p-4 mb-4 space-y-4">
        {/* Search + dates */}
        <div className="flex flex-col lg:flex-row lg:items-center gap-3">
          <div className="relative flex-1 min-w-0">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
            <input
              className="nexora-input pl-9 w-full"
              placeholder="Search invoice no., customer or phone…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 sm:flex">
            <input
              type="date"
              aria-label="From date"
              className="nexora-input w-full min-w-0 sm:w-auto"
              value={fromDate}
              max={toDate || undefined}
              onChange={(e) => setFromDate(e.target.value)}
            />
            <span className="text-zinc-300 text-xs">to</span>
            <input
              type="date"
              aria-label="To date"
              className="nexora-input w-full min-w-0 sm:w-auto"
              value={toDate}
              min={fromDate || undefined}
              onChange={(e) => setToDate(e.target.value)}
            />
            </div>
            <div className="flex items-center gap-2">
            <div className="flex flex-1 sm:flex-none rounded-lg border border-zinc-200 p-0.5">
              {([
                ["Yesterday", isYesterday, () => { setFromDate(daysAgoStr(1)); setToDate(daysAgoStr(1)); }],
                ["Today", isToday, () => { setFromDate(todayStr()); setToDate(todayStr()); }],
              ] as [string, boolean, () => void][]).map(([label, active, onClick]) => (
                <button
                  key={label}
                  onClick={onClick}
                  className={`flex-1 sm:flex-none px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                    active ? "bg-black text-white" : "text-zinc-600 hover:bg-zinc-100"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {(fromDate || toDate) && (
              <button
                onClick={() => { setFromDate(""); setToDate(""); }}
                className="text-xs text-zinc-500 hover:text-ink px-2"
              >
                Clear
              </button>
            )}
            </div>
          </div>
        </div>

        {/* Chip filters */}
        <div className="border-t border-zinc-100 pt-4 space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2">
            <span className="sm:w-16 shrink-0 text-[11px] uppercase tracking-wider text-zinc-400">Bills</span>
            <div className="flex gap-2 overflow-x-auto sm:flex-wrap sm:overflow-visible -mx-4 px-4 sm:mx-0 sm:px-0 pb-1 sm:pb-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {([
              ["all", "All bills"],
              ["credit", "Credit sales"],
              ["advance", "Advance sales"],
              ["outstanding", `Unpaid balances${openCredit.length ? ` (${openCredit.length})` : ""}`],
              ["overdue", `Overdue${overdueBills.length ? ` (${overdueBills.length})` : ""}`],
            ] as [CreditFilter, string][]).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setCreditFilter(key)}
                className={`shrink-0 whitespace-nowrap px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  creditFilter === key
                    ? key === "overdue" ? "bg-red-600 text-white border-red-600"
                      : key === "all" ? "bg-black text-white border-black"
                      : key === "advance" ? "bg-violet-600 text-white border-violet-600"
                      : "bg-amber-500 text-white border-amber-500"
                    : "border-zinc-200 text-zinc-600 hover:border-zinc-400"
                }`}
              >
                {label}
              </button>
            ))}
            </div>
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2">
            <span className="sm:w-16 shrink-0 text-[11px] uppercase tracking-wider text-zinc-400">Payment</span>
            <div className="flex gap-2 overflow-x-auto sm:flex-wrap sm:overflow-visible -mx-4 px-4 sm:mx-0 sm:px-0 pb-1 sm:pb-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {METHOD_FILTERS.map(([key, label]) => (
              <button
                key={key}
                onClick={() => setMethodFilter(key)}
                className={`shrink-0 whitespace-nowrap inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  methodFilter === key
                    ? key === "all" ? "bg-black text-white border-black" : METHOD_TONE[key].active
                    : "border-zinc-200 text-zinc-600 hover:border-zinc-400"
                }`}
              >
                {key !== "all" && (
                  <span className={`h-1.5 w-1.5 rounded-full ${methodFilter === key ? "bg-white/80" : METHOD_TONE[key].dot}`} />
                )}
                {label}
              </button>
            ))}
            </div>
          </div>
        </div>
      </div>

      <div className="nexora-card mb-4 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-zinc-600">
            <span className="font-medium text-ink">
              {methodFilter === "all" ? "All payments" : SALE_PAYMENT_METHOD_LABEL[methodFilter]}
            </span>
            {" · "}{rangeLabel}{" · "}{listedActive.length} bills
          </p>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
            {canViewCost && (
              <>
                <div className="text-right">
                  <p className="text-[11px] uppercase tracking-wider text-zinc-500">Cost</p>
                  <p className="text-sm font-semibold text-zinc-700">{costPending ? "…" : `Rs. ${listedCost.toLocaleString()}`}</p>
                </div>
                <div className="text-right">
                  <p className="text-[11px] uppercase tracking-wider text-zinc-500">
                    Profit{!costPending && listedRevenue > 0 && <span className="normal-case tracking-normal"> · {listedMargin.toFixed(1)}%</span>}
                  </p>
                  <p className={`text-sm font-semibold ${costPending ? "text-zinc-400" : listedProfit < 0 ? "text-red-600" : "text-green-600"}`}>
                    {costPending ? "…" : `Rs. ${listedProfit.toLocaleString()}`}
                  </p>
                </div>
              </>
            )}
            <p className="font-poppins font-semibold text-xl text-ink">Rs. {filteredTotal.toLocaleString()}</p>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 mt-3 pt-3 border-t border-zinc-100">
          {methodTotals.map(({ key, label, amount }) => (
            <button
              key={key}
              onClick={() => setMethodFilter(methodFilter === key ? "all" : key)}
              className={`text-left rounded-lg border px-3 py-2 transition-colors ${
                methodFilter === key ? "border-zinc-400 bg-zinc-50" : "border-zinc-100 hover:border-zinc-300"
              }`}
            >
              <p className="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500">
                <span className={`h-1.5 w-1.5 rounded-full ${METHOD_TONE[key].dot}`} />
                {label}
              </p>
              <p className={`text-sm font-semibold mt-0.5 ${amount > 0 ? "text-ink" : "text-zinc-300"}`}>
                Rs. {amount.toLocaleString()}
              </p>
            </button>
          ))}
        </div>
      </div>

      <div className="nexora-card overflow-x-auto">
        <table className="w-full text-sm min-w-[700px]">
          <thead>
            <tr className="border-b border-zinc-100">
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Invoice</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Customer</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Date</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Payment</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Total</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Status</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-50">
            {loading ? (
              <tr><td colSpan={7} className="text-center py-10 text-zinc-400">Loading…</td></tr>
            ) : filtered.length === 0 ? (
              <tr><td colSpan={7} className="text-center py-10 text-zinc-400">No bills found</td></tr>
            ) : (
              paginated.map((sale) => {
                const overdue = isCreditOverdue(sale);
                const owing = sale.status !== "cancelled" && creditBalance(sale) > 0;
                // An advance bill with a balance still to collect is flagged red
                // so staff never miss it.
                const advanceOwing = owing && isAdvanceSale(sale);
                const rowTone = sale.status === "cancelled"
                  ? "opacity-50 hover:bg-zinc-50"
                  : overdue || advanceOwing
                    ? "bg-red-50 hover:bg-red-100 shadow-[inset_4px_0_0_#dc2626]"
                    : owing
                      ? "bg-amber-50 hover:bg-amber-100 shadow-[inset_3px_0_0_#f59e0b]"
                      : "hover:bg-zinc-50";
                return (
                <tr key={sale.id} className={`transition-colors ${rowTone}`}>
                  <td className="px-4 py-3 font-medium text-ink">
                    {sale.invoiceNo}
                    {advanceOwing && (
                      <span className="ml-2 inline-flex items-center rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">
                        Balance pending
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-zinc-600">{sale.customerName || "Walk-in"}</td>
                  <td className="px-4 py-3 text-zinc-500 text-xs">{formatDate(sale.createdAt)}</td>
                  <td className="px-4 py-3">
                    {(sale as any).payments?.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {(sale as any).payments.map((p: any, i: number) => (
                          <MethodBadge key={i} method={p.method}>{SALE_PAYMENT_METHOD_LABEL[p.method] || p.method}</MethodBadge>
                        ))}
                      </div>
                    ) : sale.isCredit ? (
                      <div>
                        {isAdvanceSale(sale)
                          ? <MethodBadge method="advance"><Clock size={10} /> Advance</MethodBadge>
                          : <MethodBadge method="credit"><Clock size={10} /> Credit</MethodBadge>}
                        {owing && (
                          <p className={`text-[11px] mt-1 ${overdue || advanceOwing ? "text-red-600 font-medium" : "text-amber-700"}`}>
                            {overdue ? "Overdue since" : isAdvanceSale(sale) ? "Balance by" : "Due"} {formatDay(sale.creditDueDate)}
                          </p>
                        )}
                      </div>
                    ) : (
                      <MethodBadge method={sale.paymentMethod}>{SALE_PAYMENT_METHOD_LABEL[sale.paymentMethod] || sale.paymentMethod}</MethodBadge>
                    )}
                  </td>
                  <td className="px-4 py-3 font-medium text-ink">
                    Rs. {sale.totalAmount?.toLocaleString()}
                    {advanceOwing && (
                      <p className="text-[11px] text-zinc-500">Advance Rs. {(sale.amountPaid || 0).toLocaleString()}</p>
                    )}
                    {owing && (
                      <p className={`text-[11px] font-semibold ${overdue || advanceOwing ? "text-red-600" : "text-amber-700"}`}>
                        Rs. {creditBalance(sale).toLocaleString()} {advanceOwing ? "balance" : "due"}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {sale.status === "cancelled" ? (
                      <span className="badge badge-danger">Cancelled</span>
                    ) : overdue ? (
                      <span className="badge badge-danger">overdue</span>
                    ) : advanceOwing ? (
                      <span className="badge bg-red-100 text-red-700">balance due</span>
                    ) : sale.isCredit && sale.paymentStatus !== "paid" ? (
                      <span className="badge bg-amber-100 text-amber-800">{sale.paymentStatus === "partial" ? "part paid" : "unpaid"}</span>
                    ) : (
                      <span className={`badge ${sale.paymentStatus === "paid" ? "badge-success" : sale.paymentStatus === "partial" ? "badge-warning" : "badge-danger"}`}>
                        {sale.paymentStatus}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <button onClick={() => openSale(sale.id)} className="nexora-btn nexora-btn-ghost py-1 px-2 text-xs">
                      <Eye size={12} /> View
                    </button>
                  </td>
                </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <Pagination page={page} totalPages={totalPages} totalItems={filtered.length} pageSize={PAGE_SIZE} onPageChange={setPage} />

      {/* Bill detail modal */}
      {viewSale && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl w-full max-w-2xl md:max-w-3xl lg:max-w-4xl xl:max-w-5xl max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-zinc-100 sticky top-0 bg-white">
              <div className="flex items-center justify-between">
                <h2 className="font-prata text-lg">{viewSale.invoiceNo}</h2>
                <button onClick={closeSale} className="text-zinc-400 hover:text-ink">
                  <X size={18} />
                </button>
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                <button onClick={handlePrint} className="nexora-btn nexora-btn-outline text-sm">
                  <Printer size={14} /> Print A4
                </button>
                <button onClick={handleDownloadBill} disabled={downloadingBill} className="nexora-btn nexora-btn-outline text-sm">
                  <Download size={14} /> {downloadingBill ? "Downloading…" : "Download"}
                </button>
                {viewSale.customerEmail && (
                  <button onClick={() => { setBillEmailNotice(""); setConfirmingEmailBill(true); }} className="nexora-btn nexora-btn-outline text-sm">
                    <Mail size={14} /> Send Mail
                  </button>
                )}
                {canEditBills && viewSale.status !== "cancelled" && !editingBill && (
                  <button onClick={openEditBill} className="nexora-btn nexora-btn-outline text-sm">
                    <Pencil size={14} /> Edit Bill
                  </button>
                )}
                {canCancelBills && viewSale.status !== "cancelled" && (
                  <button
                    onClick={() => setConfirmingCancel(true)}
                    className="nexora-btn nexora-btn-outline text-sm text-red-600 border-red-200 hover:bg-red-50"
                  >
                    <Ban size={14} /> Reverse Bill
                  </button>
                )}
              </div>
            </div>

            {editingBill && (
              <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-zinc-50 border border-zinc-200 space-y-2">
                <div>
                  <label className="text-xs text-zinc-500 block mb-1">Invoice number</label>
                  <input className="nexora-input text-sm w-full sm:w-1/2" placeholder="INV-00001" value={billInvoiceNo} onChange={(e) => setBillInvoiceNo(e.target.value)} />
                  {(() => {
                    const p = parseInvoiceNo(billInvoiceNo);
                    if (!p || p.invoiceNo === viewSale?.invoiceNo) return null;
                    return (
                      <p className="text-xs text-amber-700 mt-1">
                        This bill becomes {p.invoiceNo}. The next new bill will be {`INV-${String(p.seq + 1).padStart(5, "0")}`} (numbers already in use are skipped).
                      </p>
                    );
                  })()}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input className="nexora-input text-sm" placeholder="Customer name" value={billEditForm.customerName} onChange={(e) => setBillEditForm({ ...billEditForm, customerName: e.target.value })} />
                  <input className="nexora-input text-sm" placeholder="Customer phone" value={billEditForm.customerPhone} onChange={(e) => setBillEditForm({ ...billEditForm, customerPhone: e.target.value })} />
                  <input className="nexora-input text-sm" placeholder="Customer email" value={billEditForm.customerEmail} onChange={(e) => setBillEditForm({ ...billEditForm, customerEmail: e.target.value })} />
                  {viewSale?.isCredit ? (
                    <div className="nexora-input text-sm bg-zinc-100 text-zinc-500 flex items-center">
                      {isAdvanceSale(viewSale) ? "Advance sale" : "Credit sale"} — use Record payment to settle
                    </div>
                  ) : (viewSale as any)?.payments?.length > 0 ? (
                    <div className="nexora-input text-sm bg-zinc-100 text-zinc-500 flex items-center">
                      Split payment — {(viewSale as any).payments.map((p: any) => `${SALE_PAYMENT_METHOD_LABEL[p.method] || p.method} Rs. ${p.amount?.toLocaleString()}`).join(" + ")}
                    </div>
                  ) : (
                    <select className="nexora-input text-sm" value={billEditForm.paymentMethod} onChange={(e) => setBillEditForm({ ...billEditForm, paymentMethod: e.target.value as SalePaymentMethod })}>
                      {SALE_PAYMENT_METHODS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  )}
                </div>
                <textarea className="nexora-input text-sm w-full" rows={2} placeholder="Note" value={billEditForm.note} onChange={(e) => setBillEditForm({ ...billEditForm, note: e.target.value })} />
                {billEditError && <p className="text-xs text-red-600">{billEditError}</p>}
                <div className="flex gap-2">
                  <button onClick={handleSaveBillEdit} disabled={savingBillEdit} className="nexora-btn nexora-btn-primary text-xs py-1.5 disabled:opacity-60">
                    {savingBillEdit ? "Saving…" : "Save"}
                  </button>
                  <button onClick={() => setEditingBill(false)} className="nexora-btn nexora-btn-outline text-xs py-1.5">Cancel</button>
                </div>
              </div>
            )}

            {billEmailNotice && (
              <div className="mx-6 mt-4 px-4 py-2.5 rounded-lg bg-zinc-50 border border-zinc-200 text-sm text-zinc-600 flex items-center justify-between">
                <span>{billEmailNotice}</span>
                <button onClick={() => setBillEmailNotice("")} className="text-zinc-400 hover:text-ink"><X size={14} /></button>
              </div>
            )}

            {viewSale.status === "cancelled" && (
              <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-red-50 border border-red-100 text-sm text-red-700">
                <p className="font-medium">This bill has been reversed.</p>
                <p className="text-xs text-red-500 mt-0.5">
                  By {viewSale.cancelledByName || "—"} on {formatDate(viewSale.cancelledAt)}
                  {viewSale.cancelReason ? ` — ${viewSale.cancelReason}` : ""}
                </p>
              </div>
            )}

            {confirmingCancel && (
              <div className="mx-6 mt-4 px-4 py-3 rounded-lg bg-amber-50 border border-amber-200 text-sm">
                <p className="font-medium text-amber-800 mb-2">
                  Reversing this bill restores the sold quantities back to stock and cancels any warranty/loyalty points it created. This cannot be undone. Are you sure?
                </p>
                <textarea
                  className="nexora-input w-full text-sm mb-2"
                  rows={2}
                  placeholder="Reason for reversing this bill (required)…"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                />
                {cancelError && <p className="text-xs text-red-600 mb-2">{cancelError}</p>}
                <div className="flex gap-2">
                  <button
                    onClick={handleCancelSale}
                    disabled={!cancelReason.trim() || cancelling}
                    className="nexora-btn nexora-btn-danger text-sm disabled:opacity-50"
                  >
                    {cancelling ? "Reversing…" : "Confirm Reverse"}
                  </button>
                  <button
                    onClick={() => { setConfirmingCancel(false); setCancelReason(""); setCancelError(""); }}
                    className="nexora-btn nexora-btn-ghost text-sm"
                    disabled={cancelling}
                  >
                    Back
                  </button>
                </div>
              </div>
            )}

            {viewSale.isCredit && (() => {
              const balance = creditBalance(viewSale);
              const overdue = isCreditOverdue(viewSale);
              const cancelled = viewSale.status === "cancelled";
              return (
                <div className={`mx-6 mt-4 rounded-lg border px-4 py-3 ${overdue ? "bg-red-50 border-red-200" : balance > 0 ? "bg-amber-50 border-amber-200" : "bg-green-50 border-green-200"}`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className={`text-sm font-semibold flex items-center gap-1.5 ${overdue ? "text-red-700" : balance > 0 ? "text-amber-800" : "text-green-700"}`}>
                        {overdue ? <AlertTriangle size={14} /> : <Clock size={14} />}
                        {(() => { const k = isAdvanceSale(viewSale) ? "Advance sale" : "Credit sale"; return balance > 0 ? (overdue ? `${k} — OVERDUE` : `${k} — balance pending`) : `${k} — fully settled`; })()}
                      </p>
                      <p className="text-xs text-zinc-600 mt-0.5">
                        {isAdvanceSale(viewSale) ? "Balance by" : "Due"} {formatDay(viewSale.creditDueDate)}
                        {viewSale.settledAt && ` · Settled ${formatDay(viewSale.settledAt)}`}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-zinc-500">Paid Rs. {(viewSale.amountPaid || 0).toLocaleString()} of Rs. {viewSale.totalAmount?.toLocaleString()}</p>
                      <p className={`text-lg font-semibold ${overdue ? "text-red-700" : balance > 0 ? "text-amber-700" : "text-green-700"}`}>
                        Rs. {balance.toLocaleString()} <span className="text-xs font-normal">due</span>
                      </p>
                    </div>
                  </div>

                  {(viewSale.creditPayments?.length ?? 0) > 0 && (
                    <div className="mt-3 border-t border-black/5 pt-2 space-y-1">
                      <p className="text-[11px] uppercase tracking-wider text-zinc-500">Payments received</p>
                      {viewSale.creditPayments!.map((p, i) => (
                        <div key={i} className="flex justify-between text-xs text-zinc-700">
                          <span>
                            {formatDate(p.paidAt)} · {SALE_PAYMENT_METHOD_LABEL[p.method] || p.method} · {p.receivedByName}
                            {p.note ? ` — ${p.note}` : ""}
                          </span>
                          <span className="font-medium">Rs. {p.amount.toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {!cancelled && balance > 0 && canTakePayment && !payForm && (
                    <button onClick={openPayForm} className="nexora-btn nexora-btn-primary text-xs py-1.5 mt-3">
                      Record payment
                    </button>
                  )}

                  {!cancelled && payForm && (
                    <div className="mt-3 space-y-2 border-t border-black/5 pt-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="number"
                          min={0}
                          max={balance}
                          className="nexora-input text-sm bg-white"
                          placeholder="Amount"
                          value={payForm.amount}
                          onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })}
                        />
                        <select
                          className="nexora-input text-sm bg-white"
                          value={payForm.method}
                          onChange={(e) => setPayForm({ ...payForm, method: e.target.value as SalePaymentMethod })}
                        >
                          {CREDIT_SETTLE_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                        </select>
                        <input
                          className="nexora-input text-sm bg-white"
                          placeholder="Note (optional)"
                          value={payForm.note}
                          onChange={(e) => setPayForm({ ...payForm, note: e.target.value })}
                        />
                      </div>
                      <p className="text-[11px] text-zinc-500">
                        {myShift
                          ? `Added to your shift ${myShift.shiftNo} takings.`
                          : "You have no open shift — this payment won't be counted in any cash drawer."}
                        {Number(payForm.amount) > 0 && Number(payForm.amount) < balance && ` Rs. ${(balance - Number(payForm.amount)).toLocaleString()} will still be due.`}
                      </p>
                      {payError && <p className="text-xs text-red-600">{payError}</p>}
                      <div className="flex gap-2">
                        <button
                          onClick={handleRecordPayment}
                          disabled={savingPayment || !(Number(payForm.amount) > 0) || Number(payForm.amount) > balance}
                          className="nexora-btn nexora-btn-primary text-xs py-1.5 disabled:opacity-60"
                        >
                          {savingPayment ? "Saving…" : `Receive Rs. ${(Number(payForm.amount) || 0).toLocaleString()}`}
                        </button>
                        <button onClick={() => { setPayForm(null); setPayError(""); }} className="nexora-btn nexora-btn-outline text-xs py-1.5">Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="px-6 py-4">
              {/* Summary */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
                <div className="min-w-0">
                  <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Customer</p>
                  <p className="text-sm font-medium truncate">{viewSale.customerName || "Walk-in"}</p>
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Cashier</p>
                  <p className="text-sm font-medium break-all">{viewSale.cashierName?.includes("@") ? "Cashier" : viewSale.cashierName}</p>
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Payment</p>
                  {(viewSale as any).payments?.length > 0 ? (
                    <div className="space-y-0.5">
                      {(viewSale as any).payments.map((p: any, i: number) => (
                        <p key={i} className="text-sm font-medium">
                          {SALE_PAYMENT_METHOD_LABEL[p.method] || p.method} <span className="text-zinc-400 font-normal">Rs. {p.amount?.toLocaleString()}</span>
                        </p>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm font-medium">
                      {SALE_PAYMENT_METHOD_LABEL[viewSale.paymentMethod] || viewSale.paymentMethod}
                      {saleChargePercent(viewSale) > 0 && ` (${saleChargePercent(viewSale)}% surcharge)`}
                      {saleBillCharges(viewSale).map(c => ` (${c.percent ? `${c.percent}% ` : ""}${c.label.toLowerCase()})`).join("")}
                    </p>
                  )}
                </div>
                {(viewSale as any).jobNo && (
                  <div className="min-w-0">
                    <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Job</p>
                    <p className="text-sm font-medium">{(viewSale as any).jobNo}</p>
                  </div>
                )}
              </div>

              {/* Items */}
              <div className="overflow-x-auto">
              <table className={`w-full text-sm mb-4 ${canViewCost ? "min-w-[640px]" : "min-w-[480px]"}`}>
                <thead>
                  <tr className="border-b border-zinc-100">
                    <th className="text-left py-2 text-xs text-zinc-500 font-medium">Item</th>
                    <th className="text-center py-2 text-xs text-zinc-500 font-medium">Qty</th>
                    <th className="text-right py-2 text-xs text-zinc-500 font-medium">Price</th>
                    <th className="text-right py-2 text-xs text-zinc-500 font-medium">Total</th>
                    {canViewCost && <th className="text-right py-2 pl-3 text-xs text-zinc-500 font-medium">Cost</th>}
                    {canViewCost && <th className="text-right py-2 pl-3 text-xs text-zinc-500 font-medium">Profit</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-50">
                  {viewSale.items?.map((item: any, i: number) => {
                    const chargeMult = saleChargeMultiplier(viewSale);
                    const basePrice = chargeMult > 1 ? Math.round(item.unitPrice / chargeMult) : null;
                    return (
                    <tr key={i}>
                      <td className="py-2.5">
                        <p className="font-medium text-ink">{item.productName}</p>
                        <p className="text-xs text-zinc-400">{item.sku}</p>
                        {basePrice != null && (
                          <p className="text-xs text-amber-600 mt-0.5">
                            Rs. {basePrice.toLocaleString()} base + {saleChargeLabel(viewSale)} = Rs. {item.unitPrice.toLocaleString()}/unit
                          </p>
                        )}
                      </td>
                      <td className="py-2.5 text-center">{item.qty}</td>
                      <td className="py-2.5 text-right">Rs. {item.unitPrice?.toLocaleString()}</td>
                      <td className="py-2.5 text-right font-medium">Rs. {item.lineTotal?.toLocaleString()}</td>
                      {canViewCost && (() => {
                        const cost = (Number(item.costPrice) || 0) * (Number(item.qty) || 0);
                        const profit = (Number(item.lineTotal) || 0) - cost;
                        return (
                          <>
                            <td className="py-2.5 pl-3 text-right text-zinc-500">Rs. {cost.toLocaleString()}</td>
                            <td className={`py-2.5 pl-3 text-right font-medium ${profit < 0 ? "text-red-600" : "text-green-600"}`}>Rs. {profit.toLocaleString()}</td>
                          </>
                        );
                      })()}
                    </tr>
                    );
                  })}
                  {(viewSale as any).services?.map((s: any, i: number) => {
                    const chargeMult = saleChargeMultiplier(viewSale);
                    const baseServicePrice = s.chargeType === "paid" && chargeMult > 1 ? Math.round(Number(s.price) / chargeMult) : null;
                    return (
                    <tr key={`svc-${i}`}>
                      <td className="py-2.5">
                        <p className="font-medium text-ink">{s.name}</p>
                        <p className="text-xs text-zinc-400">
                          Service{(viewSale as any).jobNo && !s.serviceId ? ` · ${(viewSale as any).jobNo}` : ""}
                          {s.chargeType === "free" && s.freeReason ? ` · Free — ${s.freeReason}` : ""}
                        </p>
                        {s.fields?.length > 0 && (
                          <p className="text-xs text-zinc-500 mt-0.5">{s.fields.map((f: any) => `${f.label}: ${f.value}`).join(" · ")}</p>
                        )}
                        {baseServicePrice != null && (
                          <p className="text-xs text-amber-600 mt-0.5">
                            Rs. {baseServicePrice.toLocaleString()} base + {saleChargeLabel(viewSale)} = Rs. {Number(s.price).toLocaleString()}
                          </p>
                        )}
                      </td>
                      <td className="py-2.5 text-center">1</td>
                      <td className="py-2.5 text-right">{s.chargeType === "free" ? "—" : `Rs. ${Number(s.price).toLocaleString()}`}</td>
                      <td className={`py-2.5 text-right font-medium ${s.chargeType === "free" ? "text-green-600" : ""}`}>
                        {s.chargeType === "free" ? "Free" : `Rs. ${Number(s.price).toLocaleString()}`}
                      </td>
                      {canViewCost && (() => {
                        // Free services carry no cost in the profit reports.
                        const paid = s.chargeType !== "free";
                        const cost = paid ? Number(s.costPrice) || 0 : 0;
                        const profit = paid ? (Number(s.price) || 0) - cost : 0;
                        return (
                          <>
                            <td className="py-2.5 pl-3 text-right text-zinc-500">{paid ? `Rs. ${cost.toLocaleString()}` : "—"}</td>
                            <td className={`py-2.5 pl-3 text-right font-medium ${profit < 0 ? "text-red-600" : "text-green-600"}`}>{paid ? `Rs. ${profit.toLocaleString()}` : "—"}</td>
                          </>
                        );
                      })()}
                    </tr>
                    );
                  })}
                </tbody>
              </table>
              </div>

              {/* Totals */}
              <div className="border-t border-zinc-100 pt-4 space-y-1.5">
                <div className="flex justify-between text-sm text-zinc-500">
                  <span>Subtotal</span><span>Rs. {viewSale.subtotal?.toLocaleString()}</span>
                </div>
                {viewSale.discountAmount > 0 && (
                  <div className="flex justify-between text-sm text-red-500">
                    <span>Discount</span><span>- Rs. {viewSale.discountAmount?.toLocaleString()}</span>
                  </div>
                )}
                {(viewSale.pointsRedeemed ?? 0) > 0 && (
                  <div className="flex justify-between text-sm text-violet-600">
                    <span>Points Redeemed ({viewSale.pointsRedeemed} pts)</span>
                    <span>- Rs. {viewSale.pointsRedeemed?.toLocaleString()}</span>
                  </div>
                )}
                {saleBillCharges(viewSale).map(c => (
                  <div key={c.method} className="flex justify-between text-sm text-zinc-500">
                    <span>{c.label}{c.percent ? ` (${c.percent}%)` : ""}</span>
                    <span>+ Rs. {c.amount.toLocaleString()}</span>
                  </div>
                ))}
                <div className="flex justify-between font-prata text-lg border-t border-zinc-100 pt-2 mt-2">
                  <span>Total</span><span>Rs. {viewSale.totalAmount?.toLocaleString()}</span>
                </div>
                {canViewCost && (() => {
                  // Matches the Dashboard: profit = bill total − (item FIFO cost + paid service cost),
                  // so discounts and redeemed points come out of the profit too.
                  const itemsCost = (viewSale.items || []).reduce((t: number, it: any) => t + (Number(it.costPrice) || 0) * (Number(it.qty) || 0), 0);
                  const servicesCost = ((viewSale as any).services || []).reduce((t: number, s: any) => t + (s.chargeType === "free" ? 0 : Number(s.costPrice) || 0), 0);
                  const totalCost = itemsCost + servicesCost;
                  // Bank/KokoPay charges go to the provider, not the shop — keep them out of profit.
                  const total = (Number(viewSale.totalAmount) || 0) - saleBillChargesTotal(viewSale);
                  const profit = total - totalCost;
                  const margin = total > 0 ? (profit / total) * 100 : 0;
                  return (
                    <div className="mt-3 rounded-lg border border-zinc-100 bg-zinc-50 px-4 py-3 space-y-1.5">
                      <p className="text-[11px] text-zinc-400 uppercase tracking-wider">Staff only — not on the customer&apos;s bill</p>
                      <div className="flex justify-between text-sm text-zinc-600">
                        <span>Total Cost</span><span>Rs. {totalCost.toLocaleString()}</span>
                      </div>
                      <div className={`flex justify-between text-sm font-semibold ${profit < 0 ? "text-red-600" : "text-green-600"}`}>
                        <span>Profit{total > 0 && <span className="font-normal text-zinc-500"> ({margin.toFixed(1)}% margin)</span>}</span>
                        <span>Rs. {profit.toLocaleString()}</span>
                      </div>
                    </div>
                  );
                })()}
                {saleChargeAmount(viewSale) > 0 && (
                  <p className="text-xs text-zinc-400 pt-1">
                    Staff note: item prices above already include a {saleChargePercent(viewSale)}% {viewSale.kokoPayChargePercent ? "KokoPay" : "Card"} surcharge{viewSale.cardChargePercent && viewSale.payments && viewSale.payments.length > 1 ? " on the card portion" : ""} (Rs. {saleChargeAmount(viewSale).toLocaleString()}) — not a separate charge on the customer's bill.
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Off-screen print/PDF area (kept out of view but still rendered so html2canvas can capture it) */}
      <div style={{ position: "fixed", top: 0, left: "-10000px", zIndex: -1 }}>
        <div ref={printRef}>
          {viewSale && <BillPrint sale={viewSale} />}
        </div>
      </div>

      <ConfirmDialog
        open={confirmingEmailBill}
        title="Email the receipt?"
        message={`Send this bill by email to ${viewSale?.customerEmail} with the PDF invoice attached?`}
        confirmText="Send Email"
        loadingText="Sending…"
        cancelText="Cancel"
        danger={false}
        loading={sendingBillEmail}
        onConfirm={handleSendBillEmail}
        onCancel={() => setConfirmingEmailBill(false)}
      />
    </div>
  );
}
