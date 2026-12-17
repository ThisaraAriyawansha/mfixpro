export interface Brand {
  id: string;
  name: string;
  description?: string;
  createdAt?: any;
}

// A custom input a service collects, e.g. "Model Number" (text) or
// "Charger received" (checkbox — a plain yes/no tick).
export type ServiceFieldType = "text" | "number" | "textarea" | "checkbox" | "select" | "date";

export interface ServiceField {
  id: string;
  label: string;
  type: ServiceFieldType;
  required: boolean;
  placeholder?: string;
  /** Choices for a "select" field. */
  options?: string[];
}

export interface Service {
  id: string;
  name: string;
  /** Selling price charged to the customer. */
  defaultPrice: number;
  /** Internal cost to the shop — only shown to users with services.viewCost. */
  costPrice?: number;
  description?: string;
  customFields: ServiceField[];
  active: boolean;
  createdAt?: any;
  updatedAt?: any;
}

export interface MainCategory {
  id: string;
  name: string;
  description?: string;
  createdAt?: any;
}

export interface SubCategory {
  id: string;
  name: string;
  mainCategoryId: string;
  mainCategoryName?: string;
  description?: string;
  createdAt?: any;
}

export type StockLocation = "stores" | "showroom";

// Where a batch/unit physically sits. "damaged" is a holding pool for
// customer-returned faulty items — never sellable or transferable (every
// sale/transfer/stock-out picks batches by exact location match), and not
// counted in totalStock. Its only way out is a Supplier Return.
export type InventoryLocation = StockLocation | "damaged";

export interface ProductBatch {
  id: string;
  costPrice: number;
  sellingPrice?: number;
  totalQty: number;
  remainingQty: number;
  status: "active" | "depleted";
  receivedAt?: any;
  note?: string;
  location: InventoryLocation;
  sourceBatchId?: string | null;
}

export interface Product {
  id: string;
  name: string;
  brandId: string;
  brandName?: string;
  mainCategoryId: string;
  mainCategoryName?: string;
  subCategoryId: string;
  subCategoryName?: string;
  sku: string;
  barcode?: string;
  sellingPrice: number;
  /** Optional floor for the net per-unit price at POS (after discounts).
   *  Users without `sales.sellBelowMinPrice` can't checkout below it;
   *  those with it get a warning and may override. Absent = no limit. */
  minSellingPrice?: number;
  totalStock: number;
  storesStock: number;
  showroomStock: number;
  /** Faulty customer returns waiting to go back to the supplier. Not part of totalStock. */
  damagedStock?: number;
  lowStockAlert: number;
  description?: string;
  warrantyMonths?: number;
  trackSerial?: boolean;
  active: boolean;
  lowStockAlerted?: boolean;
  createdAt?: any;
}

export interface ProductUnit {
  id: string;
  serialNumber: string;
  batchId: string;
  costPrice: number;
  status: "in_stock" | "sold" | "issued" | "returned_supplier";
  location: InventoryLocation;
  saleId?: string | null;
  soldAt?: any;
  stockOutId?: string | null;
  issuedAt?: any;
  createdAt?: any;
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  phone2?: string;
  email?: string;
  address?: string;
  loyaltyPoints: number;
  createdAt?: any;
}

export interface ShopSettings {
  name: string;
  phone: string;
  email?: string;
  address?: string;
  notifyEmails?: string[];
  updatedAt?: any;
}

export type SupplierPaymentStatus = "paid" | "partial" | "outstanding";

export interface Supplier {
  id: string;
  name: string;
  phone: string;
  email?: string;
  address?: string;
  totalPayable: number;
  amountPaid: number;
  balance: number;
  paymentStatus: SupplierPaymentStatus;
  lastPaymentAt?: any;
  lastStatementSentAt?: any;
  createdAt?: any;
}

export type SupplierPaymentMethod = "cash" | "bank_transfer" | "cheque" | "other";

export interface SupplierPayment {
  id: string;
  paymentNo: string;
  supplierId: string;
  supplierName: string;
  amount: number;
  method: SupplierPaymentMethod;
  reference?: string;
  note?: string;
  balanceBefore: number;
  balanceAfter: number;
  paidById: string;
  paidByName: string;
  createdAt?: any;
}

export interface SaleItemUnit {
  unitId: string;
  serialNumber: string;
  batchId: string;
}

export interface SaleItem {
  productId: string;
  productName: string;
  sku: string;
  batchId?: string | null;
  qty: number;
  unitPrice: number;
  costPrice: number;
  discount: number;
  lineTotal: number;
  warrantyMonths?: number;
  /** Sale-specific warranty terms typed at the POS (e.g. "Replacement only"). */
  warrantyNote?: string;
  units?: SaleItemUnit[];
  batchAllocations?: { batchId: string; qty: number }[];
}

export type SaleStatus = "cancelled";

// "credit" marks a sale the customer takes now and pays for later. It never
// moves money by itself, so it's left out of SALE_PAYMENT_METHODS (the
// methods money can actually be taken / refunded with) — the cash/card/
// transfer actually received against a credit bill is in `creditPayments`.
export type SalePaymentMethod = "cash" | "card" | "transfer" | "kokopay" | "credit";

export const SALE_PAYMENT_METHODS: { value: SalePaymentMethod; label: string }[] = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "transfer", label: "Transfer" },
  { value: "kokopay", label: "KokoPay" },
];

// Methods a credit bill can be paid off with (advance or later settlement).
export const CREDIT_SETTLE_METHODS: { value: SalePaymentMethod; label: string }[] = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card" },
  { value: "transfer", label: "Transfer" },
];

export const SALE_PAYMENT_METHOD_LABEL: Record<string, string> = {
  ...Object.fromEntries(SALE_PAYMENT_METHODS.map((m) => [m.value, m.label])),
  credit: "Credit",
  advance: "Advance",
};

// One payment received against a credit bill — the advance at the POS, or a
// later settlement from the Bills page.
export interface CreditPayment {
  amount: number;
  method: SalePaymentMethod;
  paidAt: any;
  receivedById: string;
  receivedByName: string;
  shiftId?: string | null;
  shiftNo?: string;
  note?: string;
}

// A balance-owing bill is either a "credit" sale (goods now, pay later) or an
// "advance" sale (customer pays a deposit now, the balance later). Both use the
// same isCredit / creditPayments ledger — only the wording and rules differ.
export type BalanceSaleKind = "credit" | "advance";

export function isAdvanceSale(sale: { isCredit?: boolean; creditKind?: BalanceSaleKind } | null | undefined) {
  return !!sale?.isCredit && sale.creditKind === "advance";
}

export function balanceSaleLabel(sale: { isCredit?: boolean; creditKind?: BalanceSaleKind } | null | undefined) {
  return isAdvanceSale(sale) ? "Advance" : "Credit";
}

// Credit bills: what's still owed, and whether the due date has passed.
export function creditBalance(sale: Pick<Sale, "isCredit" | "balanceDue" | "totalAmount" | "amountPaid">) {
  if (!sale.isCredit) return 0;
  return sale.balanceDue ?? Math.max(0, (sale.totalAmount || 0) - (sale.amountPaid || 0));
}

export function isCreditOverdue(sale: Pick<Sale, "isCredit" | "balanceDue" | "totalAmount" | "amountPaid" | "creditDueDate" | "status">) {
  if (!sale.isCredit || sale.status === "cancelled" || creditBalance(sale) <= 0 || !sale.creditDueDate) return false;
  const due: Date = sale.creditDueDate.toDate ? sale.creditDueDate.toDate() : new Date(sale.creditDueDate);
  const endOfDue = new Date(due);
  endOfDue.setHours(23, 59, 59, 999);
  return endOfDue.getTime() < Date.now();
}

// One leg of a split payment — e.g. { method: "cash", amount: 1000 }. A Card
// or KokoPay leg's amount includes that method's own charge. (Older sales
// never combined KokoPay with another method.)
export interface SalePaymentSplit {
  method: SalePaymentMethod;
  amount: number;
}

// Normalizes a sale's payment breakdown for shift-crediting/reporting: a
// split sale carries `payments`, a plain single-method sale doesn't, so
// callers that need "list of {method, amount}" use this instead of branching.
export function salePaymentSplits(sale: Pick<Sale, "payments" | "paymentMethod" | "totalAmount">): SalePaymentSplit[] {
  return sale.payments && sale.payments.length > 0
    ? sale.payments
    : [{ method: sale.paymentMethod, amount: sale.totalAmount }];
}

// The separate charge lines on a bill (Bank charges for Card, KokoPay
// charges for KokoPay), in display order. Empty for sales without any.
export interface SaleBillCharge {
  method: "card" | "kokopay";
  label: string;
  percent?: number;
  amount: number;
}
export function saleBillCharges(sale: {
  bankChargeAmount?: number;
  bankChargePercent?: number;
  bankChargeMethod?: string;
  kokoPayFeeAmount?: number;
  kokoPayFeePercent?: number;
} | null | undefined): SaleBillCharge[] {
  if (!sale) return [];
  const out: SaleBillCharge[] = [];
  if ((sale.bankChargeAmount || 0) > 0) {
    const koko = sale.bankChargeMethod === "kokopay";
    out.push({
      method: koko ? "kokopay" : "card",
      label: koko ? "KokoPay Charges" : "Bank Charges",
      percent: sale.bankChargePercent,
      amount: sale.bankChargeAmount!,
    });
  }
  if ((sale.kokoPayFeeAmount || 0) > 0) {
    out.push({ method: "kokopay", label: "KokoPay Charges", percent: sale.kokoPayFeePercent, amount: sale.kokoPayFeeAmount! });
  }
  return out;
}
export function saleBillChargesTotal(sale: Parameters<typeof saleBillCharges>[0]) {
  return saleBillCharges(sale).reduce((s, c) => s + c.amount, 0);
}

export interface Sale {
  id: string;
  invoiceNo: string;
  customerId?: string | null;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  cashierId: string;
  cashierName: string;
  items: SaleItem[];
  // Set when this sale bills a completed repair job — the job's paid/free
  // service lines, billed alongside any products in the same cart.
  jobId?: string | null;
  jobNo?: string;
  services?: JobServiceItem[];
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  totalAmount: number;
  // For a split payment (2+ methods), this is the largest leg — kept so
  // code that only reads a single method (labels, legacy reports) still
  // shows something reasonable. The full breakdown is in `payments`.
  paymentMethod: SalePaymentMethod;
  // Present only when the sale was paid with 2+ methods (e.g. Cash + Card).
  // Amounts sum to exactly totalAmount. Absent for ordinary single-method
  // sales — use salePaymentSplits() to normalize either shape.
  payments?: SalePaymentSplit[];
  // LEGACY (older sales only; new KokoPay sales use bankCharge* below).
  // Set only when paymentMethod is "kokopay" — the surcharge % entered at
  // checkout. It's applied directly to every item's own price (items/
  // services above already reflect it), not added as a separate line, so
  // these two fields are reporting metadata only: how much of subtotal is
  // attributable to the surcharge.
  kokoPayChargePercent?: number;
  kokoPayChargeAmount?: number;
  // LEGACY (older sales only): card surcharge baked into item prices, same as
  // KokoPay. New card sales use bankChargePercent/bankChargeAmount instead.
  cardChargePercent?: number;
  cardChargeAmount?: number;
  // Card "Bank charges" / KokoPay charges: added once to the bill as its own
  // line (item prices untouched). totalAmount = subtotal - discount - points
  // + bankChargeAmount. On a split sale the card % applies to the card
  // portion only. bankChargeMethod absent = "card".
  bankChargePercent?: number;
  bankChargeAmount?: number;
  // Only on a few sales saved before KokoPay got its own fields below:
  // "kokopay" means bankCharge* above was really the KokoPay charge.
  bankChargeMethod?: "card" | "kokopay";
  // KokoPay charges: same idea as bankCharge*, on the KokoPay portion.
  kokoPayFeePercent?: number;
  kokoPayFeeAmount?: number;
  paymentStatus: "paid" | "partial" | "pending";
  // Credit sale (paymentMethod "credit"): goods handed over now, paid later.
  // amountPaid + balanceDue always sum to totalAmount; paymentStatus moves
  // pending → partial → paid as creditPayments come in.
  isCredit?: boolean;
  creditKind?: BalanceSaleKind;
  creditDueDate?: any;
  amountPaid?: number;
  balanceDue?: number;
  creditPayments?: CreditPayment[];
  settledAt?: any;
  amountTendered?: number;
  changeAmount?: number;
  pointsRedeemed?: number;
  note?: string;
  shiftId?: string | null;
  shiftNo?: string;
  // Set once this sale has been paid out as part of a commission —
  // lets the commission picker exclude sales already claimed by another
  // payment, and deleteSalaryPayment() clears it back to free the sale up.
  commissionPaymentId?: string | null;
  // Set only once a sale is reversed via cancelSale() — absent on a normal sale.
  status?: SaleStatus;
  cancelledAt?: any;
  cancelledById?: string;
  cancelledByName?: string;
  cancelReason?: string;
  createdAt?: any;
  updatedAt?: any;
}

export type ShiftStatus = "open" | "closed";
export type ShiftReviewStatus = "pending" | "approved" | "flagged";

export interface Shift {
  id: string;
  shiftNo: string;
  cashierId: string;
  cashierName: string;
  status: ShiftStatus;
  openingFloat: number;
  openedAt: any;
  openNote?: string;
  cashSalesTotal: number;
  cardSalesTotal: number;
  transferSalesTotal: number;
  kokoPaySalesTotal: number;
  salesCount: number;
  // Sum of expenses paid out of this shift's physical cash drawer (e.g. a
  // maintenance callout paid in cash mid-shift) — subtracted from expected
  // cash at close so a legitimate payout doesn't read as a shortage.
  cashExpensesTotal: number;
  closedAt?: any;
  expectedCash?: number;
  countedCash?: number;
  variance?: number;
  closeNote?: string;
  // Set only when an Admin/Super Admin closed this shift on the cashier's
  // behalf via adminCloseShift() — e.g. an abandoned shift the original
  // cashier never came back to close themselves.
  forceClosed?: boolean;
  closedById?: string;
  closedByName?: string;
  reviewStatus?: ShiftReviewStatus;
  reviewedAt?: any;
  reviewedById?: string;
  reviewedByName?: string;
  reviewNote?: string;
}

// Built-in categories, plus any custom category name added from the Finance
// page (stored in the expenseCategories collection). `string & {}` keeps
// autocomplete for the built-ins while allowing custom names.
export type ExpenseCategory = "rent" | "utilities" | "salaries" | "maintenance" | "marketing" | "other" | (string & {});

export interface Expense {
  id: string;
  expenseNo: string;
  category: ExpenseCategory;
  amount: number;
  note?: string;
  paidById: string;
  paidByName: string;
  // Set only on expenses auto-created by issueSalaryPayment() — lets
  // deleteSalaryPayment() find and remove the matching expense in one batch.
  linkedSalaryPaymentId?: string;
  // Set when this expense was paid out of a cashier's physical cash drawer —
  // lets closeShift() subtract it from that shift's expected cash so the
  // payout doesn't read as a shortage. Only linkable to a still-open shift.
  shiftId?: string;
  shiftNo?: string;
  // Set on "shop use" expenses — the shop's own stock used internally (e.g. a
  // keyboard for the counter PC). amount is the items' cost price; deleting
  // the expense puts the stock back (see addStockExpense / deleteExpense).
  source?: "stock";
  // Stock cost of the items; `amount` may differ if it was edited on the form.
  costAmount?: number;
  stockLocation?: StockLocation;
  stockItems?: {
    productId: string;
    productName: string;
    sku: string;
    qty: number;
    serialNumbers?: string[];
    unitIds?: string[];
    costPrice: number;
    costTotal?: number;
    amount?: number;
    batchAllocations?: { batchId: string; qty: number }[];
  }[];
  createdAt?: any;
}

export type SalaryType = "monthly" | "commission" | "hybrid";

// Persisted per-employee default so the Salary page's Issue form pre-fills
// instead of retyping a fixed amount/% every pay cycle — issueSalaryPayment()
// always takes its own explicit amount/percent and never reads this at write
// time, so it's purely a convenience default, not a source of truth.
export interface SalarySetup {
  type: SalaryType;
  monthlyAmount?: number;
  commissionPercent?: number;
}

// A specific sale or job the admin picked while issuing a commission
// payment — a lightweight snapshot (not a live reference) so the Payment
// History detail view can list what was paid on without re-fetching the
// underlying Sale/Job docs.
export interface SalaryCommissionItem {
  kind: "sale" | "job";
  id: string;
  number: string; // invoiceNo or jobNo
  amount: number; // totalAmount (sale) or repairCost/estimatedCost (job)
}

export interface SalaryPayment {
  id: string;
  paymentNo: string;
  userId: string;
  userName: string;
  userRole: string;
  type: SalaryType;
  // What was actually paid this cycle — source of truth for the linked
  // Expense amount, independent of the employee's persisted SalarySetup.
  amount: number;
  // Commission inputs, present only when type is "commission"/"hybrid".
  // commissionBase is typed in by hand by the admin (e.g. read off another
  // report, or copied from commissionItems' total below) — it is never
  // auto-summed at write time.
  commissionBase?: number;
  commissionPercent?: number;
  // The specific sales/jobs this commission was issued against, if the
  // admin linked any via the sale/job number search picker. Optional —
  // commissionBase can still be a plain hand-typed figure with nothing
  // linked here.
  commissionItems?: SalaryCommissionItem[];
  periodLabel: string;
  note?: string;
  issuedById: string;
  issuedByName: string;
  // Back-reference to the auto-created Expense doc so deleteSalaryPayment
  // can remove both docs together.
  linkedExpenseId: string;
  // Set when this payment was handed out of a cashier's physical cash
  // drawer (e.g. a cash advance mid-shift) — lets closeShift() subtract it
  // from that shift's expected cash. Only linkable to a still-open shift.
  shiftId?: string;
  shiftNo?: string;
  emailSentAt?: any;
  createdAt?: any;
}

export interface QuotationItem {
  productId?: string | null;
  productName: string;
  sku?: string;
  qty: number;
  unitPrice: number;
  discount: number;
  lineTotal: number;
}

export interface Quotation {
  id: string;
  quotationNo: string;
  customerId?: string | null;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  preparedById: string;
  preparedByName: string;
  items: QuotationItem[];
  subtotal: number;
  discountAmount: number;
  totalAmount: number;
  validUntil: any;
  status: "sent" | "accepted" | "rejected" | "expired" | "converted";
  note?: string;
  createdAt?: any;
}

export interface Warranty {
  id: string;
  customerId: string;
  customerName: string;
  productId: string;
  productName: string;
  saleId: string;
  serialNumber?: string;
  warrantyMonths: number;
  warrantyNote?: string;
  startDate: any;
  endDate: any;
  status: "active" | "expired" | "claimed";
  claimNote?: string;
  claimedAt?: any;
  createdAt?: any;
}

export type StockMovementReason = "job" | "sale" | "other";

export interface StockMovement {
  id: string;
  productId: string;
  type: "in" | "out" | "adjustment" | "transfer";
  qty: number;
  referenceId?: string;
  referenceType?: string;
  note?: string;
  performedBy: string;
  performedByName?: string;
  location?: StockLocation;
  fromLocation?: StockLocation;
  toLocation?: StockLocation;
  recipient?: string;
  reason?: StockMovementReason;
  reasonDetail?: string;
  jobId?: string | null;
  jobNo?: string | null;
  supplierName?: string;
  createdAt?: any;
}

export interface Grn {
  id: string;
  grnNo: string;
  supplierId?: string | null;
  supplierName?: string;
  totalCost: number;
  receivedById: string;
  receivedByName: string;
  note?: string;
  location?: StockLocation;
  createdAt?: any;
}

export interface GrnItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  costPrice: number;
  sellingPrice?: number | null;
  serials?: string[];
  batchId: string;
}

export interface StockTransfer {
  id: string;
  transferNo: string;
  transferredById: string;
  transferredByName: string;
  note?: string;
  createdAt?: any;
}

export interface StockTransferItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
  sourceBatchIds?: string[];
  newBatchIds?: string[];
}

export interface StockOut {
  id: string;
  stockOutNo: string;
  location: StockLocation;
  issuedById: string;
  issuedByName: string;
  recipient: string;
  reason: StockMovementReason;
  reasonDetail?: string;
  jobId?: string | null;
  jobNo?: string | null;
  note?: string;
  createdAt?: any;
}

export interface StockOutItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
  costPrice: number;
}

// ─── RETURNS ──────────────────────────────────────────────────────────────────
// Both return flows are two-step: create (stock moves immediately, status
// "pending") → settle later (refund or replacement) once the outcome is known.

export type ReturnStatus = "pending" | "settled" | "rejected";
export type ReturnSettlementType = "refund" | "replacement";

// Shop → Supplier: damaged stock sent back. Refund either reduces what we owe
// the supplier ("credit") or is cash handed back to us ("cash"). Replacement
// adds new stock at the same cost, leaving the supplier balance untouched.
export type SupplierRefundMode = "credit" | "cash";

export interface SupplierReturn {
  id: string;
  returnNo: string;
  supplierId: string;
  supplierName: string;
  location: InventoryLocation;
  totalValue: number;
  status: ReturnStatus;
  note?: string;
  createdById: string;
  createdByName: string;
  createdAt?: any;
  settlementType?: ReturnSettlementType;
  refundMode?: SupplierRefundMode;
  refundAmount?: number;
  replacementLocation?: StockLocation;
  settlementNote?: string;
  settledByName?: string;
  settledAt?: any;
}

export interface SupplierReturnItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
  costPrice: number;
  replacementSerials?: string[];
}

// Customer → Shop: an item from a sale comes back. "good" goes straight back
// into Showroom stock; "damaged" goes to the damaged pool for a Supplier Return.
export type ReturnCondition = "good" | "damaged";

export interface CustomerReturn {
  id: string;
  returnNo: string;
  saleId: string;
  invoiceNo: string;
  customerId?: string | null;
  customerName: string;
  customerPhone?: string;
  totalValue: number;
  status: ReturnStatus;
  note?: string;
  createdById: string;
  createdByName: string;
  createdAt?: any;
  settlementType?: ReturnSettlementType;
  refundAmount?: number;
  refundMethod?: SalePaymentMethod;
  settlementNote?: string;
  settledByName?: string;
  settledAt?: any;
}

export interface CustomerReturnItem {
  id: string;
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
  unitPrice: number;
  costPrice: number;
  condition: ReturnCondition;
  replacementSerials?: string[];
}

export interface CartItem extends SaleItem {
  tempId: string;
  /** Catalog price when the line was added — set once the cashier overrides
   *  `unitPrice` for this bill only, so the POS can show/reset it. Not saved. */
  listPrice?: number;
}

export type JobServiceChargeType = "paid" | "free";

// A single billable line on a job — e.g. "Replace SSD" (paid) or
// "Install OS" (free, with a reason like Warranty/Loyalty/Goodwill).
// A sale's `services` array also carries quick services picked from the POS
// Services tab — those have `serviceId` set (the Services catalog entry) and
// `fields` holding the custom-field answers entered at the counter.
export interface JobServiceItem {
  id: string;
  name: string;
  price: number;
  chargeType: JobServiceChargeType;
  freeReason?: string;
  serviceId?: string;
  fields?: { label: string; value: string }[];
  /** Internal cost of a quick service — never printed on the customer's bill. */
  costPrice?: number;
}

// An internal part recorded at intake (e.g. RAM 8GB DDR4, SSD 512GB + its
// serial) so the shop and customer can verify the same parts come back.
export interface JobDevicePart {
  id: string;
  name: string;
  spec?: string;
  serialNo?: string;
}

export function jobServicesTotal(services?: JobServiceItem[] | null): number {
  return (services || [])
    .filter((s) => s.chargeType === "paid")
    .reduce((sum, s) => sum + (Number(s.price) || 0), 0);
}

// The lines a job is billed with at the POS. The Repair Cost set when the
// job is marked Done is the final price: itemized services are listed, and
// any gap between their total and the Repair Cost becomes its own line
// (positive charge or negative adjustment). With no Repair Cost, services
// total — or the estimate when there are no services — is the price. The
// advance taken at intake is then deducted as a negative line so the
// customer only pays the balance.
export function jobBillableServices(
  job?: Pick<Job, "id" | "services" | "repairCost" | "estimatedCost" | "advancePaid"> | null
): JobServiceItem[] {
  if (!job) return [];
  const services = job.services || [];
  const servicesTotal = jobServicesTotal(services);
  const finalCost = Number(job.repairCost ?? (services.length > 0 ? servicesTotal : job.estimatedCost)) || 0;
  const lines: JobServiceItem[] = [...services];
  const diff = finalCost - servicesTotal;
  if (diff > 0) {
    lines.push({ id: `${job.id}-repair`, name: services.length > 0 ? "Other repair charges" : "Repair charge", price: diff, chargeType: "paid" });
  } else if (diff < 0) {
    lines.push({ id: `${job.id}-adjust`, name: "Repair cost adjustment", price: diff, chargeType: "paid" });
  }
  const advance = Math.min(Number(job.advancePaid) || 0, Math.max(0, finalCost));
  if (advance > 0) {
    lines.push({ id: `${job.id}-advance`, name: "Less: advance paid", price: -advance, chargeType: "paid" });
  }
  return lines;
}

// "Rs. 5,000 – 7,000" when the job has a range, otherwise "Rs. 5,000".
// A max that is missing or not above the min is shown as a single price.
export function formatJobEstimate(job?: { estimatedCost?: number | null; estimatedCostMax?: number | null } | null): string {
  const min = Number(job?.estimatedCost) || 0;
  const max = Number(job?.estimatedCostMax) || 0;
  if (max > min) return `Rs. ${min.toLocaleString("en-US")} – ${max.toLocaleString("en-US")}`;
  return `Rs. ${min.toLocaleString("en-US")}`;
}

export type JobStatus = "pending" | "ongoing" | "done" | "ready" | "delivered" | "unrepairable";

export interface JobStatusEntry {
  id: string;
  status: JobStatus;
  note?: string;
  repairCost?: number | null;
  updatedById: string;
  updatedByName: string;
  createdAt?: any;
}

export interface Job {
  id: string;
  jobNo: string;
  customerId?: string | null;
  customerName: string;
  customerCompany?: string;
  customerAddress?: string;
  customerCity?: string;
  customerPhone: string;
  customerPhone2?: string;
  customerEmail?: string;
  deviceType: string;
  deviceTypeOther?: string;
  brand?: string;
  model?: string;
  serialNo?: string;
  color?: string;
  parts?: JobDevicePart[];
  faultDescription: string;
  accessories: string[];
  accessoriesOther?: string;
  physicalCondition: string[];
  specialNotes?: string;
  receivedById: string;
  receivedByName: string;
  assignedTechnicianId?: string | null;
  assignedTechnicianName?: string;
  services?: JobServiceItem[];
  // Lower end of the estimate. Every cost/balance calculation uses this.
  estimatedCost: number;
  // Optional upper end, for quoting a range (e.g. Rs. 5,000 – 7,000).
  // Jobs saved before ranges existed have no value here and show a single price.
  estimatedCostMax?: number | null;
  advancePaid: number;
  expectedDeliveryDate?: any;
  status: JobStatus;
  repairCost?: number | null;
  dateReturned?: any;
  // Set once this job has been paid out as part of a commission — see
  // Sale.commissionPaymentId for the matching mechanism on sales.
  commissionPaymentId?: string | null;
  createdAt?: any;
}

export interface UserProfile {
  uid: string;
  email?: string;
  displayName: string;
  phone?: string;
  role: string;
  status?: "active" | "inactive";
  // Per-action permission overrides — only meaningful when role is
  // Manager/Cashier/Technician. Admin/Super Admin are always unconditionally
  // allowed and never read this. See lib/permissions.ts.
  permissions?: Partial<Record<import("@/lib/permissions").PermissionKey, boolean>>;
  // Default monthly amount / commission % this employee is paid — set from
  // the Salary page's Employee Setup tab. See SalarySetup.
  salarySetup?: SalarySetup;
  createdAt?: any;
  updatedAt?: any;
}

export interface AuditLogChange {
  field: string;
  before: any;
  after: any;
}

export interface AuditLog {
  id: string;
  collectionName: string;
  docId: string;
  label: string;
  changes: AuditLogChange[];
  performedById: string;
  performedByName: string;
  createdAt?: any;
}
