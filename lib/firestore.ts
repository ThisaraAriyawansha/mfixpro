import {
  collection, doc,
  addDoc as fsAddDoc, updateDoc as fsUpdateDoc, deleteDoc as fsDeleteDoc, setDoc as fsSetDoc,
  getDocs, getDoc, query, where, orderBy, limit, startAfter,
  serverTimestamp, FieldValue, increment,
  runTransaction as fsRunTransaction, Timestamp, writeBatch as fsWriteBatch, getCountFromServer, deleteField,
  type QueryConstraint, type QueryDocumentSnapshot,
} from "firebase/firestore";
import { initializeApp, deleteApp } from "firebase/app";
import { getAuth, createUserWithEmailAndPassword, signOut } from "firebase/auth";
import { db } from "./firebase";
import { firebaseConfig } from "./firebase";
import type { Service, ShopSettings, UserProfile,JobStatus, JobServiceItem, JobDevicePart,StockLocation, InventoryLocation, ReturnCondition, SupplierRefundMode, StockMovementReason, SupplierPaymentMethod, SupplierPaymentStatus, ShiftStatus, ShiftReviewStatus, ExpenseCategory, SalePaymentMethod, SalePaymentSplit, CreditPayment, SalaryType, SalarySetup, SalaryPayment, SalaryCommissionItem } from "@/types";
import { salePaymentSplits } from "@/types";
import { diffFields, writeAuditLog } from "./audit";
import { dateInputValue } from "./dates";
import { isEditableRole, getDefaultPermissions, PERMISSION_CATALOG } from "./permissions";

// ─── SHARED READ CACHE ────────────────────────────────────────────────────────
// Products, brands and categories are loaded by most pages (POS, GRN, stock
// transfer/out, quotations, dashboard…). Re-reading the whole collection on
// every page open burns the Firestore daily read quota, so each list is kept
// in memory for CACHE_TTL_MS and shared between pages.
//
// Every write in this file goes through the wrapped write functions below,
// which clear the cache once the write finishes — so after a sale, GRN,
// transfer, product edit, etc. the next read gets fresh stock. Changes made on
// another device show up after the TTL, or straight away via a page's Refresh
// button (which passes { force: true }). Stock checks inside sale/transfer
// transactions always read the server, so a stale list can't oversell.

const CACHE_TTL_MS = 5 * 60 * 1000;

type ListCacheEntry = { data: any[]; at: number };
const listCache = new Map<string, ListCacheEntry>();
const listInflight = new Map<string, Promise<any[]>>();
// Bumped on every invalidation so a fetch that started before a write can't
// put its (now stale) result back into the cache.
let cacheGeneration = 0;

export type CacheOptions = { force?: boolean };

export function invalidateReadCache() {
  cacheGeneration++;
  listCache.clear();
  listInflight.clear();
}

async function cachedList(key: string, fetcher: () => Promise<any[]>, opts?: CacheOptions): Promise<any[]> {
  if (!opts?.force) {
    const hit = listCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data.slice();
    const pending = listInflight.get(key);
    if (pending) return (await pending).slice();
  }
  const gen = cacheGeneration;
  const p = fetcher();
  listInflight.set(key, p);
  try {
    const data = await p;
    if (gen === cacheGeneration) listCache.set(key, { data, at: Date.now() });
    return data.slice();
  } finally {
    if (listInflight.get(key) === p) listInflight.delete(key);
  }
}

// Write wrappers: same signatures as the Firestore originals, plus a cache
// clear once the write settles (success or failure — a failed transaction may
// still have raced with someone else's write).
const runTransaction = ((...args: Parameters<typeof fsRunTransaction>) =>
  fsRunTransaction(...args).finally(invalidateReadCache)) as typeof fsRunTransaction;
const writeBatch = ((...args: Parameters<typeof fsWriteBatch>) => {
  const batch = fsWriteBatch(...args);
  const commit = batch.commit.bind(batch);
  batch.commit = () => commit().finally(invalidateReadCache);
  return batch;
}) as typeof fsWriteBatch;
const addDoc = ((...args: any[]) => (fsAddDoc as any)(...args).finally(invalidateReadCache)) as typeof fsAddDoc;
const updateDoc = ((...args: any[]) => (fsUpdateDoc as any)(...args).finally(invalidateReadCache)) as typeof fsUpdateDoc;
const setDoc = ((...args: any[]) => (fsSetDoc as any)(...args).finally(invalidateReadCache)) as typeof fsSetDoc;
const deleteDoc = ((...args: any[]) => (fsDeleteDoc as any)(...args).finally(invalidateReadCache)) as typeof fsDeleteDoc;

// Date-range filter on createdAt, newest first. List pages pass a default
// window (e.g. the last 30 days) so their read cost doesn't grow with the
// whole history; omitting both dates reads everything.
export interface DateRange {
  fromDate?: Date;
  toDate?: Date;
}

function createdAtRange(opts?: DateRange): QueryConstraint[] {
  const c: QueryConstraint[] = [];
  if (opts?.fromDate) c.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) c.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  c.push(orderBy("createdAt", "desc"));
  return c;
}

// "YYYY-MM-DD" date-input values → the DateRange a list query expects.
export function dateInputRange(fromDate: string, toDate: string): DateRange {
  return {
    fromDate: fromDate ? new Date(`${fromDate}T00:00:00`) : undefined,
    toDate: toDate ? new Date(`${toDate}T23:59:59.999`) : undefined,
  };
}

// ─── BRANDS ───────────────────────────────────────────────────────────────────

export async function getBrands(opts?: CacheOptions) {
  return cachedList("brands", async () => {
    const snap = await getDocs(query(collection(db, "brands"), orderBy("name")));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }, opts);
}

export async function addBrand(data: { name: string; description?: string }) {
  return addDoc(collection(db, "brands"), { ...data, createdAt: serverTimestamp() });
}

export async function updateBrand(id: string, data: Partial<{ name: string; description: string }>) {
  return updateDoc(doc(db, "brands", id), { ...data, updatedAt: serverTimestamp() });
}

export async function deleteBrand(id: string) {
  return deleteDoc(doc(db, "brands", id));
}

// ─── SERVICES ─────────────────────────────────────────────────────────────────

export async function getServices() {
  const snap = await getDocs(query(collection(db, "services"), orderBy("name")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function addService(data: Omit<Service, "id" | "createdAt" | "updatedAt">) {
  return addDoc(collection(db, "services"), { ...data, createdAt: serverTimestamp() });
}

export async function updateService(id: string, data: Partial<Omit<Service, "id" | "createdAt" | "updatedAt">>) {
  return updateDoc(doc(db, "services", id), { ...data, updatedAt: serverTimestamp() });
}

export async function deleteService(id: string) {
  return deleteDoc(doc(db, "services", id));
}

// ─── MAIN CATEGORIES ──────────────────────────────────────────────────────────

export async function getMainCategories(opts?: CacheOptions) {
  return cachedList("main_categories", async () => {
    const snap = await getDocs(query(collection(db, "main_categories"), orderBy("name")));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }, opts);
}

export async function addMainCategory(data: { name: string; description?: string }) {
  return addDoc(collection(db, "main_categories"), { ...data, createdAt: serverTimestamp() });
}

export async function updateMainCategory(id: string, data: any) {
  return updateDoc(doc(db, "main_categories", id), { ...data, updatedAt: serverTimestamp() });
}

export async function deleteMainCategory(id: string) {
  return deleteDoc(doc(db, "main_categories", id));
}

// ─── SUB CATEGORIES ───────────────────────────────────────────────────────────

export async function getSubCategories(mainCategoryId?: string, opts?: CacheOptions) {
  return cachedList(`sub_categories:${mainCategoryId ?? ""}`, async () => {
    const q = mainCategoryId
      ? query(collection(db, "sub_categories"), where("mainCategoryId", "==", mainCategoryId), orderBy("name"))
      : query(collection(db, "sub_categories"), orderBy("name"));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }, opts);
}

export async function addSubCategory(data: { name: string; mainCategoryId: string; description?: string }) {
  return addDoc(collection(db, "sub_categories"), { ...data, createdAt: serverTimestamp() });
}

export async function updateSubCategory(id: string, data: any) {
  return updateDoc(doc(db, "sub_categories", id), { ...data, updatedAt: serverTimestamp() });
}

export async function deleteSubCategory(id: string) {
  return deleteDoc(doc(db, "sub_categories", id));
}

// ─── PRODUCTS ─────────────────────────────────────────────────────────────────

export async function getProducts(opts?: CacheOptions) {
  return cachedList("products", async () => {
    const snap = await getDocs(query(collection(db, "products"), orderBy("name")));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }, opts);
}

export async function getProduct(id: string) {
  const snap = await getDoc(doc(db, "products", id));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function addProduct(data: {
  name: string;
  brandId: string;
  mainCategoryId: string;
  subCategoryId: string;
  sku: string;
  barcode?: string;
  sellingPrice: number;
  minSellingPrice?: number;
  totalStock: number;
  description?: string;
  warrantyMonths?: number;
  lowStockAlert?: number;
  trackSerial?: boolean;
  active?: boolean;
}) {
  const batch = writeBatch(db);
  const productRef = doc(collection(db, "products"));
  batch.set(productRef, {
    ...data,
    // Stock only ever arrives later via addBatch/createGrn/createStockTransfer,
    // all of which use increment() — seed both explicitly so a freshly created
    // product always has these fields rather than relying on increment() to
    // create them on first stock movement (types/index.ts declares them required).
    storesStock: 0,
    showroomStock: 0,
    active: data.active ?? true,
    lowStockAlert: data.lowStockAlert ?? 5,
    createdAt: serverTimestamp(),
  });
  await batch.commit();
  return productRef;
}

export async function updateProduct(id: string, data: any) {
  return updateDoc(doc(db, "products", id), { ...data, updatedAt: serverTimestamp() });
}

export async function deleteProduct(id: string) {
  return deleteDoc(doc(db, "products", id));
}

// ─── PRODUCT BATCHES (price tracking) ─────────────────────────────────────────

export async function addBatch(
  productId: string,
  data: {
    costPrice: number;
    sellingPrice?: number;
    qty: number;
    supplierId?: string;
    note?: string;
    serials?: string[];
    location?: StockLocation;
  }
) {
  const qty = data.serials?.length ?? data.qty;
  // Ad-hoc batch adds (the Products page "Add Batch" quick-add) land in
  // Stores by default, same as a GRN — stock always arrives there first and
  // must be Transferred to Showroom before it's sellable via POS.
  const location: StockLocation = data.location ?? "stores";
  return runTransaction(db, async (tx) => {
    const batchRef = doc(collection(db, "products", productId, "batches"));
    tx.set(batchRef, {
      costPrice: data.costPrice,
      sellingPrice: data.sellingPrice ?? null,
      totalQty: qty,
      remainingQty: qty,
      supplierId: data.supplierId ?? null,
      note: data.note ?? "",
      status: "active",
      location,
      receivedAt: serverTimestamp(),
    });
    for (const serialNumber of data.serials ?? []) {
      const unitRef = doc(collection(db, "products", productId, "units"));
      tx.set(unitRef, {
        serialNumber,
        batchId: batchRef.id,
        costPrice: data.costPrice,
        sellingPrice: data.sellingPrice ?? null,
        status: "in_stock",
        location,
        createdAt: serverTimestamp(),
      });
    }
    tx.update(doc(db, "products", productId), {
      totalStock: increment(qty),
      [location === "showroom" ? "showroomStock" : "storesStock"]: increment(qty),
      lowStockAlerted: false,
    });
  });
}

// ─── PRODUCT UNITS (serial numbers) ───────────────────────────────────────────

export async function getAllUnits(productId: string) {
  const snap = await getDocs(collection(db, "products", productId, "units"));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Location filtered client-side (not via an extra `where`) so this keeps
// using the existing status+createdAt composite index instead of needing a
// new one provisioned in the Firebase console.
export async function getAvailableUnits(productId: string, location?: InventoryLocation) {
  const snap = await getDocs(
    query(
      collection(db, "products", productId, "units"),
      where("status", "==", "in_stock"),
      orderBy("createdAt", "asc")
    )
  );
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((u: any) => !location || u.location === location);
}

// Chunked `in` lookup (Firestore caps `in` at 30 values) — used by Stock
// Transfer / Stock-Out to resolve cashier/manager-picked serial numbers back
// to their unit docs.
export async function getUnitsBySerialNumbers(productId: string, serialNumbers: string[]) {
  const chunks: string[][] = [];
  for (let i = 0; i < serialNumbers.length; i += 30) chunks.push(serialNumbers.slice(i, i + 30));
  const results = await Promise.all(
    chunks.map((chunk) =>
      getDocs(query(collection(db, "products", productId, "units"), where("serialNumber", "in", chunk)))
    )
  );
  return results.flatMap((snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() })));
}

export async function getUnitsByBatch(productId: string, batchId: string) {
  const snap = await getDocs(
    query(collection(db, "products", productId, "units"), where("batchId", "==", batchId))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function updateUnitSerial(productId: string, unitId: string, serialNumber: string) {
  return updateDoc(doc(db, "products", productId, "units", unitId), { serialNumber });
}

// Only in-stock units can be removed — sold units stay put since they're tied to a sale/warranty.
export async function deleteUnit(productId: string, unitId: string, batchId: string) {
  return runTransaction(db, async (tx) => {
    const unitRef = doc(db, "products", productId, "units", unitId);
    const batchRef = doc(db, "products", productId, "batches", batchId);
    const [unitSnap, batchSnap] = await Promise.all([tx.get(unitRef), tx.get(batchRef)]);
    if (!unitSnap.exists()) throw new Error("Unit not found");
    const unit = unitSnap.data() as { status: string; location?: StockLocation };
    if (unit.status !== "in_stock") throw new Error("Cannot remove a unit that has already been sold");
    const location: StockLocation = unit.location ?? "stores";

    tx.delete(unitRef);
    if (batchSnap.exists()) {
      const batch = batchSnap.data() as { remainingQty: number };
      const newRemaining = batch.remainingQty - 1;
      tx.update(batchRef, {
        totalQty: increment(-1),
        remainingQty: increment(-1),
        status: newRemaining <= 0 ? "depleted" : "active",
      });
    }
    tx.update(doc(db, "products", productId), {
      totalStock: increment(-1),
      [location === "showroom" ? "showroomStock" : "storesStock"]: increment(-1),
    });
  });
}

export async function addUnitsToBatch(productId: string, batchId: string, serials: string[]) {
  return runTransaction(db, async (tx) => {
    const batchRef = doc(db, "products", productId, "batches", batchId);
    const batchSnap = await tx.get(batchRef);
    if (!batchSnap.exists()) throw new Error("Batch not found");
    const batch = batchSnap.data() as { costPrice: number; sellingPrice?: number | null; location?: StockLocation };
    const location: StockLocation = batch.location ?? "stores";

    for (const serialNumber of serials) {
      const unitRef = doc(collection(db, "products", productId, "units"));
      tx.set(unitRef, {
        serialNumber,
        batchId,
        costPrice: batch.costPrice,
        sellingPrice: batch.sellingPrice ?? null,
        status: "in_stock",
        location,
        createdAt: serverTimestamp(),
      });
    }
    tx.update(batchRef, {
      totalQty: increment(serials.length),
      remainingQty: increment(serials.length),
      status: "active",
    });
    tx.update(doc(db, "products", productId), {
      totalStock: increment(serials.length),
      [location === "showroom" ? "showroomStock" : "storesStock"]: increment(serials.length),
      lowStockAlerted: false,
    });
  });
}

export async function getBatches(productId: string, location?: StockLocation) {
  const snap = await getDocs(
    query(collection(db, "products", productId, "batches"), orderBy("receivedAt", "asc"))
  );
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((b: any) => b.status === "active" && (!location || b.location === location));
}

export async function getAllBatches(productId: string) {
  const snap = await getDocs(
    query(collection(db, "products", productId, "batches"), orderBy("receivedAt", "asc"))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function updateBatch(
  productId: string,
  batchId: string,
  data: { costPrice: number; sellingPrice?: number; totalQty: number; remainingQty: number; note?: string },
  performedBy?: string,
  performedByName?: string | null
) {
  return runTransaction(db, async (tx) => {
    const batchRef = doc(db, "products", productId, "batches", batchId);
    const batchSnap = await tx.get(batchRef);
    if (!batchSnap.exists()) throw new Error("Batch not found");
    const current = batchSnap.data() as { remainingQty: number; location?: StockLocation };
    const location: StockLocation = current.location ?? "stores";

    tx.update(batchRef, {
      costPrice: data.costPrice,
      sellingPrice: data.sellingPrice ?? null,
      totalQty: data.totalQty,
      remainingQty: data.remainingQty,
      note: data.note ?? "",
      status: data.remainingQty <= 0 ? "depleted" : "active",
    });

    // Keep the product's aggregate stock in sync with the corrected quantity.
    const delta = data.remainingQty - current.remainingQty;
    if (delta !== 0) {
      tx.update(doc(db, "products", productId), {
        totalStock: increment(delta),
        [location === "showroom" ? "showroomStock" : "storesStock"]: increment(delta),
        ...(delta > 0 ? { lowStockAlerted: false } : {}),
      });
      const mvRef = doc(collection(db, "stock_movements"));
      tx.set(mvRef, {
        productId,
        type: "adjustment",
        qty: delta,
        referenceId: batchId,
        referenceType: "batch_edit",
        note: "Batch quantity corrected",
        performedBy: performedBy || "unknown",
        performedByName: performedByName || "",
        location,
        createdAt: serverTimestamp(),
      });
    }
  });
}

// ─── WARRANTY ─────────────────────────────────────────────────────────────────

// Warranties still in date. Bounded by the longest warranty period (e.g. a
// year of sales), not by the shop's whole sales history.
export async function getCurrentWarranties() {
  const snap = await getDocs(
    query(collection(db, "warranties"), where("endDate", ">=", Timestamp.now()), orderBy("endDate", "asc"))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Most recently expired first — this set grows forever, so it's capped.
export async function getExpiredWarranties(max = 100) {
  const snap = await getDocs(
    query(collection(db, "warranties"), where("endDate", "<", Timestamp.now()), orderBy("endDate", "desc"), limit(max))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getClaimedWarranties(max = 200) {
  const snap = await getDocs(query(collection(db, "warranties"), where("status", "==", "claimed"), limit(max)));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as any)
    .sort((a, b) => (b.claimedAt?.toMillis?.() ?? 0) - (a.claimedAt?.toMillis?.() ?? 0));
}

// All-time tallies via aggregation queries (~1 read per 1,000 docs).
export async function getWarrantyCounts() {
  const [expired, claimed] = await Promise.all([
    getCountFromServer(query(collection(db, "warranties"), where("endDate", "<", Timestamp.now()))),
    getCountFromServer(query(collection(db, "warranties"), where("status", "==", "claimed"))),
  ]);
  return { pastEndDate: expired.data().count, claimed: claimed.data().count };
}

export async function claimWarranty(id: string, note: string) {
  return updateDoc(doc(db, "warranties", id), {
    status: "claimed",
    claimNote: note,
    claimedAt: serverTimestamp(),
  });
}

// ─── CUSTOMERS ────────────────────────────────────────────────────────────────

// Full directory (Customers page). Screens that only need recent sign-ups
// pass fromDate so their read cost stays bounded as the list grows.
export async function getCustomers(opts?: { fromDate?: Date }) {
  const q = opts?.fromDate
    ? query(collection(db, "customers"), where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)), orderBy("createdAt", "desc"))
    : query(collection(db, "customers"), orderBy("name"));
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// One A–Z page of the customer directory; pass the previous page's cursor.
export async function getCustomersPage(pageSize: number, after?: QueryDocumentSnapshot | null) {
  const constraints: QueryConstraint[] = [orderBy("name")];
  if (after) constraints.push(startAfter(after));
  constraints.push(limit(pageSize));
  const snap = await getDocs(query(collection(db, "customers"), ...constraints));
  return {
    rows: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
    cursor: snap.docs.length ? snap.docs[snap.docs.length - 1] : null,
  };
}

export async function countCustomers() {
  const snap = await getCountFromServer(collection(db, "customers"));
  return snap.data().count;
}

// Case variants tried for a name prefix search — Firestore string ranges are
// case-sensitive, so "kamal" also has to try "Kamal" / "KAMAL".
function prefixVariants(term: string) {
  const t = term.trim();
  const title = t.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
  return Array.from(new Set([t, title, t.toLowerCase(), t.toUpperCase()])).filter(Boolean);
}

function prefixQuery(collectionName: string, field: string, prefix: string, max: number) {
  return query(
    collection(db, collectionName),
    where(field, ">=", prefix),
    where(field, "<=", prefix + ""),
    limit(max)
  );
}

// Server-side "starts with" search on name / phone / phone2, so pickers
// don't have to download the whole customer list just to filter it.
export async function searchCustomers(term: string, max = 8) {
  const t = term.trim();
  if (t.length < 2) return [];
  const queries = [
    ...prefixVariants(t).map((v) => prefixQuery("customers", "name", v, max)),
    prefixQuery("customers", "phone", t, max),
    prefixQuery("customers", "phone2", t, max),
  ];
  const snaps = await Promise.all(queries.map((q) => getDocs(q)));
  const byId = new Map<string, any>();
  for (const snap of snaps) for (const d of snap.docs) byId.set(d.id, { id: d.id, ...d.data() });
  return Array.from(byId.values()).slice(0, max);
}

export async function getCustomerByPhone(phone: string) {
  if (!phone) return null;
  const snap = await getDocs(query(collection(db, "customers"), where("phone", "==", phone), limit(1)));
  return snap.empty ? null : { id: snap.docs[0].id, ...snap.docs[0].data() };
}

export async function addCustomer(data: {
  name: string;
  phone: string;
  phone2?: string;
  email?: string;
  address?: string;
}) {
  return addDoc(collection(db, "customers"), {
    ...data,
    loyaltyPoints: 0,
    createdAt: serverTimestamp(),
  });
}

export async function updateCustomer(id: string, data: any) {
  return updateDoc(doc(db, "customers", id), { ...data, updatedAt: serverTimestamp() });
}

// ─── SALES (POS checkout) ─────────────────────────────────────────────────────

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
  warrantyNote?: string;
  units?: { unitId: string; serialNumber: string; batchId: string }[];
  batchAllocations?: { batchId: string; qty: number }[];
}

export interface SaleData {
  customerId?: string | null;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  cashierId: string;
  cashierName: string;
  items: SaleItem[];
  jobId?: string | null;
  jobNo?: string;
  services?: JobServiceItem[];
  subtotal: number;
  discountAmount: number;
  taxAmount: number;
  totalAmount: number;
  pointsRedeemed?: number;
  paymentMethod: SalePaymentMethod;
  payments?: SalePaymentSplit[];
  kokoPayChargePercent?: number;
  kokoPayChargeAmount?: number;
  cardChargePercent?: number;
  cardChargeAmount?: number;
  bankChargePercent?: number;
  bankChargeAmount?: number;
  bankChargeMethod?: "card" | "kokopay";
  kokoPayFeePercent?: number;
  kokoPayFeeAmount?: number;
  paymentStatus: "paid" | "partial" | "pending";
  isCredit?: boolean;
  creditKind?: "credit" | "advance";
  creditDueDate?: Date;
  amountPaid?: number;
  balanceDue?: number;
  creditPayments?: CreditPayment[];
  amountTendered?: number;
  changeAmount?: number;
  note?: string;
  shiftId?: string | null;
  shiftNo?: string;
}

// "credit" has no shift column — it isn't money in the drawer. Money taken
// against a credit bill is credited under the method it was actually paid with.
const SHIFT_TOTALS_FIELD: Record<Exclude<SalePaymentMethod, "credit">, string> = {
  cash: "cashSalesTotal",
  card: "cardSalesTotal",
  transfer: "transferSalesTotal",
  kokopay: "kokoPaySalesTotal",
};
function shiftTotalsField(method: SalePaymentMethod) {
  return method === "credit" ? null : SHIFT_TOTALS_FIELD[method];
}

// The money a sale actually brought into the shift at checkout: the normal
// payment split, or for a credit sale only the advance paid at the counter.
function saleCheckoutMoney(sale: Pick<SaleData, "isCredit" | "creditPayments" | "payments" | "paymentMethod" | "totalAmount">): SalePaymentSplit[] {
  if (sale.isCredit) return (sale.creditPayments || []).map((p) => ({ method: p.method, amount: p.amount }));
  return salePaymentSplits(sale);
}

// Discovers which batches a product could draw from, oldest first, scoped to
// a single location (Stores or Showroom — the two pools are never mixed in
// one allocation). This has to run outside the transaction (Firestore
// transactions can only get() specific documents, not run queries) — their
// live quantities are re-read fresh inside the transaction below, so
// Firestore's optimistic concurrency retries the whole operation if another
// checkout/transfer changes a batch's remainingQty before this one commits,
// instead of silently overselling it. Location is filtered client-side
// (rather than an extra `where`) so no new composite index is needed.
async function getCandidateBatchIds(
  productId: string,
  location: InventoryLocation,
  preferredBatchId?: string | null
): Promise<string[]> {
  const snap = await getDocs(query(collection(db, "products", productId, "batches"), orderBy("receivedAt", "asc")));
  let ids = snap.docs.filter((d) => (d.data().location ?? "stores") === location).map((d) => d.id);
  if (preferredBatchId && ids.includes(preferredBatchId)) {
    ids = [preferredBatchId, ...ids.filter((id) => id !== preferredBatchId)];
  }
  return ids;
}

// Allocates a sale qty across a product's active batches, oldest first (or the
// cashier-picked batch first), from transaction-fresh batch snapshots so each
// batch's remainingQty reflects what's actually left at commit time and the
// sale records the true weighted cost price (not the client-supplied one).
// Throws if the active batches can't cover the requested qty — the caller runs
// this before any writes are issued, so the whole sale transaction aborts
// cleanly instead of overselling and recording a bogus cost price.
function allocateFifo(batchIds: string[], batchSnaps: any[], qty: number, productName: string) {
  const batches = batchIds
    .map((id, i) => ({ id, ...(batchSnaps[i].exists() ? batchSnaps[i].data() : {}) }))
    .filter((b) => b.status === "active") as { id: string; remainingQty: number; costPrice: number }[];

  let toConsume = qty;
  let totalCost = 0;
  const consumed: { batchId: string; qty: number; remainingAfter: number }[] = [];

  for (const batch of batches) {
    if (toConsume <= 0) break;
    const take = Math.min(toConsume, batch.remainingQty);
    if (take <= 0) continue;
    consumed.push({ batchId: batch.id, qty: take, remainingAfter: batch.remainingQty - take });
    totalCost += take * batch.costPrice;
    toConsume -= take;
  }

  if (toConsume > 0) {
    const available = qty - toConsume;
    throw new Error(`Not enough stock for "${productName}": requested ${qty}, only ${available} available.`);
  }

  const costPrice = qty > 0 ? totalCost / qty : 0;
  return { consumed, costPrice };
}

// Serialized items already know exactly which unit (and therefore which batch)
// is being sold, so consumption is grouped by each unit's batchId instead of FIFO.
function allocateFromUnits(batchIds: string[], batchSnaps: any[], units: { unitId: string; batchId: string }[]) {
  const remMap = new Map(batchIds.map((id, i) => [id, batchSnaps[i].exists() ? batchSnaps[i].data().remainingQty : 0]));
  const costMap = new Map(batchIds.map((id, i) => [id, batchSnaps[i].exists() ? batchSnaps[i].data().costPrice : 0]));

  const grouped = new Map<string, number>();
  for (const u of units) grouped.set(u.batchId, (grouped.get(u.batchId) ?? 0) + 1);

  const consumed = Array.from(grouped.entries()).map(([batchId, qty]) => ({
    batchId,
    qty,
    remainingAfter: (remMap.get(batchId) ?? qty) - qty,
  }));
  const totalCost = Array.from(grouped.entries()).reduce(
    (sum, [batchId, qty]) => sum + qty * (costMap.get(batchId) ?? 0),
    0
  );
  const costPrice = units.length ? totalCost / units.length : 0;
  return { consumed, costPrice };
}

const INVOICE_NO_PATTERN = /^INV-(\d+)$/i;

function formatInvoiceNo(n: number) {
  return `INV-${String(n).padStart(5, "0")}`;
}

// Accepts "INV-00001", "00001" or "1" and returns the canonical INV-00001
// form plus its sequence number, or null if it isn't a valid number.
export function parseInvoiceNo(input: string): { invoiceNo: string; seq: number } | null {
  const t = input.trim().toUpperCase();
  const m = t.match(INVOICE_NO_PATTERN) || t.match(/^(\d+)$/);
  if (!m) return null;
  const seq = Number(m[1]);
  if (!Number.isFinite(seq) || seq < 1) return null;
  return { invoiceNo: formatInvoiceNo(seq), seq };
}

// First sequence number after the counter that no existing sale uses.
// Checks in pages of 30 (Firestore's `in` limit).
async function findFreeInvoiceSeq() {
  const counterDoc = await getDoc(doc(db, "counters", "invoice"));
  let seq = (counterDoc.exists() ? (counterDoc.data().value as number) : 0) + 1;
  for (let page = 0; page < 10; page++) {
    const candidates = Array.from({ length: 30 }, (_, i) => formatInvoiceNo(seq + i));
    const snap = await getDocs(query(collection(db, "sales"), where("invoiceNo", "in", candidates)));
    const used = new Set(snap.docs.map((d) => (d.data().invoiceNo as string).toUpperCase()));
    const free = candidates.findIndex((c) => !used.has(c));
    if (free !== -1) return seq + free;
    seq += 30;
  }
  return seq;
}

// Preview of the next auto invoice number (counter + 1, skipping any
// number already taken).
export async function getNextInvoiceNo() {
  return formatInvoiceNo(await findFreeInvoiceSeq());
}

// Renumber a bill (e.g. to start the sequence at INV-00001). The invoice
// counter is reset to this number, so the next new bill gets the one after
// it — numbers already in use are skipped automatically by createSale.
export async function adminRenumberSale(
  saleId: string,
  newInvoiceNoInput: string,
  performedBy: { uid: string; name: string }
) {
  const parsed = parseInvoiceNo(newInvoiceNoInput);
  if (!parsed) throw new Error("Enter a valid invoice number, e.g. INV-00001 or 1.");
  const { invoiceNo, seq } = parsed;

  const dup = await getDocs(query(collection(db, "sales"), where("invoiceNo", "==", invoiceNo), limit(2)));
  if (dup.docs.some((d) => d.id !== saleId)) throw new Error(`Invoice number ${invoiceNo} is already in use.`);

  return runTransaction(db, async (tx) => {
    const ref = doc(db, "sales", saleId);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Bill not found");
    const before = snap.data() as any;
    if (before.status === "cancelled") throw new Error("Cannot edit a cancelled bill");
    if (before.invoiceNo === invoiceNo) return { invoiceNo };

    tx.update(ref, { invoiceNo, updatedAt: serverTimestamp() });
    tx.set(doc(db, "counters", "invoice"), { value: seq });

    writeAuditLog(tx, {
      collectionName: "sales",
      docId: saleId,
      label: invoiceNo,
      changes: [{ field: "invoiceNo", before: before.invoiceNo, after: invoiceNo }],
      performedBy,
    });
    return { invoiceNo };
  });
}

export async function createSale(data: SaleData) {
  // POS only ever sells from Showroom Stock — Stores Stock has to be
  // Transferred to Showroom first. Discover candidate batch ids up front
  // (see getCandidateBatchIds above), scoped to showroom.
  const candidateBatchIds = await Promise.all(
    data.items.map((item) =>
      item.units && item.units.length > 0
        ? Promise.resolve(Array.from(new Set(item.units.map((u) => u.batchId))))
        : getCandidateBatchIds(item.productId, "showroom", item.batchId)
    )
  );

  // After an invoice is renumbered, the counter can sit below numbers that
  // are already taken. Find the first free number up front (queries can't
  // run inside a transaction) and never hand out anything below it.
  const minInvoiceSeq = await findFreeInvoiceSeq();

  if (data.isCredit) {
    const paid = (data.creditPayments || []).reduce((s, p) => s + (p.amount || 0), 0);
    const isAdvance = data.creditKind === "advance";
    if (!data.creditDueDate) throw new Error(isAdvance ? "An advance sale needs a balance date." : "A credit sale needs a due date.");
    if (isAdvance && !(paid > 0)) throw new Error("Enter the advance amount the customer is paying now.");
    if (paid < 0 || paid >= data.totalAmount) throw new Error(`Advance must be less than the bill total for ${isAdvance ? "an advance" : "a credit"} sale.`);
    data = {
      ...data,
      creditKind: isAdvance ? "advance" : "credit",
      paymentMethod: "credit",
      payments: undefined,
      amountPaid: paid,
      balanceDue: data.totalAmount - paid,
      paymentStatus: paid > 0 ? "partial" : "pending",
      // Firestore rejects undefined inside array elements.
      creditPayments: (data.creditPayments || []).map(
        (p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as CreditPayment
      ),
    };
  }

  return runTransaction(db, async (tx) => {
    // ---- Reads (a transaction's reads must all happen before its writes) ----
    const counterRef = doc(db, "counters", "invoice");
    const counterDoc = await tx.get(counterRef);

    const shiftRef = data.shiftId ? doc(db, "shifts", data.shiftId) : null;
    const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;
    if (shiftRef) {
      const shift = shiftSnap!.exists() ? (shiftSnap!.data() as { status: string; cashierId: string }) : null;
      if (!shift || shift.status !== "open" || shift.cashierId !== data.cashierId) {
        throw new Error("Your shift is not open — reopen a shift before selling.");
      }
    }

    const batchSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(candidateBatchIds[i].map((id) => tx.get(doc(db, "products", item.productId, "batches", id))))
      )
    );

    const unitSnaps: any[][] = await Promise.all(
      data.items.map((item) =>
        item.units && item.units.length > 0
          ? Promise.all(item.units.map((u) => tx.get(doc(db, "products", item.productId, "units", u.unitId))))
          : Promise.resolve([])
      )
    );

    // Read each sold product once (dedup'd — a serialized item can span
    // multiple cart lines for the same product) so post-sale stock and its
    // low-stock-alert threshold/flag can be checked against a fresh snapshot.
    const productIds = Array.from(new Set(data.items.map((item) => item.productId)));
    const productSnaps = await Promise.all(productIds.map((id) => tx.get(doc(db, "products", id))));
    const productDataById = new Map(productIds.map((id, i) => [id, productSnaps[i].exists() ? productSnaps[i].data()! : null]));

    // A unit picked at add-to-cart time may have been sold (or transferred
    // back to Stores) by someone else by the time this transaction runs —
    // fail loudly instead of double-selling it.
    data.items.forEach((item, i) => {
      if (!item.units || item.units.length === 0) return;
      unitSnaps[i].forEach((snap, j) => {
        const u = snap.exists() ? (snap.data() as { status: string; location?: StockLocation }) : null;
        if (!u || u.status !== "in_stock" || (u.location ?? "stores") !== "showroom") {
          throw new Error(`"${item.units![j].serialNumber}" is no longer available for sale`);
        }
      });
    });

    // For non-serialized items, check Showroom capacity up front so a
    // shortfall gets a clear, actionable message instead of allocateFifo's
    // generic "not enough stock" — staff need to know whether to transfer
    // from Stores or the product is genuinely out.
    const allocations = data.items.map((item, i) => {
      if (item.units && item.units.length > 0) {
        return allocateFromUnits(candidateBatchIds[i], batchSnaps[i], item.units);
      }
      const availableQty = batchSnaps[i].reduce((sum, snap) => {
        if (!snap.exists()) return sum;
        const b = snap.data() as { status: string; remainingQty: number };
        return b.status === "active" ? sum + b.remainingQty : sum;
      }, 0);
      if (availableQty < item.qty) {
        const productData = productDataById.get(item.productId);
        const storesStock = productData?.storesStock ?? 0;
        const hint = storesStock > 0 ? ` (${storesStock} more in Stores — transfer to Showroom first.)` : ".";
        throw new Error(
          `Not enough Showroom stock for "${item.productName}": requested ${item.qty}, only ${availableQty} in Showroom${hint}`
        );
      }
      return allocateFifo(candidateBatchIds[i], batchSnaps[i], item.qty, item.productName);
    });

    // ---- Writes ----
    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = Math.max(current + 1, minInvoiceSeq);
    tx.set(counterRef, { value: next });
    const invoiceNo = formatInvoiceNo(next);

    const saleRef = doc(collection(db, "sales"));
    const saleData = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
    tx.set(saleRef, {
      ...saleData,
      invoiceNo,
      createdAt: serverTimestamp(),
    });

    if (shiftRef) {
      const shiftUpdates: Record<string, any> = { salesCount: increment(1) };
      for (const split of saleCheckoutMoney(data)) {
        const field = shiftTotalsField(split.method);
        if (field && split.amount) shiftUpdates[field] = increment(split.amount);
      }
      tx.update(shiftRef, shiftUpdates);
    }

    // Keep lifetime totals so dashboards can read one doc instead of scanning
    // every sale ever made.
    tx.set(doc(db, "counters", "salesStats"), {
      totalSalesCount: increment(1),
      totalRevenue: increment(data.totalAmount),
    }, { merge: true });

    // Non-serialized items don't otherwise record which batch(es) FIFO drew
    // from, so persist that breakdown here — cancelSale needs it to restore
    // the exact batches instead of guessing from the cashier-picked batchId.
    const itemsWithCost = data.items.map((item, i) => ({
      ...item,
      costPrice: allocations[i].costPrice,
      batchAllocations: allocations[i].consumed.map((c) => ({ batchId: c.batchId, qty: c.qty })),
    }));
    const saleDate = new Date();

    // Dashboard daily summary, in the same transaction as the sale itself.
    applySaleStats(tx, statsDayKey(saleDate), saleStatsContribution(data, itemsWithCost, saleDate));

    data.items.forEach((item, i) => {
      tx.update(doc(db, "products", item.productId), {
        totalStock: increment(-item.qty),
        showroomStock: increment(-item.qty),
      });

      for (const c of allocations[i].consumed) {
        tx.update(doc(db, "products", item.productId, "batches", c.batchId), {
          remainingQty: increment(-c.qty),
          status: c.remainingAfter <= 0 ? "depleted" : "active",
        });
      }

      if (item.units && item.units.length > 0) {
        for (const u of item.units) {
          tx.update(doc(db, "products", item.productId, "units", u.unitId), {
            status: "sold",
            saleId: saleRef.id,
            soldAt: serverTimestamp(),
          });
        }
      }

      // Log stock movement
      const mvRef = doc(collection(db, "stock_movements"));
      tx.set(mvRef, {
        productId: item.productId,
        type: "out",
        qty: -item.qty,
        referenceId: saleRef.id,
        referenceType: "sale",
        note: `Sale ${invoiceNo}`,
        performedBy: data.cashierId,
        performedByName: data.cashierName,
        location: "showroom",
        createdAt: serverTimestamp(),
      });

      // Warranty for this line item, created atomically with the sale itself
      // instead of as a follow-up call — a mid-flight failure here now rolls
      // back the whole sale rather than leaving one on record with no warranty.
      if ((item.warrantyMonths ?? 0) > 0) {
        const targets = item.units && item.units.length > 0 ? item.units : [null];
        for (const unit of targets) {
          const endDate = new Date(saleDate);
          endDate.setMonth(endDate.getMonth() + item.warrantyMonths!);
          const wRef = doc(collection(db, "warranties"));
          const payload: any = {
            customerId: data.customerId ?? null,
            customerName: data.customerName || "Walk-in Customer",
            productId: item.productId,
            productName: item.productName,
            saleId: saleRef.id,
            warrantyMonths: item.warrantyMonths,
            startDate: saleDate,
            endDate,
            status: "active",
            createdAt: serverTimestamp(),
          };
          if (unit?.serialNumber) payload.serialNumber = unit.serialNumber;
          if (item.warrantyNote) payload.warrantyNote = item.warrantyNote;
          tx.set(wRef, payload);
        }
      }
    });

    for (const item of itemsWithCost) {
      const itemRef = doc(collection(db, "sales", saleRef.id, "saleItems"));
      tx.set(itemRef, item);
    }

    // Low-stock detection: a product alerts once when this sale takes it to
    // or below its threshold, then goes quiet (lowStockAlerted) until a
    // restock resets the flag — otherwise every subsequent sale of an
    // already-low item would re-fire the same email.
    const qtySoldByProduct = new Map<string, number>();
    for (const item of data.items) {
      qtySoldByProduct.set(item.productId, (qtySoldByProduct.get(item.productId) ?? 0) + item.qty);
    }
    const lowStockItems: { productId: string; productName: string; sku: string; totalStock: number; lowStockAlert: number }[] = [];
    for (const [productId, qtySold] of Array.from(qtySoldByProduct.entries())) {
      const productData = productDataById.get(productId);
      if (!productData) continue;
      const newStock = (productData.totalStock ?? 0) - qtySold;
      const threshold = productData.lowStockAlert ?? 5;
      if (newStock <= threshold && !productData.lowStockAlerted) {
        tx.update(doc(db, "products", productId), { lowStockAlerted: true });
        lowStockItems.push({ productId, productName: productData.name, sku: productData.sku, totalStock: newStock, lowStockAlert: threshold });
      }
    }

    // Loyalty points earned/redeemed on this sale, applied in the same
    // transaction as everything above so it can never drift from the sale.
    if (data.customerId) {
      const pointsEarned = Math.max(0, Math.floor((data.subtotal - data.discountAmount) / 100));
      const pointsRedeemed = data.pointsRedeemed || 0;
      const delta = pointsEarned - pointsRedeemed;
      if (delta !== 0) {
        tx.update(doc(db, "customers", data.customerId), {
          loyaltyPoints: increment(delta),
          updatedAt: serverTimestamp(),
        });
      }
    }

    return { saleId: saleRef.id, invoiceNo, lowStockItems };
  });
}

export async function getSales(opts?: { fromDate?: Date; toDate?: Date }) {
  const constraints = [];
  if (opts?.fromDate) constraints.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(query(collection(db, "sales"), ...constraints, orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Fetches saleItems only for the given sales, instead of scanning every
// saleItems doc ever recorded (collectionGroup(db, "saleItems")) — callers
// already know which sales they care about (a date range, an active-only
// filter, etc.), so this keeps the read cost proportional to that selection
// instead of growing forever with total lifetime sales history.
export async function getSaleItemsForSales(saleIds: string[]) {
  const snaps = await Promise.all(saleIds.map((id) => getDocs(collection(db, "sales", id, "saleItems"))));
  return snaps.flatMap((snap, i) => snap.docs.map((d) => ({ ...d.data(), saleId: saleIds[i] })));
}

// Running lifetime totals, kept in sync by createSale/cancelSale so screens
// needing an all-time count/revenue figure can read one doc instead of
// scanning the whole sales history.
export async function getSalesStats() {
  const snap = await getDoc(doc(db, "counters", "salesStats"));
  return snap.exists() ? (snap.data() as { totalSalesCount: number; totalRevenue: number }) : { totalSalesCount: 0, totalRevenue: 0 };
}

// ─── DAILY SALES STATS ────────────────────────────────────────────────────────
// One doc per shop day — counters/day_YYYY-MM-DD (local date) — holding that
// day's sales totals plus the breakdowns the Dashboard charts need (by hour,
// product, payment method, staff, customer). createSale/cancelSale/
// adminUpdateSale keep it in step inside their own transactions, so the
// Dashboard reads ~60 small docs instead of every sale + saleItem in the
// window. Kept under `counters` so the existing security rules cover it.

export type StatsNode = { [k: string]: number | string | StatsNode };

type StatsSale = Pick<
  SaleData,
  "customerId" | "customerName" | "cashierId" | "cashierName" | "jobId" | "services" | "totalAmount" | "paymentMethod" | "payments"
>;
type StatsItem = { productId?: string; productName?: string; qty?: number; lineTotal?: number; costPrice?: number };

export function statsDayKey(d: Date) {
  return dateInputValue(d);
}

const statsDocRef = (key: string) => doc(db, "counters", `day_${key}`);
const STATS_META_REF = () => doc(db, "counters", "dailyStatsMeta");

// Map keys: Firestore ids where there is one, otherwise the name prefixed so
// it can never be empty or look like a reserved __field__.
function statsKey(id: string | null | undefined, name: string | undefined, fallback: string) {
  return id || `n_${(name || "").trim() || fallback}`;
}

// What one sale adds to its day (plain numbers). Items carry the real FIFO
// cost price, so cogs matches what the Dashboard used to compute from saleItems.
function saleStatsContribution(sale: StatsSale, items: StatsItem[], when: Date): StatsNode {
  const total = sale.totalAmount || 0;
  const paidServices = (quick: boolean) =>
    (sale.services || []).reduce((t, sv) => t + (sv.chargeType === "paid" && !!sv.serviceId === quick ? sv.price || 0 : 0), 0);

  const byMethod: StatsNode = {};
  for (const sp of salePaymentSplits(sale as any)) {
    const m = sp.method || "other";
    byMethod[m] = ((byMethod[m] as number) || 0) + (sp.amount || 0);
  }

  const byProduct: StatsNode = {};
  for (const it of items) {
    const k = statsKey(it.productId, it.productName, "item");
    const e = (byProduct[k] as StatsNode) || { productId: it.productId || "", name: it.productName || "", qty: 0, revenue: 0, cost: 0 };
    e.qty = (e.qty as number) + (it.qty || 0);
    e.revenue = (e.revenue as number) + (it.lineTotal || 0);
    e.cost = (e.cost as number) + (it.costPrice || 0) * (it.qty || 0);
    byProduct[k] = e;
  }

  const node: StatsNode = {
    revenue: total,
    cogs:
      items.reduce((t, it) => t + (it.costPrice || 0) * (it.qty || 0), 0) +
      (sale.services || []).reduce((t, sv) => t + (sv.chargeType === "paid" ? sv.costPrice || 0 : 0), 0),
    orders: 1,
    itemsSold: items.reduce((t, it) => t + (it.qty || 0), 0),
    repairRevenue: sale.jobId ? total : 0,
    repairLines: paidServices(false),
    quickLines: paidServices(true),
    walkIns: !sale.customerId && !sale.customerName ? 1 : 0,
    byHour: { [`h${when.getHours()}`]: { revenue: total, count: 1 } },
    byMethod,
    byProduct,
    byStaff: {
      [statsKey(sale.cashierId, sale.cashierName, "staff")]: { name: sale.cashierName || "Unknown", revenue: total, count: 1 },
    },
  };
  if (sale.customerId || sale.customerName) {
    node.byCustomer = {
      [statsKey(sale.customerId, sale.customerName, "customer")]: { name: sale.customerName || "Customer", spend: total, visits: 1 },
    };
  }
  return node;
}

// target += src * sign (numbers added, labels copied, maps merged).
function addStats(target: StatsNode, src: StatsNode, sign = 1) {
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "number") target[k] = ((target[k] as number) || 0) + v * sign;
    else if (typeof v === "string") target[k] = v;
    else {
      if (typeof target[k] !== "object") target[k] = {};
      addStats(target[k] as StatsNode, v, sign);
    }
  }
  return target;
}

// Same shape with every number turned into increment(n) — for set(..., {merge}).
function toIncrements(src: StatsNode): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(src)) {
    out[k] = typeof v === "number" ? increment(v) : typeof v === "string" ? v : toIncrements(v);
  }
  return out;
}

function applySaleStats(tx: any, key: string, delta: StatsNode) {
  tx.set(statsDocRef(key), { date: key, ...toIncrements(delta) }, { merge: true });
}

// Day docs built in memory from raw sales + saleItems (cancelled sales excluded).
export function buildDailyStats(sales: any[], saleItems: any[]) {
  const itemsBySale = new Map<string, any[]>();
  for (const it of saleItems) {
    const list = itemsBySale.get(it.saleId) || [];
    list.push(it);
    itemsBySale.set(it.saleId, list);
  }
  const days: Record<string, StatsNode> = {};
  for (const s of sales) {
    if (s.status === "cancelled") continue;
    const when: Date | undefined = s.createdAt?.toDate?.();
    if (!when) continue;
    const key = statsDayKey(when);
    addStats((days[key] ||= { date: key }), saleStatsContribution(s, itemsBySale.get(s.id) || [], when));
  }
  return days;
}

export async function getRecentSales(max = 12) {
  const snap = await getDocs(query(collection(db, "sales"), orderBy("createdAt", "desc"), limit(max)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Bills not fully paid — normally a handful, so no date range needed.
export async function getUnsettledSales() {
  const snap = await getDocs(query(collection(db, "sales"), where("paymentStatus", "in", ["partial", "pending"])));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as any).filter((s) => s.status !== "cancelled");
}

export async function getDailyStatsMeta() {
  const snap = await getDoc(STATS_META_REF());
  return snap.exists() ? (snap.data() as { builtFrom: string }) : null;
}

// Only day docs carry a `date` field, so this range skips the other counters.
export async function getDailyStats(fromDate: Date) {
  const snap = await getDocs(query(collection(db, "counters"), where("date", ">=", statsDayKey(fromDate))));
  const days: Record<string, StatsNode> = {};
  for (const d of snap.docs) days[d.data().date] = d.data() as StatsNode;
  return days;
}

// One-time (per window) rebuild from the raw sales: overwrites every day doc
// from fromDate to today, then records that tracking covers that range. Run
// automatically by the Dashboard the first time it finds no summary yet.
export async function rebuildDailyStats(fromDate: Date) {
  const sales = await getSales({ fromDate });
  const saleItems = await getSaleItemsForSales(sales.map((s: any) => s.id));
  const days = buildDailyStats(sales, saleItems);

  const keys: string[] = [];
  for (let d = new Date(fromDate); d <= new Date(); d.setDate(d.getDate() + 1)) keys.push(statsDayKey(d));
  for (let i = 0; i < keys.length; i += 400) {
    const batch = writeBatch(db);
    for (const key of keys.slice(i, i + 400)) batch.set(statsDocRef(key), days[key] || { date: key });
    await batch.commit();
  }
  await setDoc(STATS_META_REF(), { builtFrom: statsDayKey(fromDate), builtAt: serverTimestamp() });
  return days;
}

export async function getSale(id: string) {
  const saleDoc = await getDoc(doc(db, "sales", id));
  if (!saleDoc.exists()) return null;
  const items = await getDocs(collection(db, "sales", id, "saleItems"));
  return {
    id: saleDoc.id,
    ...saleDoc.data(),
    items: items.docs.map((d) => d.data()),
  };
}

// Reverses a sale: restores product/batch/unit stock, undoes any loyalty points
// earned or redeemed, drops the warranties it created, and marks the sale
// "cancelled" (soft — the invoice and its items are kept for audit history).
export async function cancelSale(saleId: string, cancelledBy: { uid: string; name: string }, reason: string) {
  const saleRef = doc(db, "sales", saleId);
  const saleSnap = await getDoc(saleRef);
  if (!saleSnap.exists()) throw new Error("Bill not found");
  const sale = saleSnap.data() as SaleData & { invoiceNo: string; status?: string };
  if (sale.status === "cancelled") throw new Error("Bill is already cancelled");

  const itemsSnap = await getDocs(collection(db, "sales", saleId, "saleItems"));
  const items = itemsSnap.docs.map((d) => d.data() as SaleItem);

  const warrantySnap = await getDocs(query(collection(db, "warranties"), where("saleId", "==", saleId)));

  // Serialized items restore their exact batch via each unit; non-serialized
  // items restore via the batchAllocations recorded at checkout time (the
  // real batch(es) FIFO drew from). Sales made before batchAllocations existed
  // fall back to the cashier-selected batchId as a best-effort approximation.
  const batchTargets = new Map<string, { productId: string; batchId: string; qty: number }>();
  for (const item of items) {
    if (item.units && item.units.length > 0) {
      for (const u of item.units) {
        const key = `${item.productId}/${u.batchId}`;
        const t = batchTargets.get(key) ?? { productId: item.productId, batchId: u.batchId, qty: 0 };
        t.qty += 1;
        batchTargets.set(key, t);
      }
    } else if (item.batchAllocations && item.batchAllocations.length > 0) {
      for (const a of item.batchAllocations) {
        const key = `${item.productId}/${a.batchId}`;
        const t = batchTargets.get(key) ?? { productId: item.productId, batchId: a.batchId, qty: 0 };
        t.qty += a.qty;
        batchTargets.set(key, t);
      }
    } else if (item.batchId) {
      const key = `${item.productId}/${item.batchId}`;
      const t = batchTargets.get(key) ?? { productId: item.productId, batchId: item.batchId, qty: 0 };
      t.qty += item.qty;
      batchTargets.set(key, t);
    }
  }

  // Batches/units could have been deleted since the sale, so check existence up
  // front — a transaction update against a missing doc would abort the whole thing.
  const batchChecks = await Promise.all(
    Array.from(batchTargets.values()).map(async (t) => ({
      ...t,
      exists: (await getDoc(doc(db, "products", t.productId, "batches", t.batchId))).exists(),
    }))
  );
  const allUnits = items.flatMap((item) =>
    (item.units ?? []).map((u) => ({ productId: item.productId, unitId: u.unitId }))
  );
  const unitChecks = await Promise.all(
    allUnits.map(async (u) => ({
      ...u,
      exists: (await getDoc(doc(db, "products", u.productId, "units", u.unitId))).exists(),
    }))
  );

  const shiftRef = sale.shiftId ? doc(db, "shifts", sale.shiftId) : null;

  // A credit bill's money can have come in across several shifts (advance at
  // the POS, settlements later) — each one is taken back out of its own shift.
  const creditShiftMoney = new Map<string, SalePaymentSplit[]>();
  if (sale.isCredit) {
    for (const p of sale.creditPayments || []) {
      if (!p.shiftId) continue;
      const list = creditShiftMoney.get(p.shiftId) || [];
      list.push({ method: p.method, amount: p.amount });
      creditShiftMoney.set(p.shiftId, list);
    }
  }

  return runTransaction(db, async (tx) => {
    // Read before any write — a transaction's reads must all happen first.
    const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;
    const creditShiftSnaps = await Promise.all(
      Array.from(creditShiftMoney.keys()).map(async (id) => ({ id, snap: await tx.get(doc(db, "shifts", id)) }))
    );

    tx.update(saleRef, {
      status: "cancelled",
      cancelledAt: serverTimestamp(),
      cancelledById: cancelledBy.uid,
      cancelledByName: cancelledBy.name,
      cancelReason: reason || "",
    });

    // Reverse this sale's contribution to its shift's running totals so a
    // mid-shift cancellation doesn't leave cashSalesTotal (and therefore
    // expectedCash at close time) inflated by a sale that no longer counts.
    // Only applies if the shift is still open — once closed, expectedCash/
    // variance are already computed and frozen, so there's nothing to correct.
    const shiftUpdatesById = new Map<string, Record<string, any>>();
    const addShiftDelta = (id: string, field: string, amount: number) => {
      const u = shiftUpdatesById.get(id) || {};
      u[field] = increment(amount);
      shiftUpdatesById.set(id, u);
    };
    if (shiftSnap && shiftSnap.exists() && shiftSnap.data().status === "open") {
      addShiftDelta(shiftRef!.id, "salesCount", -1);
      if (!sale.isCredit) {
        for (const split of salePaymentSplits(sale)) {
          const field = shiftTotalsField(split.method);
          if (field) addShiftDelta(shiftRef!.id, field, -split.amount);
        }
      }
    }
    for (const { id, snap } of creditShiftSnaps) {
      if (!snap.exists() || snap.data().status !== "open") continue;
      const totals = new Map<string, number>();
      for (const split of creditShiftMoney.get(id) || []) {
        const field = shiftTotalsField(split.method);
        if (field) totals.set(field, (totals.get(field) || 0) + split.amount);
      }
      const u = shiftUpdatesById.get(id) || {};
      for (const [field, amount] of Array.from(totals.entries())) u[field] = increment(-amount);
      shiftUpdatesById.set(id, u);
    }
    for (const [id, u] of Array.from(shiftUpdatesById.entries())) {
      if (Object.keys(u).length > 0) tx.update(doc(db, "shifts", id), u);
    }

    // Mirror createSale's lifetime-totals bump so a cancelled sale stops counting.
    tx.set(doc(db, "counters", "salesStats"), {
      totalSalesCount: increment(-1),
      totalRevenue: increment(-sale.totalAmount),
    }, { merge: true });

    // Take it back out of the Dashboard summary for the day it was sold.
    const soldAt: Date | undefined = (sale as any).createdAt?.toDate?.();
    if (soldAt) {
      applySaleStats(tx, statsDayKey(soldAt), addStats({}, saleStatsContribution(sale, items, soldAt), -1));
    }

    for (const item of items) {
      // Sales only ever draw from Showroom Stock, so a cancellation always
      // restores into Showroom too.
      tx.update(doc(db, "products", item.productId), {
        totalStock: increment(item.qty),
        showroomStock: increment(item.qty),
        lowStockAlerted: false,
      });

      const mvRef = doc(collection(db, "stock_movements"));
      tx.set(mvRef, {
        productId: item.productId,
        type: "in",
        qty: item.qty,
        referenceId: saleId,
        referenceType: "sale_cancel",
        note: `Cancelled ${sale.invoiceNo}`,
        performedBy: cancelledBy.uid,
        performedByName: cancelledBy.name,
        location: "showroom",
        createdAt: serverTimestamp(),
      });
    }

    for (const b of batchChecks) {
      if (!b.exists) continue;
      tx.update(doc(db, "products", b.productId, "batches", b.batchId), {
        remainingQty: increment(b.qty),
        status: "active",
      });
    }

    for (const u of unitChecks) {
      if (!u.exists) continue;
      tx.update(doc(db, "products", u.productId, "units", u.unitId), {
        status: "in_stock",
        saleId: null,
        soldAt: null,
      });
    }

    if (sale.customerId) {
      const pointsEarned = Math.max(0, Math.floor((sale.subtotal - sale.discountAmount) / 100));
      const pointsRedeemed = sale.pointsRedeemed || 0;
      const delta = pointsRedeemed - pointsEarned;
      if (delta !== 0) {
        tx.update(doc(db, "customers", sale.customerId), { loyaltyPoints: increment(delta) });
      }
    }

    for (const w of warrantySnap.docs) {
      tx.delete(w.ref);
    }
  });
}

// Admin Edit: non-financial fields only — customer contact details, note,
// and the payment method label. No line items, quantities, or prices —
// those mistakes still go through Reverse Bill + re-sell, not a rewrite of
// a completed sale's financial record.
const SALE_EDITABLE_FIELDS = ["customerName", "customerPhone", "customerEmail", "note", "paymentMethod"] as const;

export async function adminUpdateSale(
  saleId: string,
  patch: {
    customerName?: string;
    customerPhone?: string;
    customerEmail?: string;
    note?: string;
    paymentMethod?: SalePaymentMethod;
  },
  performedBy: { uid: string; name: string }
) {
  return runTransaction(db, async (tx) => {
    const ref = doc(db, "sales", saleId);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Bill not found");
    const before = snap.data() as any;
    if (before.status === "cancelled") throw new Error("Cannot edit a cancelled bill");
    // Credit is a status, not a label: switching a bill in or out of credit
    // would leave its balance / shift money wrong, so it's never edited here.
    if (patch.paymentMethod && (before.isCredit || patch.paymentMethod === "credit")) {
      if (patch.paymentMethod !== before.paymentMethod) throw new Error("A credit bill's payment method can't be changed — record a payment instead.");
    }

    const changes = diffFields(before, patch, SALE_EDITABLE_FIELDS);
    if (changes.length > 0) tx.update(ref, { ...patch, updatedAt: serverTimestamp() });

    // Payment method and customer name feed the Dashboard summary's payment
    // mix / top customers, so move this sale's share from the old values to
    // the new ones (items are unchanged, so they're left out of both sides).
    const soldAt: Date | undefined = before.createdAt?.toDate?.();
    if (soldAt && changes.some((c) => c.field === "paymentMethod" || c.field === "customerName")) {
      const delta = addStats({}, saleStatsContribution(before, [], soldAt), -1);
      addStats(delta, saleStatsContribution({ ...before, ...patch }, [], soldAt));
      applySaleStats(tx, statsDayKey(soldAt), delta);
    }

    writeAuditLog(tx, {
      collectionName: "sales",
      docId: saleId,
      label: before.invoiceNo,
      changes,
      performedBy,
    });
  });
}

// Takes a payment against a credit bill (part or full). The money goes into
// the receiver's open shift under the method it was paid with, so the
// drawer count at close stays right; the bill flips to "paid" once the
// balance reaches zero.
export async function recordCreditPayment(
  saleId: string,
  payment: { amount: number; method: SalePaymentMethod; note?: string },
  receivedBy: { uid: string; name: string },
  shift: { id: string; shiftNo: string } | null
) {
  const amount = Math.round(Number(payment.amount) * 100) / 100;
  if (!(amount > 0)) throw new Error("Enter an amount greater than zero.");
  if (!shiftTotalsField(payment.method)) throw new Error("Pick how the customer paid.");

  return runTransaction(db, async (tx) => {
    const ref = doc(db, "sales", saleId);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Bill not found");
    const sale = snap.data() as any;
    if (sale.status === "cancelled") throw new Error("This bill has been reversed.");
    if (!sale.isCredit) throw new Error("This bill has no balance to pay.");

    const shiftRef = shift ? doc(db, "shifts", shift.id) : null;
    const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;
    if (shiftRef && (!shiftSnap!.exists() || shiftSnap!.data().status !== "open" || shiftSnap!.data().cashierId !== receivedBy.uid)) {
      throw new Error("Your shift is not open — reopen a shift before taking payment.");
    }

    const paidBefore = sale.amountPaid || 0;
    const balanceBefore = sale.balanceDue ?? Math.max(0, (sale.totalAmount || 0) - paidBefore);
    if (balanceBefore <= 0) throw new Error("This bill is already fully paid.");
    if (amount > balanceBefore) throw new Error(`Amount is more than the balance due (Rs. ${balanceBefore.toLocaleString()}).`);

    const balanceAfter = Math.round((balanceBefore - amount) * 100) / 100;
    const entry: CreditPayment = {
      amount,
      method: payment.method,
      paidAt: Timestamp.now(),
      receivedById: receivedBy.uid,
      receivedByName: receivedBy.name,
      shiftId: shift?.id ?? null,
      ...(shift?.shiftNo ? { shiftNo: shift.shiftNo } : {}),
      ...(payment.note?.trim() ? { note: payment.note.trim() } : {}),
    };

    tx.update(ref, {
      amountPaid: paidBefore + amount,
      balanceDue: balanceAfter,
      paymentStatus: balanceAfter <= 0 ? "paid" : "partial",
      creditPayments: [...(sale.creditPayments || []), entry],
      ...(balanceAfter <= 0 ? { settledAt: serverTimestamp() } : {}),
      updatedAt: serverTimestamp(),
    });

    if (shiftRef) {
      tx.update(shiftRef, { [shiftTotalsField(payment.method)!]: increment(amount) });
    }

    writeAuditLog(tx, {
      collectionName: "sales",
      docId: saleId,
      label: sale.invoiceNo,
      changes: [
        { field: sale.creditKind === "advance" ? "balancePayment" : "creditPayment", before: null, after: `Rs. ${amount.toLocaleString()} (${payment.method})` },
        { field: "balanceDue", before: balanceBefore, after: balanceAfter },
      ],
      performedBy: receivedBy,
    });

    return { balanceDue: balanceAfter };
  });
}

// Every credit bill still owed money (normally a short list).
export async function getOpenCreditSales() {
  const snap = await getDocs(query(collection(db, "sales"), where("isCredit", "==", true)));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as any)
    .filter((s) => s.status !== "cancelled" && (s.balanceDue ?? 0) > 0);
}

// Every credit / advance bill, settled or not — Finance needs the payments
// received in a date range even when the bill itself is older than the range.
export async function getCreditSales() {
  const snap = await getDocs(query(collection(db, "sales"), where("isCredit", "==", true)));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as any)
    .filter((s) => s.status !== "cancelled");
}

// ─── QUOTATIONS ───────────────────────────────────────────────────────────────
// Quotations are informational only — unlike sales they never touch stock,
// so creation/update is plain document writes instead of stock-aware transactions.

export interface QuotationItemData {
  productId?: string | null;
  productName: string;
  sku?: string;
  qty: number;
  unitPrice: number;
  discount: number;
  lineTotal: number;
}

export interface QuotationData {
  customerId?: string | null;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  preparedById: string;
  preparedByName: string;
  items: QuotationItemData[];
  subtotal: number;
  discountAmount: number;
  totalAmount: number;
  validUntil: Date;
  note?: string;
}

export async function createQuotation(data: QuotationData) {
  return runTransaction(db, async (tx) => {
    const counterRef = doc(db, "counters", "quotation");
    const counterDoc = await tx.get(counterRef);
    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const quotationNo = `QUO-${String(next).padStart(5, "0")}`;

    const quotationRef = doc(collection(db, "quotations"));
    tx.set(quotationRef, {
      ...data,
      quotationNo,
      status: "sent",
      createdAt: serverTimestamp(),
    });

    return { quotationId: quotationRef.id, quotationNo };
  });
}

export async function getQuotations(opts?: DateRange) {
  const snap = await getDocs(query(collection(db, "quotations"), ...createdAtRange(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getQuotation(id: string) {
  const snap = await getDoc(doc(db, "quotations", id));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function updateQuotation(id: string, data: Partial<QuotationData>) {
  return updateDoc(doc(db, "quotations", id), { ...data, updatedAt: serverTimestamp() });
}

export async function updateQuotationStatus(id: string, status: string) {
  return updateDoc(doc(db, "quotations", id), { status, updatedAt: serverTimestamp() });
}

export async function deleteQuotation(id: string) {
  return deleteDoc(doc(db, "quotations", id));
}

// ─── JOBS (service job notes) ─────────────────────────────────────────────────
// Job intake is informational only — like quotations it never touches stock,
// so creation is a plain document write plus a counter transaction for the
// job number. Every status change (Pending/Ongoing/Done/Can't Repair) is
// recorded as an entry in the jobs/{id}/statusHistory subcollection instead
// of just overwriting the job doc, so the full "who changed what, and when"
// audit trail required for job reporting is preserved.

export interface JobData {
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
  estimatedCost: number;
  estimatedCostMax?: number | null;
  advancePaid: number;
  expectedDeliveryDate?: Date | null;
}

const JOB_NO_PATTERN = /^JOB-(\d+)$/i;

function formatJobNo(n: number) {
  return `JOB-${String(n).padStart(4, "0")}`;
}

// Preview of the number createJob() will assign if no custom number is given.
// Only a hint for the New Job form — the real number is claimed inside the
// createJob transaction, so two staff opening the form at once still get
// distinct numbers.
export async function getNextJobNo() {
  const counterDoc = await getDoc(doc(db, "counters", "job"));
  const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
  return formatJobNo(current + 1);
}

// customJobNo: a number typed in by staff (e.g. continuing a paper job-book
// sequence). Omit it to auto-generate from the counter. A custom number in
// the JOB-0000 format that is ahead of the counter moves the counter up to
// it, so later auto numbers never collide with it.
export async function createJob(data: JobData, customJobNo?: string) {
  const custom = customJobNo?.trim().toUpperCase() || "";
  if (custom) {
    const dup = await getDocs(query(collection(db, "jobs"), where("jobNo", "==", custom), limit(1)));
    if (!dup.empty) throw new Error(`Job number ${custom} is already in use.`);
  }

  return runTransaction(db, async (tx) => {
    const counterRef = doc(db, "counters", "job");
    const counterDoc = await tx.get(counterRef);
    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;

    let jobNo: string;
    if (custom) {
      jobNo = custom;
      const m = custom.match(JOB_NO_PATTERN);
      if (m && Number(m[1]) > current) tx.set(counterRef, { value: Number(m[1]) });
    } else {
      const next = current + 1;
      tx.set(counterRef, { value: next });
      jobNo = formatJobNo(next);
    }

    const jobRef = doc(collection(db, "jobs"));
    const jobData = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
    tx.set(jobRef, {
      ...jobData,
      jobNo,
      status: "pending",
      repairCost: null,
      createdAt: serverTimestamp(),
    });

    const historyRef = doc(collection(db, "jobs", jobRef.id, "statusHistory"));
    tx.set(historyRef, {
      status: "pending",
      note: "Job received",
      repairCost: null,
      updatedById: data.receivedById,
      updatedByName: data.receivedByName,
      createdAt: serverTimestamp(),
    });

    return { jobId: jobRef.id, jobNo };
  });
}

// Pass a date range wherever possible — without one this reads every job
// ever recorded, and that cost grows forever.
export async function getJobs(opts?: { fromDate?: Date; toDate?: Date }) {
  const snap = await getDocs(query(collection(db, "jobs"), ...jobConstraints(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// Jobs still in the shop (not yet delivered / written off). This set stays
// roughly the size of the workbench, not the size of the job history.
export const ACTIVE_JOB_STATUSES: JobStatus[] = ["pending", "ongoing", "done", "ready"];

export async function getJobsByStatus(statuses: JobStatus[]) {
  const snap = await getDocs(query(collection(db, "jobs"), where("status", "in", statuses)));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as any)
    .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
}

export async function getJobsReturnedSince(fromDate: Date) {
  const snap = await getDocs(
    query(collection(db, "jobs"), where("dateReturned", ">=", Timestamp.fromDate(fromDate)))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// One aggregation query per status — billed at ~1 read per 1,000 jobs
// counted, instead of reading every job doc just to tally them.
export async function getJobStatusCounts() {
  const statuses: JobStatus[] = ["pending", "ongoing", "done", "ready", "delivered", "unrepairable"];
  const counts = await Promise.all(
    statuses.map((s) => getCountFromServer(query(collection(db, "jobs"), where("status", "==", s))))
  );
  return Object.fromEntries(statuses.map((s, i) => [s, counts[i].data().count])) as Record<JobStatus, number>;
}

export interface JobFilters {
  status?: JobStatus;
  fromDate?: Date;
  toDate?: Date;
}

// status + createdAt range/order needs the composite index
// jobs (status ASC, createdAt DESC) — see firestore.indexes.json.
function jobConstraints(f?: JobFilters): QueryConstraint[] {
  const c: QueryConstraint[] = [];
  if (f?.status) c.push(where("status", "==", f.status));
  if (f?.fromDate) c.push(where("createdAt", ">=", Timestamp.fromDate(f.fromDate)));
  if (f?.toDate) c.push(where("createdAt", "<=", Timestamp.fromDate(f.toDate)));
  c.push(orderBy("createdAt", "desc"));
  return c;
}

// One page of the Jobs list, fetched from the server — costs pageSize reads
// no matter how many jobs exist. Pass the previous page's cursor to continue.
export async function getJobsPage(f: JobFilters, pageSize: number, after?: QueryDocumentSnapshot | null) {
  const constraints = [...jobConstraints(f)];
  if (after) constraints.push(startAfter(after));
  constraints.push(limit(pageSize));
  const snap = await getDocs(query(collection(db, "jobs"), ...constraints));
  return {
    rows: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
    cursor: snap.docs.length ? snap.docs[snap.docs.length - 1] : null,
  };
}

export async function countJobs(f: JobFilters) {
  const snap = await getCountFromServer(query(collection(db, "jobs"), ...jobConstraints(f)));
  return snap.data().count;
}

// Server-side job lookup by job number (exact, "123" → JOB-0123), phone
// prefix, or customer-name prefix.
export async function searchJobs(term: string, max = 20) {
  const t = term.trim();
  if (t.length < 2) return [];
  const jobNos = new Set([t.toUpperCase()]);
  const digits = t.replace(/^JOB-?/i, "");
  if (/^\d+$/.test(digits)) {
    jobNos.add(formatJobNo(Number(digits)));
    jobNos.add(`JOB-${digits.padStart(5, "0")}`); // older 5-digit numbers
  }
  const queries = [
    query(collection(db, "jobs"), where("jobNo", "in", Array.from(jobNos)), limit(max)),
    ...prefixVariants(t).map((v) => prefixQuery("jobs", "customerName", v, max)),
    prefixQuery("jobs", "customerPhone", t, max),
    prefixQuery("jobs", "customerPhone2", t, max),
  ];
  const snaps = await Promise.all(queries.map((q) => getDocs(q)));
  const byId = new Map<string, any>();
  for (const snap of snaps) for (const d of snap.docs) byId.set(d.id, { id: d.id, ...d.data() });
  return Array.from(byId.values())
    .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))
    .slice(0, max);
}

export async function getJob(id: string) {
  const jobDoc = await getDoc(doc(db, "jobs", id));
  if (!jobDoc.exists()) return null;
  const history = await getDocs(
    query(collection(db, "jobs", id, "statusHistory"), orderBy("createdAt", "desc"))
  );
  return {
    id: jobDoc.id,
    ...jobDoc.data(),
    statusHistory: history.docs.map((d) => ({ id: d.id, ...d.data() })),
  };
}

// Jobs in the report's date range, each carrying its full statusHistory —
// powers the job report (every processing activity in one shot). Costs ~2
// reads per job in range, so an open-ended range reads the whole history.
export async function getAllJobsWithHistory(f?: JobFilters) {
  const jobs = await getJobs(f);
  return Promise.all(
    jobs.map(async (job: any) => {
      const history = await getDocs(
        query(collection(db, "jobs", job.id, "statusHistory"), orderBy("createdAt", "asc"))
      );
      return { ...job, statusHistory: history.docs.map((d) => ({ id: d.id, ...d.data() })) };
    })
  );
}

export async function updateJobStatus(
  jobId: string,
  change: { status: JobStatus; note?: string; repairCost?: number | null },
  updatedBy: { uid: string; name: string }
) {
  return runTransaction(db, async (tx) => {
    const jobRef = doc(db, "jobs", jobId);
    const jobSnap = await tx.get(jobRef);
    if (!jobSnap.exists()) throw new Error("Job not found");

    const patch: Record<string, any> = { status: change.status, updatedAt: serverTimestamp() };
    if (change.repairCost !== undefined) patch.repairCost = change.repairCost;
    if (change.status === "delivered") patch.dateReturned = serverTimestamp();
    tx.update(jobRef, patch);

    const historyRef = doc(collection(db, "jobs", jobId, "statusHistory"));
    tx.set(historyRef, {
      status: change.status,
      note: change.note || "",
      repairCost: change.repairCost ?? null,
      updatedById: updatedBy.uid,
      updatedByName: updatedBy.name,
      createdAt: serverTimestamp(),
    });
  });
}

// Admin Edit: corrects any job detail entered at intake (customer/device/
// fault/technician/cost fields). Deliberately excludes jobNo, status,
// repairCost, dateReturned, receivedById/Name, createdAt — status/repairCost
// changes stay on the updateJobStatus + statusHistory path above, since that
// already has its own dedicated audit trail. Every field here is safe to
// correct because Jobs never touch stock.
const JOB_EDITABLE_FIELDS = [
  "customerName", "customerCompany", "customerAddress", "customerCity", "customerPhone", "customerPhone2", "customerEmail",
  "deviceType", "deviceTypeOther", "brand", "model", "serialNo", "color", "parts",
  "faultDescription", "accessories", "accessoriesOther", "physicalCondition", "specialNotes",
  "assignedTechnicianId", "assignedTechnicianName", "services",
  "estimatedCost", "estimatedCostMax", "advancePaid", "expectedDeliveryDate",
] as const;

export async function adminUpdateJob(
  jobId: string,
  patch: Partial<Record<(typeof JOB_EDITABLE_FIELDS)[number], any>>,
  performedBy: { uid: string; name: string }
) {
  return runTransaction(db, async (tx) => {
    const jobRef = doc(db, "jobs", jobId);
    const jobSnap = await tx.get(jobRef);
    if (!jobSnap.exists()) throw new Error("Job not found");
    const before = jobSnap.data() as any;

    const changes = diffFields(before, patch, JOB_EDITABLE_FIELDS);
    if (changes.length > 0) {
      tx.update(jobRef, { ...patch, updatedAt: serverTimestamp() });
    }
    writeAuditLog(tx, {
      collectionName: "jobs",
      docId: jobId,
      label: before.jobNo,
      changes,
      performedBy,
    });
  });
}

// Permanently removes a job, its statusHistory entries, and records who did
// it in the auditLog — all in one atomic batch. Refuses jobs already linked
// to a salary commission payment, since deleting one would leave that
// payment pointing at a job that no longer exists.
export async function deleteJob(jobId: string, performedBy: { uid: string; name: string }) {
  const jobRef = doc(db, "jobs", jobId);
  const jobSnap = await getDoc(jobRef);
  if (!jobSnap.exists()) throw new Error("Job not found");
  const job = jobSnap.data() as any;
  if (job.commissionPaymentId) {
    throw new Error(`${job.jobNo} is linked to a salary commission payment — delete that payment first.`);
  }
  const history = await getDocs(collection(db, "jobs", jobId, "statusHistory"));

  const batch = writeBatch(db);
  history.docs.forEach((d) => batch.delete(d.ref));
  batch.delete(jobRef);
  batch.set(doc(collection(db, "auditLog")), {
    collectionName: "jobs",
    docId: jobId,
    label: job.jobNo,
    action: "delete",
    changes: [
      { field: "deleted", before: `${job.jobNo} · ${job.customerName || ""}`.trim(), after: null },
    ],
    performedById: performedBy.uid,
    performedByName: performedBy.name,
    createdAt: serverTimestamp(),
  });
  await batch.commit();
}

// ─── STOCK MOVEMENTS ──────────────────────────────────────────────────────────

export async function getStockMovements(opts?: {
  productId?: string;
  fromDate?: Date;
  toDate?: Date;
  referenceTypes?: string[];
}) {
  const constraints = [];
  if (opts?.productId) constraints.push(where("productId", "==", opts.productId));
  if (opts?.fromDate) constraints.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(
    query(collection(db, "stock_movements"), ...constraints, orderBy("createdAt", "desc"))
  );
  let movements = snap.docs.map((d) => ({ id: d.id, ...d.data() })) as any[];
  if (opts?.referenceTypes && opts.referenceTypes.length > 0) {
    movements = movements.filter((m) => opts.referenceTypes!.includes(m.referenceType));
  }
  return movements;
}

// ─── AUDIT LOG (Admin Edit trail) ──────────────────────────────────────────────

export async function getAuditLog(opts?: { collectionName?: string; fromDate?: Date; toDate?: Date }) {
  const constraints = [];
  if (opts?.collectionName) constraints.push(where("collectionName", "==", opts.collectionName));
  if (opts?.fromDate) constraints.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(query(collection(db, "auditLog"), ...constraints, orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// ─── GRN (GOODS RECEIVED NOTE) ────────────────────────────────────────────────
// Formal intake of newly purchased stock. Every line item lands in the GRN's
// chosen location (Stores by default). Stores items are only sellable via POS
// once Transferred to Showroom; Showroom items are sellable immediately.

export interface GrnItemData {
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  costPrice: number;
  sellingPrice?: number | null;
  serials?: string[];
  note?: string;
}

export interface GrnData {
  supplierId?: string | null;
  supplierName?: string;
  receivedById: string;
  receivedByName: string;
  note?: string;
  location?: StockLocation;
  items: GrnItemData[];
}

export async function createGrn(data: GrnData): Promise<{ grnId: string; grnNo: string; totalCost: number }> {
  for (const item of data.items) {
    if (item.costPrice <= 0) throw new Error(`Cost price for "${item.productName}" must be greater than zero`);
    if (item.sellingPrice != null && item.sellingPrice < 0) throw new Error(`Selling price for "${item.productName}" cannot be negative`);
  }
  const totalCost = data.items.reduce((sum, item) => sum + item.costPrice * (item.serials?.length ?? item.qty), 0);
  const location: StockLocation = data.location ?? "stores";

  return runTransaction(db, async (tx) => {
    const counterRef = doc(db, "counters", "grn");
    const supplierRef = data.supplierId ? doc(db, "suppliers", data.supplierId) : null;
    const [counterDoc, supplierSnap] = await Promise.all([
      tx.get(counterRef),
      supplierRef ? tx.get(supplierRef) : Promise.resolve(null),
    ]);
    if (supplierRef && !supplierSnap!.exists()) throw new Error("Supplier no longer exists");

    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const grnNo = `GRN-${String(next).padStart(5, "0")}`;

    const grnRef = doc(collection(db, "grns"));
    tx.set(grnRef, {
      supplierId: data.supplierId ?? null,
      supplierName: data.supplierName ?? "",
      totalCost,
      receivedById: data.receivedById,
      receivedByName: data.receivedByName,
      note: data.note ?? "",
      location,
      grnNo,
      createdAt: serverTimestamp(),
    });

    if (supplierRef) {
      const supplier = supplierSnap!.data() as { totalPayable?: number; amountPaid?: number };
      const totalPayableAfter = (supplier.totalPayable ?? 0) + totalCost;
      const amountPaid = supplier.amountPaid ?? 0;
      const balanceAfter = totalPayableAfter - amountPaid;
      tx.update(supplierRef, {
        totalPayable: totalPayableAfter,
        balance: balanceAfter,
        paymentStatus: computeSupplierPaymentStatus(totalPayableAfter, balanceAfter),
      });
    }

    for (const item of data.items) {
      const qty = item.serials?.length ?? item.qty;
      const batchRef = doc(collection(db, "products", item.productId, "batches"));
      tx.set(batchRef, {
        costPrice: item.costPrice,
        sellingPrice: item.sellingPrice ?? null,
        totalQty: qty,
        remainingQty: qty,
        supplierId: data.supplierId ?? null,
        note: item.note ?? `Received via ${grnNo}`,
        status: "active",
        location,
        receivedAt: serverTimestamp(),
      });

      for (const serialNumber of item.serials ?? []) {
        const unitRef = doc(collection(db, "products", item.productId, "units"));
        tx.set(unitRef, {
          serialNumber,
          batchId: batchRef.id,
          costPrice: item.costPrice,
          sellingPrice: item.sellingPrice ?? null,
          status: "in_stock",
          location,
          createdAt: serverTimestamp(),
        });
      }

      tx.update(doc(db, "products", item.productId), {
        totalStock: increment(qty),
        [location === "showroom" ? "showroomStock" : "storesStock"]: increment(qty),
        lowStockAlerted: false,
      });

      const itemRef = doc(collection(db, "grns", grnRef.id, "grnItems"));
      tx.set(itemRef, {
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        qty,
        costPrice: item.costPrice,
        sellingPrice: item.sellingPrice ?? null,
        serials: item.serials ?? [],
        batchId: batchRef.id,
      });

      const mvRef = doc(collection(db, "stock_movements"));
      tx.set(mvRef, {
        productId: item.productId,
        type: "in",
        qty,
        referenceId: grnRef.id,
        referenceType: "grn",
        note: `Received via ${grnNo}`,
        performedBy: data.receivedById,
        performedByName: data.receivedByName,
        location,
        supplierName: data.supplierName ?? "",
        createdAt: serverTimestamp(),
      });
    }

    return { grnId: grnRef.id, grnNo, totalCost };
  });
}

export async function getGrns(opts?: DateRange) {
  const snap = await getDocs(query(collection(db, "grns"), ...createdAtRange(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getGrn(id: string) {
  const grnDoc = await getDoc(doc(db, "grns", id));
  if (!grnDoc.exists()) return null;
  const items = await getDocs(collection(db, "grns", id, "grnItems"));
  return { id: grnDoc.id, ...grnDoc.data(), items: items.docs.map((d) => ({ id: d.id, ...d.data() })) };
}

// Admin Edit: supplier/note/per-item cost & selling price, plus correcting a
// line's quantity or removing a wrongly-entered line. Everything createGrn
// posted is kept in sync automatically, in one transaction:
//
//  • Stock — a GRN line's stock lives in its own batch plus, once Transferred
//    to Showroom, the Showroom batches created from it (sourceBatchId). A qty
//    reduction / removal takes stock back from those batches (GRN batch
//    first), adjusts the product's per-location stock and logs "grn_edit"
//    stock movements. Only stock that still physically exists can be taken
//    back: a line can't go below what was already sold / stocked out, and a
//    serialized line can only be removed while every unit is still in stock
//    (Stores or Showroom). A serialized line's qty is defined by its serials,
//    so it can be removed but not re-quantified.
//  • Money — GRN totalCost changes by Σ(new qty × new cost − old qty × old
//    cost) over the edited lines, so qty, cost price and removals all flow
//    through. The supplier's totalPayable / balance / paymentStatus moves by
//    the same amount; if the supplier itself is changed, the whole GRN
//    amount moves from the old supplier to the new one. A reduction can leave
//    a supplier's balance negative (they've been overpaid = credit).
const GRN_EDITABLE_FIELDS = ["supplierId", "supplierName", "note"] as const;
const GRN_ITEM_EDITABLE_FIELDS = ["costPrice", "sellingPrice"] as const;

export interface GrnItemPatch {
  id: string;
  costPrice?: number;
  sellingPrice?: number | null;
  qty?: number;
  remove?: boolean;
}

export async function adminUpdateGrn(
  grnId: string,
  patch: {
    supplierId?: string | null;
    supplierName?: string;
    note?: string;
    items?: GrnItemPatch[];
  },
  performedBy: { uid: string; name: string }
) {
  for (const p of patch.items ?? []) {
    if (p.costPrice != null && !(p.costPrice > 0)) throw new Error("Cost price must be greater than zero");
    if (p.sellingPrice != null && p.sellingPrice < 0) throw new Error("Selling price cannot be negative");
    if (p.qty != null && (!Number.isInteger(p.qty) || p.qty < 1)) {
      throw new Error("Quantity must be a whole number of at least 1 — use Remove to delete a line");
    }
  }

  // Non-transactional discovery (transactions can't run queries), re-read
  // inside the tx: for a qty change / removal, the Showroom batches that were
  // Transferred out of the line's batch; for a serialized removal, its units.
  const discovered = await Promise.all(
    (patch.items ?? []).map(async (p) => {
      const empty = { childBatchIds: [] as string[], unitIds: [] as string[] };
      if (!p.remove && p.qty == null) return empty;
      const item = (await getDoc(doc(db, "grns", grnId, "grnItems", p.id))).data() as any;
      if (!item?.batchId) return empty;
      if (item.serials?.length > 0) {
        if (!p.remove) return empty;
        const units = await getDocs(
          query(collection(db, "products", item.productId, "units"), where("batchId", "==", item.batchId))
        );
        return { ...empty, unitIds: units.docs.map((d) => d.id) };
      }
      const children = await getDocs(
        query(collection(db, "products", item.productId, "batches"), where("sourceBatchId", "==", item.batchId))
      );
      return { ...empty, childBatchIds: children.docs.map((d) => d.id) };
    })
  );

  return runTransaction(db, async (tx) => {
    // ---- Reads (all before any write) ----
    const grnRef = doc(db, "grns", grnId);
    const grnSnap = await tx.get(grnRef);
    if (!grnSnap.exists()) throw new Error("GRN not found");
    const before = grnSnap.data() as any;
    const grnLocation: StockLocation = before.location ?? "stores";

    const itemRefs = (patch.items ?? []).map((i) => doc(db, "grns", grnId, "grnItems", i.id));
    const itemSnaps = await Promise.all(itemRefs.map((r) => tx.get(r)));
    const itemData = itemSnaps.map((s) => (s.exists() ? (s.data() as any) : null));
    const qtyTouched = (i: number) => {
      const p = patch.items![i];
      const d = itemData[i];
      return !!d && !d.removed && (!!p.remove || (p.qty != null && p.qty !== d.qty));
    };

    // [GRN line batch, ...Showroom batches transferred from it]
    const batchSnaps = await Promise.all(
      itemData.map((d, i) =>
        qtyTouched(i) && d.batchId
          ? Promise.all(
              [d.batchId, ...discovered[i].childBatchIds].map((id) => tx.get(doc(db, "products", d.productId, "batches", id)))
            )
          : Promise.resolve([] as any[])
      )
    );
    const unitSnaps = await Promise.all(
      itemData.map((d, i) =>
        qtyTouched(i)
          ? Promise.all(discovered[i].unitIds.map((uid) => tx.get(doc(db, "products", d.productId, "units", uid))))
          : Promise.resolve([] as any[])
      )
    );

    const oldSupplierId: string | null = before.supplierId ?? null;
    const newSupplierId: string | null = patch.supplierId !== undefined ? patch.supplierId : oldSupplierId;
    const supplierChanged = oldSupplierId !== newSupplierId;
    const oldSupplierRef = oldSupplierId ? doc(db, "suppliers", oldSupplierId) : null;
    const newSupplierRef = newSupplierId ? doc(db, "suppliers", newSupplierId) : null;
    const oldSupplierSnap = oldSupplierRef ? await tx.get(oldSupplierRef) : null;
    const newSupplierSnap = newSupplierRef
      ? supplierChanged ? await tx.get(newSupplierRef) : oldSupplierSnap
      : null;
    if (supplierChanged && newSupplierRef && !newSupplierSnap!.exists()) throw new Error("Selected supplier no longer exists");

    // ---- Plan every qty change / removal before issuing any writes ----
    type BatchWrite = { ref: any; data: Record<string, any> };
    type QtyPlan = {
      oldQty: number;
      newQty: number;
      batchWrites: BatchWrite[];
      unitRefs: any[];
      stockDelta: Record<StockLocation, number>; // per location, signed
    };
    const plans = new Map<number, QtyPlan>();

    (patch.items ?? []).forEach((p, i) => {
      const item = itemData[i];
      if (!item) throw new Error("A GRN item no longer exists — reload and try again");
      if (item.removed) {
        if (p.remove || p.qty != null) throw new Error(`"${item.productName}" was already removed from this GRN`);
        return;
      }
      if (!qtyTouched(i)) return;

      const oldQty: number = item.qty;
      const newQty = p.remove ? 0 : (p.qty as number);
      const stockDelta: Record<StockLocation, number> = { stores: 0, showroom: 0 };
      const batchWrites: BatchWrite[] = [];

      const [lineSnap, ...childSnaps] = batchSnaps[i];
      if (!lineSnap || !lineSnap.exists()) {
        throw new Error(`Stock batch for "${item.productName}" was not found — can't change its quantity`);
      }
      const lineBatch = lineSnap.data() as any;

      if (item.serials?.length > 0) {
        if (!p.remove) throw new Error(`"${item.productName}" is serialized — its quantity can't be changed, only removed`);
        const units = unitSnaps[i].map((u: any) => (u.exists() ? (u.data() as any) : null));
        const notInStock = units.filter((u: any) => !u || u.status !== "in_stock");
        if (units.length !== item.serials.length || notInStock.length > 0) {
          throw new Error(
            `Can't remove "${item.productName}" — ${notInStock.length || "some"} unit(s) were already sold, issued or deleted. Use Stock Out instead.`
          );
        }
        // Serial Transfers move the unit, not the batch — so count by unit location.
        units.forEach((u: any) => { stockDelta[(u.location ?? "stores") as StockLocation] -= 1; });
        batchWrites.push({ ref: lineSnap.ref, data: { remainingQty: 0, totalQty: 0, status: "voided" } });
        plans.set(i, { oldQty, newQty, batchWrites, unitRefs: unitSnaps[i].map((u: any) => u.ref), stockDelta });
        return;
      }

      // Non-serialized: stock still held = GRN batch + Showroom batches transferred from it.
      const holdings = [lineSnap, ...childSnaps.filter((s: any) => s.exists())].map((s: any) => ({
        ref: s.ref,
        isLine: s.ref.id === lineSnap.ref.id,
        data: s.data() as any,
        location: ((s.data() as any).location ?? "stores") as StockLocation,
      }));
      const held = holdings.reduce((sum, h) => sum + Math.max(0, h.data.remainingQty ?? 0), 0);
      const used = Math.max(0, oldQty - held);

      if (newQty > oldQty) {
        const add = newQty - oldQty;
        const remainingAfter = (lineBatch.remainingQty ?? 0) + add;
        batchWrites.push({
          ref: lineSnap.ref,
          data: { totalQty: (lineBatch.totalQty ?? oldQty) + add, remainingQty: remainingAfter, status: "active" },
        });
        stockDelta[(lineBatch.location ?? grnLocation) as StockLocation] += add;
      } else {
        if (newQty < used) {
          throw new Error(
            p.remove
              ? `Can't remove "${item.productName}" — ${used} of ${oldQty} already sold / stocked out. Reduce qty to ${used} instead.`
              : `"${item.productName}" can't go below ${used} — that many were already sold / stocked out.`
          );
        }
        // Removal takes back everything still held; a reduction just the difference.
        let toTake = p.remove ? held : oldQty - newQty;
        for (const h of holdings) {
          const remaining = Math.max(0, h.data.remainingQty ?? 0);
          const take = Math.min(toTake, remaining);
          toTake -= take;
          const remainingAfter = remaining - take;
          if (p.remove) {
            batchWrites.push({ ref: h.ref, data: { remainingQty: 0, totalQty: 0, status: "voided" } });
          } else if (take > 0 || h.isLine) {
            batchWrites.push({
              ref: h.ref,
              data: {
                // The GRN batch's totalQty mirrors the corrected received qty;
                // Showroom batches shrink by what was taken back from them.
                totalQty: h.isLine
                  ? Math.max(remainingAfter, (h.data.totalQty ?? oldQty) - (oldQty - newQty))
                  : Math.max(remainingAfter, (h.data.totalQty ?? 0) - take),
                remainingQty: remainingAfter,
                status: remainingAfter <= 0 ? "depleted" : "active",
              },
            });
          }
          stockDelta[h.location] -= take;
        }
      }
      plans.set(i, { oldQty, newQty, batchWrites, unitRefs: [], stockDelta });
    });

    // ---- Writes ----
    const changes = diffFields(before, patch, GRN_EDITABLE_FIELDS);
    const headerChanged = changes.length > 0;
    let costDelta = 0;

    (patch.items ?? []).forEach((itemPatch, i) => {
      const itemBefore = itemData[i];
      if (itemBefore.removed) return;
      const plan = plans.get(i);
      const oldCost = itemBefore.costPrice ?? 0;
      const newCost = itemPatch.remove ? oldCost : itemPatch.costPrice ?? oldCost;
      const oldQty = itemBefore.qty ?? 0;
      const newQty = plan ? plan.newQty : oldQty;
      costDelta += newQty * newCost - oldQty * oldCost;

      if (plan) {
        plan.batchWrites.forEach((w) => tx.update(w.ref, w.data));
        // Deleted rather than flagged: getUnitsBySerialNumbers() matches by
        // serial alone, so a leftover doc would collide when the same serial
        // is re-received on a corrected GRN.
        plan.unitRefs.forEach((ref) => tx.delete(ref));

        if (itemPatch.remove) {
          tx.update(itemRefs[i], { removed: true, removedAt: serverTimestamp(), removedByName: performedBy.name });
          changes.push({ field: `items.${itemBefore.productName}`, before: `qty ${plan.oldQty}`, after: "removed" });
        } else {
          tx.update(itemRefs[i], { qty: plan.newQty });
          changes.push({ field: `items.${itemBefore.productName}.qty`, before: plan.oldQty, after: plan.newQty });
        }

        const { stores, showroom } = plan.stockDelta;
        if (stores !== 0 || showroom !== 0) {
          tx.update(doc(db, "products", itemBefore.productId), {
            totalStock: increment(stores + showroom),
            ...(stores !== 0 ? { storesStock: increment(stores) } : {}),
            ...(showroom !== 0 ? { showroomStock: increment(showroom) } : {}),
            ...(stores + showroom > 0 ? { lowStockAlerted: false } : {}),
          });
        }
        (["stores", "showroom"] as StockLocation[]).forEach((loc) => {
          if (plan.stockDelta[loc] === 0) return;
          tx.set(doc(collection(db, "stock_movements")), {
            productId: itemBefore.productId,
            type: "adjustment",
            qty: plan.stockDelta[loc],
            referenceId: grnId,
            referenceType: "grn_edit",
            note: itemPatch.remove
              ? `Removed from ${before.grnNo} (entered by mistake)`
              : `${before.grnNo} qty corrected ${plan.oldQty} → ${plan.newQty}`,
            performedBy: performedBy.uid,
            performedByName: performedBy.name,
            location: loc,
            supplierName: before.supplierName ?? "",
            createdAt: serverTimestamp(),
          });
        });

        if (itemPatch.remove) return; // no price edits on a removed line
      }

      const itemChanges = diffFields(itemBefore, itemPatch, GRN_ITEM_EDITABLE_FIELDS);
      if (itemChanges.length > 0) {
        tx.update(itemRefs[i], {
          costPrice: newCost,
          sellingPrice: itemPatch.sellingPrice !== undefined ? itemPatch.sellingPrice : itemBefore.sellingPrice,
        });
        // Keep the batch this GRN line created in sync — allocateFifo() reads
        // batch.costPrice for every sale's cost basis, so a cost correction
        // here that never reached the batch would silently never affect COGS.
        if (itemBefore.batchId) {
          tx.update(doc(db, "products", itemBefore.productId, "batches", itemBefore.batchId), {
            costPrice: newCost,
            sellingPrice: itemPatch.sellingPrice !== undefined ? itemPatch.sellingPrice : itemBefore.sellingPrice,
          });
        }
        changes.push(...itemChanges.map((c) => ({ ...c, field: `items.${itemBefore.productName}.${c.field}` })));
      }
    });

    const totalCostBefore = before.totalCost ?? 0;
    const totalCostAfter = totalCostBefore + costDelta;
    if (headerChanged || costDelta !== 0) {
      tx.update(grnRef, {
        supplierId: newSupplierId,
        supplierName: patch.supplierName !== undefined ? patch.supplierName : before.supplierName,
        note: patch.note !== undefined ? patch.note : before.note,
        totalCost: totalCostAfter,
        updatedAt: serverTimestamp(),
      });
      if (costDelta !== 0) changes.push({ field: "totalCost", before: totalCostBefore, after: totalCostAfter });
    }

    // Supplier balances: same supplier → shift by costDelta; supplier changed
    // → the old one is no longer owed this GRN, the new one owes all of it.
    const applySupplierDelta = (ref: ReturnType<typeof doc>, snap: any, delta: number) => {
      if (delta === 0 || !snap?.exists()) return;
      const s = snap.data() as { totalPayable?: number; amountPaid?: number };
      const totalPayableAfter = (s.totalPayable ?? 0) + delta;
      const balanceAfter = totalPayableAfter - (s.amountPaid ?? 0);
      tx.update(ref, {
        totalPayable: totalPayableAfter,
        balance: balanceAfter,
        paymentStatus: computeSupplierPaymentStatus(totalPayableAfter, balanceAfter),
      });
    };
    if (supplierChanged) {
      if (oldSupplierRef) applySupplierDelta(oldSupplierRef, oldSupplierSnap, -totalCostBefore);
      if (newSupplierRef) applySupplierDelta(newSupplierRef, newSupplierSnap, totalCostAfter);
    } else if (oldSupplierRef) {
      applySupplierDelta(oldSupplierRef, oldSupplierSnap, costDelta);
    }

    writeAuditLog(tx, {
      collectionName: "grns",
      docId: grnId,
      label: before.grnNo,
      changes,
      performedBy,
    });
  });
}

// ─── STOCK TRANSFER (Stores → Showroom) ───────────────────────────────────────

export interface StockTransferItemData {
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
}

export interface StockTransferData {
  transferredById: string;
  transferredByName: string;
  note?: string;
  items: StockTransferItemData[];
}

export async function createStockTransfer(
  data: StockTransferData
): Promise<{ transferId: string; transferNo: string }> {
  // Non-transactional discovery first (transactions can only get() known doc
  // refs, not run queries) — same pattern as createSale.
  const candidateBatchIds = await Promise.all(
    data.items.map((item) =>
      item.serialNumbers && item.serialNumbers.length > 0
        ? Promise.resolve<string[]>([])
        : getCandidateBatchIds(item.productId, "stores")
    )
  );
  const resolvedUnits = await Promise.all(
    data.items.map((item) =>
      item.serialNumbers && item.serialNumbers.length > 0
        ? getUnitsBySerialNumbers(item.productId, item.serialNumbers)
        : Promise.resolve<any[]>([])
    )
  );

  return runTransaction(db, async (tx) => {
    // ---- Reads ----
    const counterRef = doc(db, "counters", "transfer");
    const counterDoc = await tx.get(counterRef);

    const batchSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(candidateBatchIds[i].map((id) => tx.get(doc(db, "products", item.productId, "batches", id))))
      )
    );
    const unitSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(resolvedUnits[i].map((u) => tx.get(doc(db, "products", item.productId, "units", u.id))))
      )
    );

    // Validate serialized items are still in Stores before writing anything.
    data.items.forEach((item, i) => {
      if (!item.serialNumbers || item.serialNumbers.length === 0) return;
      if (resolvedUnits[i].length !== item.serialNumbers.length) {
        throw new Error(`Some serial numbers for "${item.productName}" were not found.`);
      }
      unitSnaps[i].forEach((snap, j) => {
        const u = snap.exists() ? (snap.data() as { status: string; location?: StockLocation }) : null;
        if (!u || u.status !== "in_stock" || (u.location ?? "stores") !== "stores") {
          throw new Error(`"${resolvedUnits[i][j].serialNumber}" is not available in Stores.`);
        }
      });
    });

    // Non-serialized items: FIFO-consume Stores batches up front so a
    // shortfall aborts before any writes are issued.
    const allocations = data.items.map((item, i) => {
      if (item.serialNumbers && item.serialNumbers.length > 0) return null;
      return allocateFifo(candidateBatchIds[i], batchSnaps[i], item.qty, item.productName);
    });

    // ---- Writes ----
    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const transferNo = `TRF-${String(next).padStart(5, "0")}`;

    const transferRef = doc(collection(db, "stockTransfers"));
    tx.set(transferRef, {
      transferredById: data.transferredById,
      transferredByName: data.transferredByName,
      note: data.note ?? "",
      transferNo,
      createdAt: serverTimestamp(),
    });

    data.items.forEach((item, i) => {
      tx.update(doc(db, "products", item.productId), {
        storesStock: increment(-item.qty),
        showroomStock: increment(item.qty),
      });

      let sourceBatchIds: string[] = [];
      let newBatchIds: string[] = [];

      if (item.serialNumbers && item.serialNumbers.length > 0) {
        for (const u of resolvedUnits[i]) {
          tx.update(doc(db, "products", item.productId, "units", u.id), { location: "showroom" });
        }
      } else {
        const allocation = allocations[i]!;
        sourceBatchIds = allocation.consumed.map((c) => c.batchId);
        const snapByBatchId = new Map(candidateBatchIds[i].map((id, idx) => [id, batchSnaps[i][idx]]));
        for (const c of allocation.consumed) {
          tx.update(doc(db, "products", item.productId, "batches", c.batchId), {
            remainingQty: increment(-c.qty),
            status: c.remainingAfter <= 0 ? "depleted" : "active",
          });
          // One new Showroom batch per consumed Stores batch — preserves
          // per-batch cost basis instead of blending FIFO cost across lots.
          const sourceSnap = snapByBatchId.get(c.batchId);
          const sourceData = sourceSnap?.data() as { costPrice: number; sellingPrice?: number | null } | undefined;
          const newBatchRef = doc(collection(db, "products", item.productId, "batches"));
          newBatchIds.push(newBatchRef.id);
          tx.set(newBatchRef, {
            costPrice: sourceData?.costPrice ?? 0,
            sellingPrice: sourceData?.sellingPrice ?? null,
            totalQty: c.qty,
            remainingQty: c.qty,
            note: `Transferred via ${transferNo}`,
            status: "active",
            location: "showroom",
            sourceBatchId: c.batchId,
            receivedAt: serverTimestamp(),
          });
        }
      }

      const itemRef = doc(collection(db, "stockTransfers", transferRef.id, "transferItems"));
      tx.set(itemRef, {
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        qty: item.qty,
        serialNumbers: item.serialNumbers ?? [],
        sourceBatchIds,
        newBatchIds,
      });

      const mvRef = doc(collection(db, "stock_movements"));
      tx.set(mvRef, {
        productId: item.productId,
        type: "transfer",
        qty: item.qty,
        referenceId: transferRef.id,
        referenceType: "transfer",
        note: `Transferred via ${transferNo}`,
        performedBy: data.transferredById,
        performedByName: data.transferredByName,
        fromLocation: "stores",
        toLocation: "showroom",
        createdAt: serverTimestamp(),
      });
    });

    return { transferId: transferRef.id, transferNo };
  });
}

export async function getStockTransfers(opts?: DateRange) {
  const snap = await getDocs(query(collection(db, "stockTransfers"), ...createdAtRange(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getStockTransfer(id: string) {
  const transferDoc = await getDoc(doc(db, "stockTransfers", id));
  if (!transferDoc.exists()) return null;
  const items = await getDocs(collection(db, "stockTransfers", id, "transferItems"));
  return {
    id: transferDoc.id,
    ...transferDoc.data(),
    items: items.docs.map((d) => ({ id: d.id, ...d.data() })),
  };
}

// Admin Edit: note only — quantities/serials stay locked, since correcting
// them after the fact would mean reconciling stock deltas across records
// that may have already moved on (sold, re-transferred, etc). A real
// quantity mistake gets corrected with a new Transfer, not by rewriting this one.
const STOCK_TRANSFER_EDITABLE_FIELDS = ["note"] as const;

export async function adminUpdateStockTransfer(
  transferId: string,
  patch: { note?: string },
  performedBy: { uid: string; name: string }
) {
  return runTransaction(db, async (tx) => {
    const ref = doc(db, "stockTransfers", transferId);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Stock Transfer not found");
    const before = snap.data() as any;

    const changes = diffFields(before, patch, STOCK_TRANSFER_EDITABLE_FIELDS);
    if (changes.length > 0) tx.update(ref, { note: patch.note ?? before.note, updatedAt: serverTimestamp() });

    writeAuditLog(tx, {
      collectionName: "stockTransfers",
      docId: transferId,
      label: before.transferNo,
      changes,
      performedBy,
    });
  });
}

// ─── STOCK OUT (manual issuance) ───────────────────────────────────────────────

export interface StockOutItemData {
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
}

export interface StockOutData {
  location: StockLocation;
  issuedById: string;
  issuedByName: string;
  recipient: string;
  reason: StockMovementReason;
  reasonDetail?: string;
  jobId?: string | null;
  jobNo?: string | null;
  note?: string;
  items: StockOutItemData[];
}

export async function createStockOut(data: StockOutData): Promise<{ stockOutId: string; stockOutNo: string }> {
  const candidateBatchIds = await Promise.all(
    data.items.map((item) =>
      item.serialNumbers && item.serialNumbers.length > 0
        ? Promise.resolve<string[]>([])
        : getCandidateBatchIds(item.productId, data.location)
    )
  );
  const resolvedUnits = await Promise.all(
    data.items.map((item) =>
      item.serialNumbers && item.serialNumbers.length > 0
        ? getUnitsBySerialNumbers(item.productId, item.serialNumbers)
        : Promise.resolve<any[]>([])
    )
  );

  return runTransaction(db, async (tx) => {
    const counterRef = doc(db, "counters", "stockOut");
    const counterDoc = await tx.get(counterRef);

    const batchSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(candidateBatchIds[i].map((id) => tx.get(doc(db, "products", item.productId, "batches", id))))
      )
    );
    const unitSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(resolvedUnits[i].map((u) => tx.get(doc(db, "products", item.productId, "units", u.id))))
      )
    );

    data.items.forEach((item, i) => {
      if (!item.serialNumbers || item.serialNumbers.length === 0) return;
      if (resolvedUnits[i].length !== item.serialNumbers.length) {
        throw new Error(`Some serial numbers for "${item.productName}" were not found.`);
      }
      unitSnaps[i].forEach((snap, j) => {
        const u = snap.exists() ? (snap.data() as { status: string; location?: StockLocation }) : null;
        if (!u || u.status !== "in_stock" || (u.location ?? "stores") !== data.location) {
          throw new Error(`"${resolvedUnits[i][j].serialNumber}" is not available in ${data.location === "stores" ? "Stores" : "Showroom"}.`);
        }
      });
    });

    const allocations = data.items.map((item, i) => {
      if (item.serialNumbers && item.serialNumbers.length > 0) return null;
      return allocateFifo(candidateBatchIds[i], batchSnaps[i], item.qty, item.productName);
    });

    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const stockOutNo = `SO-${String(next).padStart(5, "0")}`;

    const stockOutRef = doc(collection(db, "stockOuts"));
    tx.set(stockOutRef, {
      location: data.location,
      issuedById: data.issuedById,
      issuedByName: data.issuedByName,
      recipient: data.recipient,
      reason: data.reason,
      reasonDetail: data.reasonDetail ?? "",
      jobId: data.jobId ?? null,
      jobNo: data.jobNo ?? null,
      note: data.note ?? "",
      stockOutNo,
      createdAt: serverTimestamp(),
    });

    data.items.forEach((item, i) => {
      tx.update(doc(db, "products", item.productId), {
        totalStock: increment(-item.qty),
        [data.location === "showroom" ? "showroomStock" : "storesStock"]: increment(-item.qty),
      });

      let costPrice = 0;

      if (item.serialNumbers && item.serialNumbers.length > 0) {
        for (const u of resolvedUnits[i]) {
          costPrice = u.costPrice ?? costPrice;
          tx.update(doc(db, "products", item.productId, "units", u.id), {
            status: "issued",
            stockOutId: stockOutRef.id,
            issuedAt: serverTimestamp(),
          });
        }
      } else {
        const allocation = allocations[i]!;
        costPrice = allocation.costPrice;
        for (const c of allocation.consumed) {
          tx.update(doc(db, "products", item.productId, "batches", c.batchId), {
            remainingQty: increment(-c.qty),
            status: c.remainingAfter <= 0 ? "depleted" : "active",
          });
        }
      }

      const itemRef = doc(collection(db, "stockOuts", stockOutRef.id, "stockOutItems"));
      tx.set(itemRef, {
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        qty: item.qty,
        serialNumbers: item.serialNumbers ?? [],
        costPrice,
      });

      const mvRef = doc(collection(db, "stock_movements"));
      tx.set(mvRef, {
        productId: item.productId,
        type: "out",
        qty: -item.qty,
        referenceId: stockOutRef.id,
        referenceType: "stock_out",
        note: `Issued via ${stockOutNo}`,
        performedBy: data.issuedById,
        performedByName: data.issuedByName,
        location: data.location,
        recipient: data.recipient,
        reason: data.reason,
        reasonDetail: data.reasonDetail ?? "",
        jobId: data.jobId ?? null,
        jobNo: data.jobNo ?? null,
        createdAt: serverTimestamp(),
      });
    });

    return { stockOutId: stockOutRef.id, stockOutNo };
  });
}

export async function getStockOuts(opts?: DateRange) {
  const snap = await getDocs(query(collection(db, "stockOuts"), ...createdAtRange(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getStockOut(id: string) {
  const stockOutDoc = await getDoc(doc(db, "stockOuts", id));
  if (!stockOutDoc.exists()) return null;
  const items = await getDocs(collection(db, "stockOuts", id, "stockOutItems"));
  return {
    id: stockOutDoc.id,
    ...stockOutDoc.data(),
    items: items.docs.map((d) => ({ id: d.id, ...d.data() })),
  };
}

// Admin Edit: recipient/reason/job-link/note only — quantities/serials
// already deducted from live stock stay locked, same rationale as GRN/Transfer.
const STOCK_OUT_EDITABLE_FIELDS = ["recipient", "reason", "reasonDetail", "note", "jobId", "jobNo"] as const;

export async function adminUpdateStockOut(
  stockOutId: string,
  patch: {
    recipient?: string;
    reason?: StockMovementReason;
    reasonDetail?: string;
    note?: string;
    jobId?: string | null;
    jobNo?: string | null;
  },
  performedBy: { uid: string; name: string }
) {
  return runTransaction(db, async (tx) => {
    const ref = doc(db, "stockOuts", stockOutId);
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Stock Out not found");
    const before = snap.data() as any;

    const changes = diffFields(before, patch, STOCK_OUT_EDITABLE_FIELDS);
    if (changes.length > 0) tx.update(ref, { ...patch, updatedAt: serverTimestamp() });

    writeAuditLog(tx, {
      collectionName: "stockOuts",
      docId: stockOutId,
      label: before.stockOutNo,
      changes,
      performedBy,
    });
  });
}

// ─── RETURNS (shared helpers) ─────────────────────────────────────────────────
// Two flows, both two-step (create → settle):
//  • Supplier Return (RTS-xxxxx): damaged stock leaves Showroom/Stores/the
//    damaged pool and goes back to the supplier. Settled later as a refund
//    (credit against what we owe, or cash back), a replacement (new stock at
//    the same cost), or rejected (written off).
//  • Customer Return (CR-xxxxx): items from a sale come back. Good ones go
//    straight back into Showroom; damaged ones into the damaged pool (which
//    only a Supplier Return can draw from). Settled later as a refund or a
//    replacement unit from Showroom.

// Product aggregate update for qty (+/-) at a location. The damaged pool is
// kept out of totalStock so it never counts as sellable stock.
function locationStockUpdate(location: InventoryLocation, qty: number): Record<string, any> {
  if (location === "damaged") return { damagedStock: increment(qty) };
  return {
    totalStock: increment(qty),
    [location === "showroom" ? "showroomStock" : "storesStock"]: increment(qty),
    ...(qty > 0 ? { lowStockAlerted: false } : {}),
  };
}

export function inventoryLocationLabel(loc?: string) {
  if (loc === "showroom") return "Showroom";
  if (loc === "damaged") return "Damaged";
  return "Stores";
}

function cleanSerials(serials?: string[]) {
  return Array.from(new Set((serials ?? []).map((s) => s.trim()).filter(Boolean)));
}

// ─── SUPPLIER RETURNS ─────────────────────────────────────────────────────────

export interface ReturnLineInput {
  productId: string;
  productName: string;
  sku: string;
  qty: number;
  serialNumbers?: string[];
}

export interface SupplierReturnData {
  supplierId: string;
  supplierName: string;
  location: InventoryLocation;
  note?: string;
  createdById: string;
  createdByName: string;
  items: ReturnLineInput[];
}

export async function createSupplierReturn(data: SupplierReturnData): Promise<{ returnId: string; returnNo: string }> {
  if (!data.supplierId) throw new Error("Choose a supplier.");
  if (data.items.length === 0) throw new Error("Add at least one item.");
  const isSerial = (item: ReturnLineInput) => !!item.serialNumbers && item.serialNumbers.length > 0;

  const resolvedUnits: any[][] = await Promise.all(
    data.items.map((item) => (isSerial(item) ? getUnitsBySerialNumbers(item.productId, item.serialNumbers!) : Promise.resolve([])))
  );
  // Serialized lines draw from the batches their units belong to; the rest FIFO.
  const batchIds: string[][] = await Promise.all(
    data.items.map((item, i) =>
      isSerial(item)
        ? Promise.resolve(Array.from(new Set(resolvedUnits[i].map((u) => u.batchId as string))))
        : getCandidateBatchIds(item.productId, data.location)
    )
  );

  return runTransaction(db, async (tx) => {
    const counterRef = doc(db, "counters", "supplierReturn");
    const supplierRef = doc(db, "suppliers", data.supplierId);
    const [counterDoc, supplierSnap] = await Promise.all([tx.get(counterRef), tx.get(supplierRef)]);
    if (!supplierSnap.exists()) throw new Error("Supplier no longer exists");

    const batchSnaps: any[][] = await Promise.all(
      data.items.map((item, i) => Promise.all(batchIds[i].map((id) => tx.get(doc(db, "products", item.productId, "batches", id)))))
    );
    const unitSnaps: any[][] = await Promise.all(
      data.items.map((item, i) => Promise.all(resolvedUnits[i].map((u) => tx.get(doc(db, "products", item.productId, "units", u.id)))))
    );

    const allocations = data.items.map((item, i) => {
      if (isSerial(item)) {
        if (resolvedUnits[i].length !== item.serialNumbers!.length) {
          throw new Error(`Some serial numbers for "${item.productName}" were not found.`);
        }
        unitSnaps[i].forEach((snap, j) => {
          const u = snap.exists() ? (snap.data() as { status: string; location?: InventoryLocation }) : null;
          if (!u || u.status !== "in_stock" || (u.location ?? "stores") !== data.location) {
            throw new Error(`"${resolvedUnits[i][j].serialNumber}" is not available in ${inventoryLocationLabel(data.location)}.`);
          }
        });
        const alloc = allocateFromUnits(batchIds[i], batchSnaps[i], resolvedUnits[i].map((u) => ({ unitId: u.id, batchId: u.batchId })));
        // A unit's batch may have been deleted — only touch batches that exist.
        const existing = new Set(batchIds[i].filter((_, k) => batchSnaps[i][k].exists()));
        const unitCost = resolvedUnits[i].reduce((t, u) => t + (u.costPrice ?? 0), 0) / resolvedUnits[i].length;
        return { consumed: alloc.consumed.filter((c) => existing.has(c.batchId)), costPrice: alloc.costPrice || unitCost };
      }
      if (!item.qty || item.qty <= 0) throw new Error(`Enter a quantity for "${item.productName}".`);
      return allocateFifo(batchIds[i], batchSnaps[i], item.qty, item.productName);
    });

    const totalValue = data.items.reduce((t, item, i) => t + allocations[i].costPrice * item.qty, 0);

    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const returnNo = `RTS-${String(next).padStart(5, "0")}`;

    const returnRef = doc(collection(db, "supplierReturns"));
    tx.set(returnRef, {
      returnNo,
      supplierId: data.supplierId,
      supplierName: data.supplierName,
      location: data.location,
      totalValue,
      status: "pending",
      note: data.note ?? "",
      createdById: data.createdById,
      createdByName: data.createdByName,
      createdAt: serverTimestamp(),
    });

    data.items.forEach((item, i) => {
      const alloc = allocations[i];
      tx.update(doc(db, "products", item.productId), locationStockUpdate(data.location, -item.qty));
      for (const c of alloc.consumed) {
        tx.update(doc(db, "products", item.productId, "batches", c.batchId), {
          remainingQty: increment(-c.qty),
          status: c.remainingAfter <= 0 ? "depleted" : "active",
        });
      }
      for (const u of resolvedUnits[i]) {
        tx.update(doc(db, "products", item.productId, "units", u.id), {
          status: "returned_supplier",
          supplierReturnId: returnRef.id,
          returnedAt: serverTimestamp(),
        });
      }
      tx.set(doc(collection(db, "supplierReturns", returnRef.id, "supplierReturnItems")), {
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        qty: item.qty,
        serialNumbers: item.serialNumbers ?? [],
        costPrice: alloc.costPrice,
        batchAllocations: alloc.consumed.map((c) => ({ batchId: c.batchId, qty: c.qty })),
      });
      tx.set(doc(collection(db, "stock_movements")), {
        productId: item.productId,
        type: "out",
        qty: -item.qty,
        referenceId: returnRef.id,
        referenceType: "supplier_return",
        note: `Returned to ${data.supplierName} via ${returnNo}`,
        performedBy: data.createdById,
        performedByName: data.createdByName,
        location: data.location,
        supplierName: data.supplierName,
        createdAt: serverTimestamp(),
      });
    });

    return { returnId: returnRef.id, returnNo };
  });
}

export async function getSupplierReturns(opts?: DateRange) {
  const snap = await getDocs(query(collection(db, "supplierReturns"), ...createdAtRange(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getSupplierReturn(id: string) {
  const snap = await getDoc(doc(db, "supplierReturns", id));
  if (!snap.exists()) return null;
  const items = await getDocs(collection(db, "supplierReturns", id, "supplierReturnItems"));
  return { id: snap.id, ...snap.data(), items: items.docs.map((d) => ({ id: d.id, ...d.data() })) } as any;
}

export interface SupplierReturnSettlement {
  type: "refund" | "replacement" | "rejected";
  refundMode?: SupplierRefundMode;
  refundAmount?: number;
  replacementLocation?: StockLocation;
  /** itemId → new serial numbers (serial-tracked products only) */
  replacementSerials?: Record<string, string[]>;
  note?: string;
  performedBy: { uid: string; name: string };
}

export async function settleSupplierReturn(returnId: string, s: SupplierReturnSettlement) {
  const itemsSnap = await getDocs(collection(db, "supplierReturns", returnId, "supplierReturnItems"));
  const items = itemsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));

  return runTransaction(db, async (tx) => {
    const returnRef = doc(db, "supplierReturns", returnId);
    const returnSnap = await tx.get(returnRef);
    if (!returnSnap.exists()) throw new Error("Return not found");
    const ret = returnSnap.data() as any;
    if (ret.status !== "pending") throw new Error(`${ret.returnNo} is already ${ret.status}.`);
    const supplierRef = doc(db, "suppliers", ret.supplierId);
    const supplierSnap = s.type === "refund" ? await tx.get(supplierRef) : null;

    const settled: Record<string, any> = {
      status: s.type === "rejected" ? "rejected" : "settled",
      settlementType: s.type,
      settlementNote: s.note ?? "",
      settledById: s.performedBy.uid,
      settledByName: s.performedBy.name,
      settledAt: serverTimestamp(),
    };

    if (s.type === "refund") {
      const amount = Number(s.refundAmount);
      if (!amount || amount <= 0) throw new Error("Enter the refund amount.");
      if (!supplierSnap!.exists()) throw new Error("Supplier no longer exists");
      const sup = supplierSnap!.data() as { totalPayable?: number; amountPaid?: number };
      const totalPayable = (sup.totalPayable ?? 0) - amount;
      let amountPaid = sup.amountPaid ?? 0;
      if (s.refundMode === "cash") {
        // Cash back undoes part of what we already paid them.
        if (amount > amountPaid) {
          throw new Error(
            `Only Rs. ${amountPaid.toLocaleString()} has been paid to this supplier — record the rest as a credit instead.`
          );
        }
        amountPaid -= amount;
      }
      const balance = totalPayable - amountPaid;
      tx.update(supplierRef, {
        totalPayable,
        amountPaid,
        balance,
        paymentStatus: computeSupplierPaymentStatus(totalPayable, balance),
      });
      Object.assign(settled, { refundMode: s.refundMode ?? "credit", refundAmount: amount });
    }

    if (s.type === "replacement") {
      const location: StockLocation = s.replacementLocation ?? "stores";
      for (const item of items) {
        const serials = cleanSerials(s.replacementSerials?.[item.id]);
        const isSerial = (item.serialNumbers?.length ?? 0) > 0;
        if (isSerial && serials.length !== item.qty) {
          throw new Error(`Enter ${item.qty} new serial number(s) for "${item.productName}".`);
        }
        const batchRef = doc(collection(db, "products", item.productId, "batches"));
        tx.set(batchRef, {
          costPrice: item.costPrice,
          sellingPrice: null,
          totalQty: item.qty,
          remainingQty: item.qty,
          supplierId: ret.supplierId,
          note: `Replacement via ${ret.returnNo}`,
          status: "active",
          location,
          receivedAt: serverTimestamp(),
        });
        for (const serialNumber of serials) {
          tx.set(doc(collection(db, "products", item.productId, "units")), {
            serialNumber,
            batchId: batchRef.id,
            costPrice: item.costPrice,
            sellingPrice: null,
            status: "in_stock",
            location,
            createdAt: serverTimestamp(),
          });
        }
        tx.update(doc(db, "products", item.productId), locationStockUpdate(location, item.qty));
        if (serials.length) tx.update(doc(db, "supplierReturns", returnId, "supplierReturnItems", item.id), { replacementSerials: serials });
        tx.set(doc(collection(db, "stock_movements")), {
          productId: item.productId,
          type: "in",
          qty: item.qty,
          referenceId: returnId,
          referenceType: "supplier_return_replacement",
          note: `Replacement received for ${ret.returnNo}`,
          performedBy: s.performedBy.uid,
          performedByName: s.performedBy.name,
          location,
          supplierName: ret.supplierName,
          createdAt: serverTimestamp(),
        });
      }
      settled.replacementLocation = location;
    }

    tx.update(returnRef, settled);
  });
}

// ─── CUSTOMER RETURNS ─────────────────────────────────────────────────────────

// One row per product on the bill, with what's still returnable.
export interface ReturnableLine {
  productId: string;
  productName: string;
  sku: string;
  soldQty: number;
  returnedQty: number;
  unitPrice: number; // what the customer actually paid per unit
  costPrice: number;
  serialNumbers: string[]; // sold serials not yet returned
}

function summarizeSaleForReturn(sale: any): ReturnableLine[] {
  const returned: Record<string, number> = sale.returnedQty ?? {};
  const returnedSerials = new Set<string>(sale.returnedSerials ?? []);
  // Spread any bill-level discount across the lines so the refund suggestion
  // matches what was really paid.
  const lineSum = (sale.items as SaleItem[]).reduce((t, it) => t + (it.lineTotal || 0), 0);
  const factor = lineSum > 0 && sale.discountAmount > 0 ? Math.max(0, (lineSum - sale.discountAmount) / lineSum) : 1;

  const byProduct = new Map<string, ReturnableLine & { _value: number; _cost: number }>();
  for (const it of sale.items as SaleItem[]) {
    const row = byProduct.get(it.productId) ?? {
      productId: it.productId, productName: it.productName, sku: it.sku,
      soldQty: 0, returnedQty: returned[it.productId] ?? 0, unitPrice: 0, costPrice: 0, serialNumbers: [],
      _value: 0, _cost: 0,
    };
    row.soldQty += it.qty;
    row._value += (it.lineTotal || 0) * factor;
    row._cost += (it.costPrice || 0) * it.qty;
    for (const u of it.units ?? []) if (!returnedSerials.has(u.serialNumber)) row.serialNumbers.push(u.serialNumber);
    byProduct.set(it.productId, row);
  }
  return Array.from(byProduct.values()).map(({ _value, _cost, ...r }) => ({
    ...r,
    unitPrice: r.soldQty ? Math.round((_value / r.soldQty) * 100) / 100 : 0,
    costPrice: r.soldQty ? _cost / r.soldQty : 0,
  }));
}

export async function findSaleForReturn(invoiceInput: string) {
  const parsed = parseInvoiceNo(invoiceInput);
  if (!parsed) throw new Error("Enter a valid invoice number, e.g. INV-00012.");
  const snap = await getDocs(query(collection(db, "sales"), where("invoiceNo", "==", parsed.invoiceNo), limit(1)));
  if (snap.empty) throw new Error(`${parsed.invoiceNo} was not found.`);
  const sale = (await getSale(snap.docs[0].id)) as any;
  if (sale.status === "cancelled") throw new Error(`${parsed.invoiceNo} is cancelled — nothing to return.`);
  return { sale, lines: summarizeSaleForReturn(sale) };
}

export interface CustomerReturnLineInput {
  productId: string;
  qty: number;
  serialNumbers?: string[];
  condition: ReturnCondition;
}

export async function createCustomerReturn(data: {
  saleId: string;
  items: CustomerReturnLineInput[];
  note?: string;
  createdById: string;
  createdByName: string;
}): Promise<{ returnId: string; returnNo: string }> {
  if (data.items.length === 0) throw new Error("Choose at least one item to return.");
  const sale = (await getSale(data.saleId)) as any;
  if (!sale) throw new Error("Bill not found");
  const saleItems = sale.items as SaleItem[];

  // Where each returned unit/qty came from, resolved outside the transaction
  // (existence checks need plain reads, same as cancelSale).
  const plans = await Promise.all(
    data.items.map(async (input) => {
      const lines = saleItems.filter((it) => it.productId === input.productId);
      if (lines.length === 0) throw new Error("That product is not on this bill.");
      const serials = cleanSerials(input.serialNumbers);
      const soldUnits = lines.flatMap((l) => l.units ?? []);
      const units = serials.map((sn) => {
        const u = soldUnits.find((x) => x.serialNumber === sn);
        if (!u) throw new Error(`Serial "${sn}" was not sold on this bill.`);
        return u;
      });
      // A good, non-serial item goes back into a batch FIFO drew it from.
      let restoreBatchId: string | null = null;
      if (input.condition === "good" && units.length === 0) {
        const candidates = lines.flatMap((l) => (l.batchAllocations ?? []).map((a) => a.batchId).concat(l.batchId ? [l.batchId] : []));
        for (const id of candidates) {
          const b = await getDoc(doc(db, "products", input.productId, "batches", id));
          if (b.exists() && (b.data().location ?? "stores") === "showroom") { restoreBatchId = id; break; }
        }
      }
      const unitBatchExists = new Map<string, boolean>();
      if (input.condition === "good") {
        for (const id of Array.from(new Set(units.map((u) => u.batchId)))) {
          unitBatchExists.set(id, (await getDoc(doc(db, "products", input.productId, "batches", id))).exists());
        }
      }
      return { input, lines, units, serials, restoreBatchId, unitBatchExists };
    })
  );
  const summary = new Map(summarizeSaleForReturn(sale).map((l) => [l.productId, l]));

  return runTransaction(db, async (tx) => {
    const saleRef = doc(db, "sales", data.saleId);
    const counterRef = doc(db, "counters", "customerReturn");
    const [saleSnap, counterDoc] = await Promise.all([tx.get(saleRef), tx.get(counterRef)]);
    if (!saleSnap.exists()) throw new Error("Bill not found");
    const fresh = saleSnap.data() as any;
    if (fresh.status === "cancelled") throw new Error("This bill has been cancelled.");
    const alreadyReturned: Record<string, number> = fresh.returnedQty ?? {};
    const alreadySerials = new Set<string>(fresh.returnedSerials ?? []);

    // Validate quantities against what's still returnable, fresh from the server.
    const qtyByProduct = new Map<string, number>();
    for (const p of plans) {
      const qty = p.serials.length > 0 ? p.serials.length : p.input.qty;
      if (!qty || qty <= 0) throw new Error("Enter a quantity to return.");
      p.input.qty = qty;
      qtyByProduct.set(p.input.productId, (qtyByProduct.get(p.input.productId) ?? 0) + qty);
      for (const sn of p.serials) if (alreadySerials.has(sn)) throw new Error(`"${sn}" has already been returned.`);
    }
    for (const [productId, qty] of Array.from(qtyByProduct.entries())) {
      const line = summary.get(productId)!;
      const left = line.soldQty - (alreadyReturned[productId] ?? 0);
      if (qty > left) throw new Error(`Only ${left} of "${line.productName}" can still be returned from this bill.`);
    }

    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const returnNo = `CR-${String(next).padStart(5, "0")}`;
    const returnRef = doc(collection(db, "customerReturns"));

    let totalValue = 0;
    const newSerials: string[] = [];

    for (const p of plans) {
      const { input } = p;
      const line = summary.get(input.productId)!;
      const qty = input.qty;
      totalValue += line.unitPrice * qty;
      newSerials.push(...p.serials);
      const location: InventoryLocation = input.condition === "good" ? "showroom" : "damaged";
      const productRef = doc(db, "products", input.productId);
      tx.update(productRef, locationStockUpdate(location, qty));

      // Batch the item lands in: the original one for good stock when it still
      // exists, otherwise one fresh batch at the original cost (damaged items
      // always get a fresh batch in the damaged pool).
      const freshBatchRef = doc(collection(db, "products", input.productId, "batches"));
      let freshQty = 0;
      const restoreTo = new Map<string, number>(); // existing batchId → qty

      if (p.units.length > 0) {
        for (const u of p.units) {
          const reuse = input.condition === "good" && p.unitBatchExists.get(u.batchId);
          if (reuse) restoreTo.set(u.batchId, (restoreTo.get(u.batchId) ?? 0) + 1);
          else freshQty++;
          tx.update(doc(db, "products", input.productId, "units", u.unitId), {
            status: "in_stock",
            location,
            batchId: reuse ? u.batchId : freshBatchRef.id,
            saleId: null,
            soldAt: null,
            customerReturnId: returnRef.id,
          });
        }
      } else if (p.restoreBatchId) {
        restoreTo.set(p.restoreBatchId, qty);
      } else {
        freshQty = qty;
      }

      for (const [batchId, n] of Array.from(restoreTo.entries())) {
        tx.update(doc(db, "products", input.productId, "batches", batchId), { remainingQty: increment(n), status: "active" });
      }
      if (freshQty > 0) {
        tx.set(freshBatchRef, {
          costPrice: line.costPrice,
          sellingPrice: null,
          totalQty: freshQty,
          remainingQty: freshQty,
          supplierId: null,
          note: `${input.condition === "good" ? "Returned" : "Damaged return"} via ${returnNo} (${sale.invoiceNo})`,
          status: "active",
          location,
          receivedAt: serverTimestamp(),
        });
      }

      tx.set(doc(collection(db, "customerReturns", returnRef.id, "customerReturnItems")), {
        productId: input.productId,
        productName: line.productName,
        sku: line.sku,
        qty,
        serialNumbers: p.serials,
        unitPrice: line.unitPrice,
        costPrice: line.costPrice,
        condition: input.condition,
      });
      tx.set(doc(collection(db, "stock_movements")), {
        productId: input.productId,
        type: "in",
        qty,
        referenceId: returnRef.id,
        referenceType: "customer_return",
        note: `${input.condition === "good" ? "Returned" : "Damaged return"} from ${sale.invoiceNo} via ${returnNo}`,
        performedBy: data.createdById,
        performedByName: data.createdByName,
        location,
        createdAt: serverTimestamp(),
      });
    }

    const saleUpdate: Record<string, any> = {
      returnedSerials: [...Array.from(alreadySerials), ...newSerials],
      hasReturns: true,
    };
    for (const [productId, qty] of Array.from(qtyByProduct.entries())) saleUpdate[`returnedQty.${productId}`] = increment(qty);
    tx.update(saleRef, saleUpdate);

    tx.set(returnRef, {
      returnNo,
      saleId: data.saleId,
      invoiceNo: sale.invoiceNo,
      customerId: sale.customerId ?? null,
      customerName: sale.customerName || "Walk-in Customer",
      customerPhone: sale.customerPhone ?? "",
      totalValue: Math.round(totalValue * 100) / 100,
      status: "pending",
      note: data.note ?? "",
      createdById: data.createdById,
      createdByName: data.createdByName,
      createdAt: serverTimestamp(),
    });

    return { returnId: returnRef.id, returnNo };
  });
}

export async function getCustomerReturns(opts?: DateRange) {
  const snap = await getDocs(query(collection(db, "customerReturns"), ...createdAtRange(opts)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getCustomerReturn(id: string) {
  const snap = await getDoc(doc(db, "customerReturns", id));
  if (!snap.exists()) return null;
  const items = await getDocs(collection(db, "customerReturns", id, "customerReturnItems"));
  return { id: snap.id, ...snap.data(), items: items.docs.map((d) => ({ id: d.id, ...d.data() })) } as any;
}

export interface CustomerReturnSettlement {
  type: "refund" | "replacement";
  refundAmount?: number;
  refundMethod?: SalePaymentMethod;
  /** The settling user's open shift — a refund is taken out of its totals. */
  shiftId?: string | null;
  /** itemId → serials picked from Showroom (serial-tracked products only) */
  replacementSerials?: Record<string, string[]>;
  note?: string;
  performedBy: { uid: string; name: string };
}

export async function settleCustomerReturn(returnId: string, s: CustomerReturnSettlement) {
  const ret = await getCustomerReturn(returnId);
  if (!ret) throw new Error("Return not found");
  const items = ret.items as any[];
  const warranties = (await getDocs(query(collection(db, "warranties"), where("saleId", "==", ret.saleId)))).docs;

  // Replacement stock comes from Showroom: chosen serials, or FIFO otherwise.
  const replacementUnits: any[][] = await Promise.all(
    items.map((it) => {
      const serials = cleanSerials(s.replacementSerials?.[it.id]);
      return s.type === "replacement" && serials.length ? getUnitsBySerialNumbers(it.productId, serials) : Promise.resolve([]);
    })
  );
  const batchIds: string[][] = await Promise.all(
    items.map((it, i) => {
      if (s.type !== "replacement") return Promise.resolve([]);
      if ((it.serialNumbers?.length ?? 0) > 0) return Promise.resolve(Array.from(new Set(replacementUnits[i].map((u) => u.batchId as string))));
      return getCandidateBatchIds(it.productId, "showroom");
    })
  );

  return runTransaction(db, async (tx) => {
    const returnRef = doc(db, "customerReturns", returnId);
    const saleRef = doc(db, "sales", ret.saleId);
    const [returnSnap, saleSnap] = await Promise.all([tx.get(returnRef), tx.get(saleRef)]);
    if (!returnSnap.exists()) throw new Error("Return not found");
    if (returnSnap.data().status !== "pending") throw new Error(`${ret.returnNo} is already ${returnSnap.data().status}.`);
    if (!saleSnap.exists()) throw new Error("The original bill no longer exists.");
    const sale = saleSnap.data() as any;

    const settled: Record<string, any> = {
      status: "settled",
      settlementType: s.type,
      settlementNote: s.note ?? "",
      settledById: s.performedBy.uid,
      settledByName: s.performedBy.name,
      settledAt: serverTimestamp(),
    };

    if (s.type === "refund") {
      const amount = Number(s.refundAmount);
      const method: SalePaymentMethod = s.refundMethod ?? "cash";
      if (!amount || amount <= 0) throw new Error("Enter the refund amount.");
      if (amount > ret.totalValue) throw new Error(`Refund can't be more than the returned value (Rs. ${ret.totalValue.toLocaleString()}).`);

      const shiftRef = s.shiftId ? doc(db, "shifts", s.shiftId) : null;
      const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;
      const customerRef = sale.customerId ? doc(db, "customers", sale.customerId) : null;
      const customerSnap = customerRef ? await tx.get(customerRef) : null;

      tx.update(saleRef, { refundedAmount: increment(amount) });
      tx.set(doc(db, "counters", "salesStats"), { totalRevenue: increment(-amount) }, { merge: true });

      // Take the refunded items out of the Dashboard summary for the sale's day.
      const soldAt: Date | undefined = sale.createdAt?.toDate?.();
      if (soldAt) {
        const byProduct: StatsNode = {};
        let cogs = 0;
        let qty = 0;
        for (const it of items) {
          const k = statsKey(it.productId, it.productName, "item");
          byProduct[k] = { qty: -it.qty, revenue: -(it.unitPrice * it.qty), cost: -(it.costPrice * it.qty) };
          cogs += it.costPrice * it.qty;
          qty += it.qty;
        }
        applySaleStats(tx, statsDayKey(soldAt), {
          revenue: -amount,
          cogs: -cogs,
          itemsSold: -qty,
          byMethod: { [method]: -amount },
          byProduct,
          byStaff: { [statsKey(sale.cashierId, sale.cashierName, "staff")]: { revenue: -amount } },
        });
      }

      // Money leaves the settling cashier's drawer / takings.
      if (shiftSnap?.exists()) {
        const sh = shiftSnap.data() as { status: string; cashierId: string };
        const field = shiftTotalsField(method);
        if (field && sh.status === "open" && sh.cashierId === s.performedBy.uid) {
          tx.update(shiftRef!, { [field]: increment(-amount) });
        }
      }

      // Loyalty points earned on the refunded amount are taken back.
      if (customerSnap?.exists()) {
        const pts = Math.floor(amount / 100);
        const have = customerSnap.data().loyaltyPoints ?? 0;
        const take = Math.min(pts, Math.max(0, have));
        if (take > 0) tx.update(customerRef!, { loyaltyPoints: increment(-take), updatedAt: serverTimestamp() });
      }

      // Warranties for refunded serials no longer apply.
      const refunded = new Set(items.flatMap((it) => it.serialNumbers ?? []));
      for (const w of warranties) if (w.data().serialNumber && refunded.has(w.data().serialNumber)) tx.delete(w.ref);

      Object.assign(settled, { refundAmount: amount, refundMethod: method, shiftId: s.shiftId ?? null });
    } else {
      const batchSnaps: any[][] = await Promise.all(
        items.map((it, i) => Promise.all(batchIds[i].map((id) => tx.get(doc(db, "products", it.productId, "batches", id)))))
      );
      const unitSnaps: any[][] = await Promise.all(
        items.map((it, i) => Promise.all(replacementUnits[i].map((u) => tx.get(doc(db, "products", it.productId, "units", u.id)))))
      );

      const allocations = items.map((it, i) => {
        const isSerial = (it.serialNumbers?.length ?? 0) > 0;
        if (isSerial) {
          const wanted = cleanSerials(s.replacementSerials?.[it.id]);
          if (wanted.length !== it.qty || replacementUnits[i].length !== it.qty) {
            throw new Error(`Pick ${it.qty} replacement serial number(s) for "${it.productName}".`);
          }
          unitSnaps[i].forEach((snap, j) => {
            const u = snap.exists() ? snap.data() : null;
            if (!u || u.status !== "in_stock" || (u.location ?? "stores") !== "showroom") {
              throw new Error(`"${replacementUnits[i][j].serialNumber}" is not available in Showroom.`);
            }
          });
          return allocateFromUnits(batchIds[i], batchSnaps[i], replacementUnits[i].map((u) => ({ unitId: u.id, batchId: u.batchId })));
        }
        return allocateFifo(batchIds[i], batchSnaps[i], it.qty, it.productName);
      });

      items.forEach((it, i) => {
        tx.update(doc(db, "products", it.productId), locationStockUpdate("showroom", -it.qty));
        for (const c of allocations[i].consumed) {
          if (!batchSnaps[i][batchIds[i].indexOf(c.batchId)]?.exists()) continue;
          tx.update(doc(db, "products", it.productId, "batches", c.batchId), {
            remainingQty: increment(-c.qty),
            status: c.remainingAfter <= 0 ? "depleted" : "active",
          });
        }
        const newSerials = replacementUnits[i].map((u) => u.serialNumber as string);
        for (const u of replacementUnits[i]) {
          tx.update(doc(db, "products", it.productId, "units", u.id), {
            status: "sold",
            saleId: ret.saleId,
            soldAt: serverTimestamp(),
            replacementForReturnId: returnId,
          });
        }
        // The warranty follows the item: point it at the replacement serial.
        (it.serialNumbers ?? []).forEach((oldSn: string, k: number) => {
          const w = warranties.find((x) => x.data().serialNumber === oldSn);
          if (w && newSerials[k]) tx.update(w.ref, { serialNumber: newSerials[k], replacedSerial: oldSn });
        });
        if (newSerials.length) tx.update(doc(db, "customerReturns", returnId, "customerReturnItems", it.id), { replacementSerials: newSerials });
        tx.set(doc(collection(db, "stock_movements")), {
          productId: it.productId,
          type: "out",
          qty: -it.qty,
          referenceId: returnId,
          referenceType: "customer_return_replacement",
          note: `Replacement given for ${ret.returnNo} (${ret.invoiceNo})`,
          performedBy: s.performedBy.uid,
          performedByName: s.performedBy.name,
          location: "showroom",
          createdAt: serverTimestamp(),
        });
      });
    }

    tx.update(returnRef, settled);
  });
}

// ─── SUPPLIERS ────────────────────────────────────────────────────────────────

export async function getSuppliers() {
  const snap = await getDocs(query(collection(db, "suppliers"), orderBy("name")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function addSupplier(data: { name: string; phone: string; email?: string; address?: string }) {
  return addDoc(collection(db, "suppliers"), {
    ...data,
    totalPayable: 0,
    amountPaid: 0,
    balance: 0,
    paymentStatus: "paid",
    createdAt: serverTimestamp(),
  });
}

// Only ever touches contact fields — the balance fields (totalPayable/
// amountPaid/balance/paymentStatus) are exclusively written by createGrn and
// createSupplierPayment, never by this function.
export async function updateSupplier(id: string, data: { name: string; phone: string; email?: string; address?: string }) {
  return updateDoc(doc(db, "suppliers", id), { ...data, updatedAt: serverTimestamp() });
}

// "Paid" if nothing owed (or nothing ever posted), "Outstanding" if nothing
// paid at all yet, "Partial" in between.
function computeSupplierPaymentStatus(totalPayable: number, balance: number): SupplierPaymentStatus {
  if (balance <= 0) return "paid";
  if (balance >= totalPayable) return "outstanding";
  return "partial";
}

export interface SupplierPaymentData {
  supplierId: string;
  amount: number;
  method: SupplierPaymentMethod;
  reference?: string;
  note?: string;
  paidById: string;
  paidByName: string;
}

export async function createSupplierPayment(
  data: SupplierPaymentData
): Promise<{ paymentId: string; paymentNo: string }> {
  if (data.amount <= 0) throw new Error("Payment amount must be greater than zero");
  return runTransaction(db, async (tx) => {
    const supplierRef = doc(db, "suppliers", data.supplierId);
    const counterRef = doc(db, "counters", "supplierPayment");
    const [supplierSnap, counterDoc] = await Promise.all([tx.get(supplierRef), tx.get(counterRef)]);
    if (!supplierSnap.exists()) throw new Error("Supplier not found");
    const supplier = supplierSnap.data() as { name: string; totalPayable?: number; amountPaid?: number };
    const totalPayable = supplier.totalPayable ?? 0;
    const balanceBefore = totalPayable - (supplier.amountPaid ?? 0);
    if (data.amount > balanceBefore) {
      throw new Error(
        `Payment of Rs. ${data.amount.toLocaleString()} exceeds the outstanding balance of Rs. ${balanceBefore.toLocaleString()}`
      );
    }
    const amountPaidAfter = (supplier.amountPaid ?? 0) + data.amount;
    const balanceAfter = totalPayable - amountPaidAfter;

    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const paymentNo = `PAY-${String(next).padStart(5, "0")}`;

    const paymentRef = doc(collection(db, "supplierPayments"));
    tx.set(paymentRef, {
      paymentNo,
      supplierId: data.supplierId,
      supplierName: supplier.name,
      amount: data.amount,
      method: data.method,
      reference: data.reference ?? "",
      note: data.note ?? "",
      balanceBefore,
      balanceAfter,
      paidById: data.paidById,
      paidByName: data.paidByName,
      createdAt: serverTimestamp(),
    });
    tx.update(supplierRef, {
      amountPaid: amountPaidAfter,
      balance: balanceAfter,
      paymentStatus: computeSupplierPaymentStatus(totalPayable, balanceAfter),
      lastPaymentAt: serverTimestamp(),
    });

    return { paymentId: paymentRef.id, paymentNo };
  });
}

export async function getSupplierPayments(opts?: { supplierId?: string; fromDate?: Date; toDate?: Date }) {
  const constraints = [];
  if (opts?.supplierId) constraints.push(where("supplierId", "==", opts.supplierId));
  if (opts?.fromDate) constraints.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(query(collection(db, "supplierPayments"), ...constraints, orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function markSupplierStatementSent(supplierId: string) {
  return updateDoc(doc(db, "suppliers", supplierId), { lastStatementSentAt: serverTimestamp() });
}

// Admin Edit: corrects a mistyped payment. Unlike every other adminUpdate*
// function, this one DOES recompute a running total — a wrong payment amount
// directly misstates what the supplier is owed, so the correction has to
// flow through to Supplier.amountPaid/balance/paymentStatus, not just the
// payment doc itself.
const SUPPLIER_PAYMENT_EDITABLE_FIELDS = ["amount", "method", "reference", "note"] as const;

export async function adminUpdateSupplierPayment(
  paymentId: string,
  patch: { amount?: number; method?: SupplierPaymentMethod; reference?: string; note?: string },
  performedBy: { uid: string; name: string }
) {
  return runTransaction(db, async (tx) => {
    const paymentRef = doc(db, "supplierPayments", paymentId);
    const paymentSnap = await tx.get(paymentRef);
    if (!paymentSnap.exists()) throw new Error("Payment not found");
    const before = paymentSnap.data() as any;
    const supplierRef = doc(db, "suppliers", before.supplierId);
    const supplierSnap = await tx.get(supplierRef);
    if (!supplierSnap.exists()) throw new Error("Supplier not found");
    const supplier = supplierSnap.data() as any;

    if (patch.amount !== undefined && patch.amount <= 0) {
      throw new Error("Payment amount must be greater than zero");
    }

    const changes = diffFields(before, patch, SUPPLIER_PAYMENT_EDITABLE_FIELDS);
    const amountDelta = (patch.amount ?? before.amount) - before.amount;

    if (amountDelta !== 0) {
      const totalPayable = supplier.totalPayable ?? 0;
      const amountPaidAfter = (supplier.amountPaid ?? 0) + amountDelta;
      const balanceAfter = totalPayable - amountPaidAfter;
      if (balanceAfter < 0) {
        throw new Error(
          `Edited amount of Rs. ${(patch.amount ?? before.amount).toLocaleString()} would overpay the supplier — total payable is Rs. ${totalPayable.toLocaleString()} but amount paid would become Rs. ${amountPaidAfter.toLocaleString()}`
        );
      }
      tx.update(supplierRef, {
        amountPaid: amountPaidAfter,
        balance: balanceAfter,
        paymentStatus: computeSupplierPaymentStatus(totalPayable, balanceAfter),
      });
      tx.update(paymentRef, {
        amount: patch.amount ?? before.amount,
        method: patch.method ?? before.method,
        reference: patch.reference ?? before.reference,
        note: patch.note ?? before.note,
        balanceAfter,
        updatedAt: serverTimestamp(),
      });
    } else if (changes.length > 0) {
      tx.update(paymentRef, { ...patch, updatedAt: serverTimestamp() });
    }

    writeAuditLog(tx, {
      collectionName: "supplierPayments",
      docId: paymentId,
      label: before.paymentNo,
      changes,
      performedBy,
    });
  });
}

// ─── SHIFTS (cash drawer open/close, daily reconciliation) ────────────────────

export interface ShiftOpenData {
  cashierId: string;
  cashierName: string;
  openingFloat: number;
  openNote?: string;
}

// A cashier can only ever have one open shift at a time. Firestore
// transactions can only tx.get() known doc refs, not run a `where` query, so
// this check has to happen as a plain query before the transaction starts —
// the same constraint createSale's getCandidateBatchIds already works around.
// It's a soft guard, not a hard lock: a genuine double-click race could still
// create two open shifts, but the worst case is a duplicate shift visible to
// a Manager on the Finance page, not a financial-integrity break the way
// overselling stock would be.
export async function openShift(data: ShiftOpenData): Promise<{ shiftId: string; shiftNo: string }> {
  if (data.openingFloat < 0) throw new Error("Opening float cannot be negative");
  const existing = await getCurrentOpenShift(data.cashierId);
  if (existing) throw new Error("You already have an open shift — close it before opening a new one.");

  return runTransaction(db, async (tx) => {
    const counterRef = doc(db, "counters", "shift");
    const counterDoc = await tx.get(counterRef);
    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const shiftNo = `SHIFT-${String(next).padStart(5, "0")}`;

    const shiftRef = doc(collection(db, "shifts"));
    tx.set(shiftRef, {
      shiftNo,
      cashierId: data.cashierId,
      cashierName: data.cashierName,
      status: "open",
      openingFloat: data.openingFloat,
      openedAt: serverTimestamp(),
      openNote: data.openNote ?? "",
      cashSalesTotal: 0,
      cardSalesTotal: 0,
      transferSalesTotal: 0,
      kokoPaySalesTotal: 0,
      salesCount: 0,
      cashExpensesTotal: 0,
    });

    return { shiftId: shiftRef.id, shiftNo };
  });
}

export async function getCurrentOpenShift(cashierId: string) {
  const snap = await getDocs(
    query(collection(db, "shifts"), where("cashierId", "==", cashierId), where("status", "==", "open"), limit(1))
  );
  return snap.empty ? null : { id: snap.docs[0].id, ...snap.docs[0].data() };
}

export async function closeShift(
  shiftId: string,
  data: { countedCash: number; closeNote?: string; performedBy: { uid: string; name: string } }
) {
  if (data.countedCash < 0) throw new Error("Counted cash cannot be negative");
  return runTransaction(db, async (tx) => {
    const shiftRef = doc(db, "shifts", shiftId);
    const shiftSnap = await tx.get(shiftRef);
    if (!shiftSnap.exists()) throw new Error("Shift not found");
    const shift = shiftSnap.data() as { status: string; cashierId: string; openingFloat: number; cashSalesTotal: number; cashExpensesTotal?: number };
    if (shift.status !== "open") throw new Error("Shift is already closed");
    if (shift.cashierId !== data.performedBy.uid) throw new Error("Only the cashier who opened this shift can close it");

    const expectedCash = shift.openingFloat + shift.cashSalesTotal - (shift.cashExpensesTotal || 0);
    const variance = data.countedCash - expectedCash;

    tx.update(shiftRef, {
      status: "closed",
      closedAt: serverTimestamp(),
      expectedCash,
      countedCash: data.countedCash,
      variance,
      closeNote: data.closeNote ?? "",
      reviewStatus: "pending",
    });

    return { expectedCash, countedCash: data.countedCash, variance };
  });
}

// Lets an Admin/Super Admin close a shift the original cashier never came
// back to close themselves (e.g. left open for days) — closeShift() is
// deliberately locked to the owning cashier, so an abandoned shift would
// otherwise stay "open" forever with no recovery path. Same expectedCash
// math as closeShift(), but stamps who actually closed it so it's visibly
// distinguishable from a normal self-close in Finance.
export async function adminCloseShift(
  shiftId: string,
  data: { countedCash: number; closeNote?: string; performedBy: { uid: string; name: string } }
) {
  if (data.countedCash < 0) throw new Error("Counted cash cannot be negative");
  return runTransaction(db, async (tx) => {
    const shiftRef = doc(db, "shifts", shiftId);
    const shiftSnap = await tx.get(shiftRef);
    if (!shiftSnap.exists()) throw new Error("Shift not found");
    const shift = shiftSnap.data() as { status: string; openingFloat: number; cashSalesTotal: number; cashExpensesTotal?: number };
    if (shift.status !== "open") throw new Error("Shift is already closed");

    const expectedCash = shift.openingFloat + shift.cashSalesTotal - (shift.cashExpensesTotal || 0);
    const variance = data.countedCash - expectedCash;

    tx.update(shiftRef, {
      status: "closed",
      closedAt: serverTimestamp(),
      expectedCash,
      countedCash: data.countedCash,
      variance,
      closeNote: data.closeNote ?? "",
      reviewStatus: "pending",
      forceClosed: true,
      closedById: data.performedBy.uid,
      closedByName: data.performedBy.name,
    });

    return { expectedCash, countedCash: data.countedCash, variance };
  });
}

export async function getShifts(opts?: { cashierId?: string; status?: ShiftStatus; fromDate?: Date; toDate?: Date }) {
  const constraints = [];
  if (opts?.cashierId) constraints.push(where("cashierId", "==", opts.cashierId));
  if (opts?.status) constraints.push(where("status", "==", opts.status));
  if (opts?.fromDate) constraints.push(where("openedAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("openedAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(query(collection(db, "shifts"), ...constraints, orderBy("openedAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function getShiftById(shiftId: string) {
  const snap = await getDoc(doc(db, "shifts", shiftId));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

export async function getSalesByShift(shiftId: string) {
  const snap = await getDocs(query(collection(db, "sales"), where("shiftId", "==", shiftId), orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function reviewShift(
  shiftId: string,
  data: { reviewStatus: Exclude<ShiftReviewStatus, "pending">; reviewNote?: string; performedBy: { uid: string; name: string } }
) {
  return updateDoc(doc(db, "shifts", shiftId), {
    reviewStatus: data.reviewStatus,
    reviewNote: data.reviewNote ?? "",
    reviewedAt: serverTimestamp(),
    reviewedById: data.performedBy.uid,
    reviewedByName: data.performedBy.name,
  });
}

// ─── EXPENSES (general business costs — rent, utilities, salaries, etc.) ──────

export interface ExpenseData {
  category: ExpenseCategory;
  amount: number;
  note?: string;
  paidById: string;
  paidByName: string;
  // Set when this expense was paid out of a cashier's physical cash drawer
  // (e.g. a maintenance callout paid in cash mid-shift) rather than out of
  // pocket/bank — must reference a still-open shift so its cashExpensesTotal
  // can be debited in the same transaction, keeping closeShift()'s
  // expectedCash accurate.
  shiftId?: string;
  shiftNo?: string;
}

export async function addExpense(data: ExpenseData): Promise<{ expenseId: string; expenseNo: string }> {
  if (data.amount <= 0) throw new Error("Expense amount must be greater than zero");
  const shiftRef = data.shiftId ? doc(db, "shifts", data.shiftId) : null;
  return runTransaction(db, async (tx) => {
    // Read before any write — a transaction's reads must all happen first.
    const counterRef = doc(db, "counters", "expense");
    const [counterDoc, shiftSnap] = await Promise.all([
      tx.get(counterRef),
      shiftRef ? tx.get(shiftRef) : Promise.resolve(null),
    ]);
    if (shiftRef && (!shiftSnap!.exists() || shiftSnap!.data().status !== "open")) {
      throw new Error("That shift is no longer open — it can't be debited for this expense.");
    }

    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const expenseNo = `EXP-${String(next).padStart(5, "0")}`;

    const expenseRef = doc(collection(db, "expenses"));
    tx.set(expenseRef, {
      expenseNo,
      category: data.category,
      amount: data.amount,
      note: data.note ?? "",
      paidById: data.paidById,
      paidByName: data.paidByName,
      ...(shiftRef ? { shiftId: data.shiftId, shiftNo: data.shiftNo ?? "" } : {}),
      createdAt: serverTimestamp(),
    });

    if (shiftRef) {
      tx.update(shiftRef, { cashExpensesTotal: increment(data.amount) });
    }

    return { expenseId: expenseRef.id, expenseNo };
  });
}

// ─── STOCK EXPENSES (shop's own stock used internally) ────────────────────────
// e.g. a keyboard taken off the shelf for the front-desk PC. In one
// transaction the stock leaves inventory (batches FIFO / chosen serials, like
// a Stock Out) and an Expense is logged at the items' true cost price, so
// Net Profit picks it up. No cash moves, so it's never linked to a shift.
// The consumed batches/units are stored on the expense so deleteExpense()
// can put the stock back exactly where it came from.

export interface StockExpenseItemData extends StockOutItemData {
  // Expense amount for this line as entered on the form. Omitted = use the
  // line's true cost (cost price × qty from the consumed batches/units).
  amount?: number;
}

export interface StockExpenseData {
  category: ExpenseCategory;
  note?: string;
  paidById: string;
  paidByName: string;
  location: StockLocation;
  items: StockExpenseItemData[];
}

export async function addStockExpense(data: StockExpenseData): Promise<{ expenseId: string; expenseNo: string; amount: number }> {
  if (data.items.length === 0) throw new Error("Add at least one item");
  const locLabel = data.location === "showroom" ? "Showroom" : "Stores";
  const isSerial = (item: StockOutItemData) => !!item.serialNumbers && item.serialNumbers.length > 0;

  const candidateBatchIds = await Promise.all(data.items.map((item) => getCandidateBatchIds(item.productId, data.location)));
  const resolvedUnits = await Promise.all(
    data.items.map((item) =>
      isSerial(item) ? getUnitsBySerialNumbers(item.productId, item.serialNumbers!) : Promise.resolve<any[]>([])
    )
  );

  return runTransaction(db, async (tx) => {
    // ---- Reads ----
    const counterRef = doc(db, "counters", "expense");
    const counterDoc = await tx.get(counterRef);
    const batchSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(candidateBatchIds[i].map((id) => tx.get(doc(db, "products", item.productId, "batches", id))))
      )
    );
    const unitSnaps: any[][] = await Promise.all(
      data.items.map((item, i) =>
        Promise.all(resolvedUnits[i].map((u) => tx.get(doc(db, "products", item.productId, "units", u.id))))
      )
    );

    const allocations = data.items.map((item, i) => {
      if (!isSerial(item)) {
        if (!item.qty || item.qty <= 0) throw new Error(`Enter a quantity for "${item.productName}".`);
        return allocateFifo(candidateBatchIds[i], batchSnaps[i], item.qty, item.productName);
      }
      if (resolvedUnits[i].length !== item.serialNumbers!.length) {
        throw new Error(`Some serial numbers for "${item.productName}" were not found.`);
      }
      const units = unitSnaps[i].map((snap, j) => {
        const u = snap.exists() ? (snap.data() as { status: string; location?: StockLocation; batchId: string }) : null;
        if (!u || u.status !== "in_stock" || (u.location ?? "stores") !== data.location) {
          throw new Error(`"${resolvedUnits[i][j].serialNumber}" is not available in ${locLabel}.`);
        }
        return { unitId: resolvedUnits[i][j].id as string, batchId: u.batchId };
      });
      return allocateFromUnits(candidateBatchIds[i], batchSnaps[i], units);
    });

    const round2 = (n: number) => Math.round(n * 100) / 100;
    const lines = data.items.map((item, i) => {
      const costTotal = round2(allocations[i].costPrice * item.qty);
      const entered = item.amount;
      if (entered != null && (!Number.isFinite(entered) || entered < 0)) {
        throw new Error(`Enter a valid amount for "${item.productName}".`);
      }
      return {
        productId: item.productId,
        productName: item.productName,
        sku: item.sku,
        qty: item.qty,
        serialNumbers: item.serialNumbers ?? [],
        unitIds: resolvedUnits[i].map((u) => u.id as string),
        costPrice: allocations[i].costPrice,
        costTotal,
        amount: entered != null ? round2(entered) : costTotal,
        batchAllocations: allocations[i].consumed.map((c) => ({ batchId: c.batchId, qty: c.qty })),
      };
    });
    const amount = round2(lines.reduce((s, l) => s + l.amount, 0));
    const costAmount = round2(lines.reduce((s, l) => s + l.costTotal, 0));
    if (amount <= 0) throw new Error("Expense amount must be greater than zero");

    // ---- Writes ----
    const current = counterDoc.exists() ? (counterDoc.data().value as number) : 0;
    const next = current + 1;
    tx.set(counterRef, { value: next });
    const expenseNo = `EXP-${String(next).padStart(5, "0")}`;

    const itemSummary = lines.map((l) => `${l.qty} × ${l.productName}`).join(", ");
    const expenseRef = doc(collection(db, "expenses"));
    tx.set(expenseRef, {
      expenseNo,
      category: data.category,
      amount,
      note: data.note?.trim() ? `${data.note.trim()} (${itemSummary})` : `Shop use: ${itemSummary}`,
      paidById: data.paidById,
      paidByName: data.paidByName,
      source: "stock",
      costAmount,
      stockLocation: data.location,
      stockItems: lines,
      createdAt: serverTimestamp(),
    });

    const stockField = data.location === "showroom" ? "showroomStock" : "storesStock";
    data.items.forEach((item, i) => {
      tx.update(doc(db, "products", item.productId), {
        totalStock: increment(-item.qty),
        [stockField]: increment(-item.qty),
      });
      for (const c of allocations[i].consumed) {
        tx.update(doc(db, "products", item.productId, "batches", c.batchId), {
          remainingQty: increment(-c.qty),
          status: c.remainingAfter <= 0 ? "depleted" : "active",
        });
      }
      for (const unitId of lines[i].unitIds) {
        tx.update(doc(db, "products", item.productId, "units", unitId), {
          status: "issued",
          expenseId: expenseRef.id,
          issuedAt: serverTimestamp(),
        });
      }
      tx.set(doc(collection(db, "stock_movements")), {
        productId: item.productId,
        type: "out",
        qty: -item.qty,
        referenceId: expenseRef.id,
        referenceType: "expense",
        note: `Shop use — ${expenseNo}`,
        performedBy: data.paidById,
        performedByName: data.paidByName,
        location: data.location,
        reason: "other",
        reasonDetail: "Shop use (expense)",
        createdAt: serverTimestamp(),
      });
    });

    return { expenseId: expenseRef.id, expenseNo, amount };
  });
}

// ─── EXPENSE CATEGORIES (user-defined, on top of the built-in ones) ───────────
// The category's name is stored directly as the expense's `category` value,
// so existing labeling (`LABEL[c] || c`) displays it without a lookup.

export async function getExpenseCategories(): Promise<{ id: string; name: string }[]> {
  const snap = await getDocs(query(collection(db, "expenseCategories"), orderBy("name")));
  return snap.docs.map((d) => ({ id: d.id, name: (d.data().name as string) || "" }));
}

export async function addExpenseCategory(name: string, reserved: string[] = []): Promise<{ id: string; name: string }> {
  const clean = name.trim().replace(/\s+/g, " ");
  if (!clean) throw new Error("Category name is required");
  if (clean.length > 40) throw new Error("Category name is too long (max 40 characters)");
  const lower = clean.toLowerCase();
  if (reserved.some((r) => r.toLowerCase() === lower)) throw new Error("That category already exists");
  const existing = await getExpenseCategories();
  if (existing.some((c) => c.name.toLowerCase() === lower)) throw new Error("That category already exists");
  const ref = await addDoc(collection(db, "expenseCategories"), { name: clean, createdAt: serverTimestamp() });
  return { id: ref.id, name: clean };
}

export async function deleteExpenseCategory(id: string) {
  await deleteDoc(doc(db, "expenseCategories", id));
}

export async function getExpenses(opts?: { category?: ExpenseCategory; fromDate?: Date; toDate?: Date }) {
  const constraints = [];
  if (opts?.category) constraints.push(where("category", "==", opts.category));
  if (opts?.fromDate) constraints.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(query(collection(db, "expenses"), ...constraints, orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function deleteExpense(expenseId: string, performedBy?: { uid: string; name: string }) {
  const expenseRef = doc(db, "expenses", expenseId);
  const expenseSnap = await getDoc(expenseRef);
  if (!expenseSnap.exists()) throw new Error("Expense not found");
  const expense = expenseSnap.data() as {
    amount: number;
    shiftId?: string;
    expenseNo?: string;
    source?: string;
    stockLocation?: StockLocation;
    stockItems?: { productId: string; qty: number; unitIds?: string[]; batchAllocations?: { batchId: string; qty: number }[] }[];
  };
  const shiftRef = expense.shiftId ? doc(db, "shifts", expense.shiftId) : null;

  return runTransaction(db, async (tx) => {
    // Read before any write — a transaction's reads must all happen first.
    const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;

    tx.delete(expenseRef);

    // Shop-use stock expense: put the items back on the shelf they came from.
    if (expense.source === "stock" && expense.stockItems?.length) {
      const loc = expense.stockLocation ?? "stores";
      const stockField = loc === "showroom" ? "showroomStock" : "storesStock";
      for (const item of expense.stockItems) {
        tx.update(doc(db, "products", item.productId), {
          totalStock: increment(item.qty),
          [stockField]: increment(item.qty),
        });
        for (const b of item.batchAllocations ?? []) {
          tx.update(doc(db, "products", item.productId, "batches", b.batchId), {
            remainingQty: increment(b.qty),
            status: "active",
          });
        }
        for (const unitId of item.unitIds ?? []) {
          tx.update(doc(db, "products", item.productId, "units", unitId), {
            status: "in_stock",
            expenseId: null,
            issuedAt: null,
          });
        }
        tx.set(doc(collection(db, "stock_movements")), {
          productId: item.productId,
          type: "in",
          qty: item.qty,
          referenceId: expenseId,
          referenceType: "expense_reversal",
          note: `Returned to stock — ${expense.expenseNo ?? "expense"} deleted`,
          performedBy: performedBy?.uid ?? "",
          performedByName: performedBy?.name ?? "",
          location: loc,
          createdAt: serverTimestamp(),
        });
      }
    }

    // Reverse this expense's debit from its shift's cash drawer so deleting
    // a mis-entered payout doesn't leave expectedCash permanently understated.
    // Only applies if the shift is still open — once closed, expectedCash/
    // variance are already computed and frozen, so there's nothing to correct.
    if (shiftSnap && shiftSnap.exists() && shiftSnap.data().status === "open") {
      tx.update(shiftRef!, { cashExpensesTotal: increment(-expense.amount) });
    }
  });
}

// Edits a saved expense: category, note and amount. Rules:
//  • Salary expenses are owned by the Salary page — not editable here.
//  • Paid from a till: an amount change re-debits that shift's
//    cashExpensesTotal, so it's only allowed while the shift is still open
//    (a closed shift's expected cash/variance are frozen).
//  • Shop use (from stock): items/qty stay locked; the amount is edited per
//    line (lineAmounts, same order as stockItems) and the total is their sum.
export async function updateExpense(
  expenseId: string,
  patch: { category?: ExpenseCategory; note?: string; amount?: number; lineAmounts?: number[] },
  performedBy: { uid: string; name: string }
) {
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const expenseRef = doc(db, "expenses", expenseId);

  return runTransaction(db, async (tx) => {
    const snap = await tx.get(expenseRef);
    if (!snap.exists()) throw new Error("Expense not found");
    const before = snap.data() as any;
    if (before.linkedSalaryPaymentId) {
      throw new Error("Salary expenses are managed from the Salary page.");
    }
    const shiftRef = before.shiftId ? doc(db, "shifts", before.shiftId) : null;
    const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;

    const update: Record<string, any> = {};
    if (patch.category !== undefined) {
      if (!String(patch.category).trim()) throw new Error("Choose a category");
      if (patch.category === "salaries") throw new Error("Salary expenses can only be created from the Salary page.");
      update.category = patch.category;
    }
    if (patch.note !== undefined) update.note = patch.note.trim();

    let newAmount: number | undefined;
    if (before.source === "stock") {
      if (patch.lineAmounts) {
        const items = (before.stockItems || []) as any[];
        if (patch.lineAmounts.length !== items.length) throw new Error("Item amounts don't match this expense's items.");
        const newItems = items.map((it, i) => {
          const a = patch.lineAmounts![i];
          if (!Number.isFinite(a) || a < 0) throw new Error(`Enter a valid amount for "${it.productName}".`);
          return { ...it, amount: round2(a) };
        });
        newAmount = round2(newItems.reduce((s, it) => s + it.amount, 0));
        update.stockItems = newItems;
      }
    } else if (patch.amount !== undefined) {
      if (!Number.isFinite(patch.amount)) throw new Error("Enter a valid amount");
      newAmount = round2(patch.amount);
    }

    if (newAmount !== undefined) {
      if (newAmount <= 0) throw new Error("Expense amount must be greater than zero");
      const delta = round2(newAmount - (before.amount || 0));
      if (delta !== 0) {
        if (shiftRef) {
          if (!shiftSnap!.exists() || shiftSnap!.data().status !== "open") {
            throw new Error(`${before.shiftNo ? `Shift ${before.shiftNo}` : "That shift"} is closed — this till payout's amount can no longer change.`);
          }
          tx.update(shiftRef, { cashExpensesTotal: increment(delta) });
        }
        update.amount = newAmount;
      }
    }

    const changes = diffFields(before, update, ["category", "note", "amount"]);
    if (changes.length === 0 && !update.stockItems) return { changed: false };

    tx.update(expenseRef, { ...update, updatedAt: serverTimestamp(), updatedById: performedBy.uid, updatedByName: performedBy.name });
    writeAuditLog(tx, {
      collectionName: "expenses",
      docId: expenseId,
      label: before.expenseNo,
      changes,
      performedBy,
    });
    return { changed: true };
  });
}

// ─── SALARY ─────────────────────────────────────────────────────────────────

export interface IssueSalaryPaymentData {
  userId: string;
  userName: string;
  userRole: string;
  type: SalaryType;
  amount: number;
  commissionBase?: number;
  commissionPercent?: number;
  commissionItems?: SalaryCommissionItem[];
  periodLabel: string;
  note?: string;
  issuedById: string;
  issuedByName: string;
  // Set when this payment was handed out of a cashier's physical cash
  // drawer rather than by bank/cheque — must reference a still-open shift
  // so its cashExpensesTotal can be debited in the same transaction,
  // keeping closeShift()'s expectedCash accurate. Mirrors addExpense()'s
  // shiftId link.
  shiftId?: string;
  shiftNo?: string;
}

// Issues a payment and, in the same transaction, logs a matching Expense
// (category "salaries") so Finance's existing Net Profit math picks it up
// automatically — no separate manual expense entry needed. Reuses the
// expense counter/sequence so it interleaves naturally with EXP-numbers
// logged directly from Finance > Expenses.
export async function issueSalaryPayment(
  data: IssueSalaryPaymentData
): Promise<{ salaryPaymentId: string; paymentNo: string; expenseId: string }> {
  if (data.amount <= 0) throw new Error("Salary amount must be greater than zero");
  const commissionItems = data.commissionItems || [];
  const shiftRef = data.shiftId ? doc(db, "shifts", data.shiftId) : null;
  return runTransaction(db, async (tx) => {
    // Firestore transactions require every tx.get() to happen before any
    // tx.set()/tx.update() — both counters must be read first, then both
    // bumped, rather than read-bump-read-bump. Linked sale/job docs are
    // read here too, so we can confirm none of them got claimed by another
    // commission payment between the picker loading and this submit.
    const salaryCounterRef = doc(db, "counters", "salary");
    const expenseCounterRef = doc(db, "counters", "expense");
    const itemRefs = commissionItems.map((item) =>
      doc(db, item.kind === "sale" ? "sales" : "jobs", item.id)
    );
    const [salaryCounterDoc, expenseCounterDoc, shiftSnap, ...itemDocs] = await Promise.all([
      tx.get(salaryCounterRef),
      tx.get(expenseCounterRef),
      shiftRef ? tx.get(shiftRef) : Promise.resolve(null),
      ...itemRefs.map((ref) => tx.get(ref)),
    ]);
    if (shiftRef && (!shiftSnap!.exists() || shiftSnap!.data().status !== "open")) {
      throw new Error("That shift is no longer open — it can't be debited for this payment.");
    }

    for (let i = 0; i < itemDocs.length; i++) {
      const item = commissionItems[i];
      const itemDoc = itemDocs[i];
      if (!itemDoc.exists()) throw new Error(`${item.kind === "sale" ? "Sale" : "Job"} ${item.number} no longer exists`);
      if (itemDoc.data().commissionPaymentId) {
        throw new Error(`${item.kind === "sale" ? "Sale" : "Job"} ${item.number} already has a commission payment linked`);
      }
    }

    const salaryCurrent = salaryCounterDoc.exists() ? (salaryCounterDoc.data().value as number) : 0;
    const salaryNext = salaryCurrent + 1;
    const paymentNo = `SAL-${String(salaryNext).padStart(5, "0")}`;

    const expenseCurrent = expenseCounterDoc.exists() ? (expenseCounterDoc.data().value as number) : 0;
    const expenseNext = expenseCurrent + 1;
    const expenseNo = `EXP-${String(expenseNext).padStart(5, "0")}`;

    tx.set(salaryCounterRef, { value: salaryNext });
    tx.set(expenseCounterRef, { value: expenseNext });

    const salaryRef = doc(collection(db, "salaryPayments"));
    const expenseRef = doc(collection(db, "expenses"));

    tx.set(expenseRef, {
      expenseNo,
      category: "salaries" as ExpenseCategory,
      amount: data.amount,
      note: `Salary payment ${paymentNo} — ${data.userName} (${data.periodLabel})`,
      paidById: data.issuedById,
      paidByName: data.issuedByName,
      linkedSalaryPaymentId: salaryRef.id,
      ...(shiftRef ? { shiftId: data.shiftId, shiftNo: data.shiftNo ?? "" } : {}),
      createdAt: serverTimestamp(),
    });

    tx.set(salaryRef, {
      paymentNo,
      userId: data.userId,
      userName: data.userName,
      userRole: data.userRole,
      type: data.type,
      amount: data.amount,
      commissionBase: data.commissionBase ?? null,
      commissionPercent: data.commissionPercent ?? null,
      commissionItems,
      periodLabel: data.periodLabel,
      note: data.note ?? "",
      issuedById: data.issuedById,
      issuedByName: data.issuedByName,
      linkedExpenseId: expenseRef.id,
      ...(shiftRef ? { shiftId: data.shiftId, shiftNo: data.shiftNo ?? "" } : {}),
      createdAt: serverTimestamp(),
    });

    itemRefs.forEach((ref) => tx.update(ref, { commissionPaymentId: salaryRef.id }));

    if (shiftRef) {
      tx.update(shiftRef, { cashExpensesTotal: increment(data.amount) });
    }

    return { salaryPaymentId: salaryRef.id, paymentNo, expenseId: expenseRef.id };
  });
}

export async function getSalaryPayments(opts?: { userId?: string; fromDate?: Date; toDate?: Date }): Promise<SalaryPayment[]> {
  const constraints = [];
  if (opts?.userId) constraints.push(where("userId", "==", opts.userId));
  if (opts?.fromDate) constraints.push(where("createdAt", ">=", Timestamp.fromDate(opts.fromDate)));
  if (opts?.toDate) constraints.push(where("createdAt", "<=", Timestamp.fromDate(opts.toDate)));
  const snap = await getDocs(query(collection(db, "salaryPayments"), ...constraints, orderBy("createdAt", "desc")));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })) as SalaryPayment[];
}

// Deletes both the salary payment and its linked expense together so
// Finance's Net Profit never ends up with an orphaned expense entry.
export async function deleteSalaryPayment(salaryPaymentId: string) {
  const salaryRef = doc(db, "salaryPayments", salaryPaymentId);
  const salarySnap = await getDoc(salaryRef);
  if (!salarySnap.exists()) throw new Error("Salary payment not found");
  const salaryData = salarySnap.data();
  const linkedExpenseId = salaryData.linkedExpenseId as string | undefined;
  const commissionItems = (salaryData.commissionItems || []) as SalaryCommissionItem[];
  const shiftId = salaryData.shiftId as string | undefined;
  const shiftRef = shiftId ? doc(db, "shifts", shiftId) : null;

  return runTransaction(db, async (tx) => {
    // Read before any write — a transaction's reads must all happen first.
    const shiftSnap = shiftRef ? await tx.get(shiftRef) : null;

    tx.delete(salaryRef);
    if (linkedExpenseId) tx.delete(doc(db, "expenses", linkedExpenseId));
    // Free up any sales/jobs this payment had claimed so they're selectable
    // again in a future commission payment.
    commissionItems.forEach((item) => {
      tx.update(doc(db, item.kind === "sale" ? "sales" : "jobs", item.id), { commissionPaymentId: null });
    });

    // Reverse this payment's debit from its shift's cash drawer, mirroring
    // deleteExpense() — only if the shift is still open.
    if (shiftSnap && shiftSnap.exists() && shiftSnap.data().status === "open") {
      tx.update(shiftRef!, { cashExpensesTotal: increment(-(salaryData.amount as number)) });
    }
  });
}

// Every team member except Super Admin — the business owner is never a
// payee, unconditionally (not just filtered from an Admin's own view).
export async function getPayableUsers(): Promise<UserProfile[]> {
  const users = await getTeamUsers();
  return users.filter((u) => u.role !== "Super Admin");
}

export async function setSalarySetup(uid: string, salarySetup: SalarySetup) {
  return updateDoc(doc(db, "users", uid), { salarySetup, updatedAt: serverTimestamp() });
}

// Resets an employee back to "Not configured" — removes the field entirely
// rather than writing an empty object, so getPayableUsers()/the Setup tab
// can tell "never set up" apart from "explicitly set to zero".
export async function clearSalarySetup(uid: string) {
  return updateDoc(doc(db, "users", uid), { salarySetup: deleteField(), updatedAt: serverTimestamp() });
}

// ─── SHOP SETTINGS ────────────────────────────────────────────────────────────

export async function getShopSettings() {
  const snap = await getDoc(doc(db, "shopSettings", "main"));
  return snap.exists() ? (snap.data() as ShopSettings) : null;
}

export async function updateShopSettings(data: Partial<ShopSettings>) {
  return setDoc(doc(db, "shopSettings", "main"), { ...data, updatedAt: serverTimestamp() }, { merge: true });
}

// ─── USER PROFILE ─────────────────────────────────────────────────────────────

export async function getUserProfile(uid: string): Promise<UserProfile | null> {
  const snap = await getDoc(doc(db, "users", uid));
  return snap.exists() ? ({ uid: snap.id, ...snap.data() } as UserProfile) : null;
}

export async function upsertUserProfile(uid: string, data: Partial<Omit<UserProfile, "uid" | "createdAt">>) {
  const ref = doc(db, "users", uid);
  const snap = await getDoc(ref);
  if (snap.exists()) {
    return updateDoc(ref, { ...data, updatedAt: serverTimestamp() });
  }
  // Team members are meant to be provisioned by an Admin+ via createTeamUser,
  // which always sets an explicit role. If this ever runs for a user with no
  // profile doc yet, default to the least-privileged role rather than Admin —
  // self-service profile saves should never be able to grant elevated access.
  return setDoc(ref, { uid, role: "Cashier", ...data, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
}

export async function updateTeamUser(
  uid: string,
  data: Partial<Pick<UserProfile, "displayName" | "role" | "status" | "permissions">>
) {
  return updateDoc(doc(db, "users", uid), { ...data, updatedAt: serverTimestamp() });
}

export async function getTeamUsers(): Promise<UserProfile[]> {
  const snap = await getDocs(query(collection(db, "users"), orderBy("createdAt", "asc")));
  return snap.docs.map((d) => ({ uid: d.id, ...d.data() } as UserProfile));
}

// Equality-only (no orderBy) so it doesn't need a composite index, and so the
// firestore.rules `resource.data.role == 'Technician'` read rule can hold for
// every doc the query returns — letting any staff member (not just Admin+)
// list technicians to assign a job to.
export async function getTechnicians(): Promise<UserProfile[]> {
  const snap = await getDocs(query(collection(db, "users"), where("role", "==", "Technician")));
  return snap.docs
    .map((d) => ({ uid: d.id, ...d.data() } as UserProfile))
    .filter((u) => u.status !== "inactive")
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export async function createTeamUser(
  email: string,
  password: string,
  displayName: string,
  role: string
): Promise<void> {
  // Use a secondary app instance so the current admin session is not affected
  const secondaryApp = initializeApp(firebaseConfig, `secondary-${Date.now()}`);
  const secondaryAuth = getAuth(secondaryApp);
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    await setDoc(doc(db, "users", cred.user.uid), {
      uid: cred.user.uid,
      email,
      displayName,
      role,
      status: "active",
      ...(isEditableRole(role) ? { permissions: getDefaultPermissions(role) } : {}),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } finally {
    await signOut(secondaryAuth);
    await deleteApp(secondaryApp);
  }
}

// One-time, idempotent backfill so every existing Manager/Cashier/Technician
// doc has a fully-seeded permissions map — new accounts get this from
// createTeamUser already. Safe to re-run: only touches docs missing a key,
// and never clobbers an existing override.
export async function backfillUserPermissions(): Promise<{ usersTouched: number }> {
  const users = await getTeamUsers();
  let touched = 0;
  for (const u of users) {
    if (!isEditableRole(u.role)) continue;
    const isComplete = !!u.permissions && PERMISSION_CATALOG.every((p) => p.key in u.permissions!);
    if (isComplete) continue;
    const merged = { ...getDefaultPermissions(u.role), ...(u.permissions ?? {}) };
    await updateTeamUser(u.uid, { permissions: merged });
    touched++;
  }
  return { usersTouched: touched };
}

// ─── FIREBASE USAGE STATS ─────────────────────────────────────────────────────

export interface CollectionStat {
  key: string;
  label: string;
  count: number;
  avgBytes: number;
}

export async function getUsageStats(): Promise<CollectionStat[]> {
  const targets = [
    { key: "sales",           label: "Sales",            avgBytes: 1000 },
    { key: "quotations",      label: "Quotations",       avgBytes: 900  },
    { key: "jobs",            label: "Jobs",             avgBytes: 900  },
    { key: "stock_movements", label: "Stock Movements",  avgBytes: 350  },
    { key: "products",        label: "Products",         avgBytes: 700  },
    { key: "customers",       label: "Customers",        avgBytes: 400  },
    { key: "warranties",      label: "Warranties",       avgBytes: 500  },
    { key: "sub_categories",  label: "Sub Categories",   avgBytes: 250  },
    { key: "users",           label: "Users",            avgBytes: 400  },
    { key: "suppliers",       label: "Suppliers",        avgBytes: 350  },
    { key: "main_categories", label: "Main Categories",  avgBytes: 200  },
    { key: "brands",          label: "Brands",           avgBytes: 200  },
    { key: "services",        label: "Services",         avgBytes: 500  },
    { key: "auditLog",        label: "Audit Log",        avgBytes: 400  },
    { key: "grns",            label: "GRNs",             avgBytes: 700  },
    { key: "stockTransfers",  label: "Stock Transfers",  avgBytes: 600  },
    { key: "stockOuts",       label: "Stock Outs",       avgBytes: 500  },
    { key: "supplierPayments",label: "Supplier Payments",avgBytes: 350  },
    { key: "shifts",          label: "Shifts",           avgBytes: 400  },
    { key: "expenses",        label: "Expenses",         avgBytes: 350  },
    { key: "salaryPayments",  label: "Salary Payments",  avgBytes: 350  },
  ];

  const results = await Promise.all(
    targets.map(async (t) => {
      const snap = await getCountFromServer(collection(db, t.key));
      return { ...t, count: snap.data().count };
    })
  );

  return results;
}

export async function getCollectionData(collectionName: string): Promise<Record<string, any>[]> {
  const snap = await getDocs(collection(db, collectionName));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

// ─── CLEAN COLLECTION ─────────────────────────────────────────────────────────

const SUBCOLLECTIONS: Record<string, string[]> = {
  products: ["batches"],
  sales: ["saleItems"],
  jobs: ["statusHistory"],
  grns: ["grnItems"],
  stockTransfers: ["transferItems"],
  stockOuts: ["stockOutItems"],
};

export async function cleanCollection(collectionName: string): Promise<number> {
  let totalDeleted = 0;
  while (true) {
    const snap = await getDocs(query(collection(db, collectionName), limit(500)));
    if (snap.empty) break;
    const subcols = SUBCOLLECTIONS[collectionName] ?? [];
    for (const docSnap of snap.docs) {
      for (const sub of subcols) {
        let subSnap;
        do {
          subSnap = await getDocs(query(collection(db, collectionName, docSnap.id, sub), limit(500)));
          if (!subSnap.empty) {
            const subBatch = writeBatch(db);
            subSnap.docs.forEach((d) => subBatch.delete(d.ref));
            await subBatch.commit();
          }
        } while (subSnap.docs.length === 500);
      }
    }
    const batch = writeBatch(db);
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    totalDeleted += snap.docs.length;
    if (snap.docs.length < 500) break;
  }
  return totalDeleted;
}

// ─── STOCK RECALCULATION ──────────────────────────────────────────────────────
// Rebuilds totalStock / storesStock / showroomStock from each product's batches
// (sum of remainingQty by location). Repairs products whose aggregates drifted,
// e.g. from the old edit form overwriting totalStock. Products with no batches
// are left alone so legacy stock is never wiped. Safe to run any time.

export async function recalculateProductStock(): Promise<{
  checked: number;
  fixed: { name: string; before: string; after: string }[];
}> {
  const productsSnap = await getDocs(collection(db, "products"));
  const fixed: { name: string; before: string; after: string }[] = [];

  for (const productDoc of productsSnap.docs) {
    const p = productDoc.data() as { name?: string; totalStock?: number; storesStock?: number; showroomStock?: number; damagedStock?: number };
    const batchesSnap = await getDocs(collection(db, "products", productDoc.id, "batches"));
    if (batchesSnap.empty) continue;

    let stores = 0;
    let showroom = 0;
    let damaged = 0;
    for (const b of batchesSnap.docs) {
      const d = b.data() as { remainingQty?: number; location?: InventoryLocation };
      const qty = Math.max(0, d.remainingQty ?? 0);
      const loc = d.location ?? "stores";
      if (loc === "showroom") showroom += qty;
      else if (loc === "damaged") damaged += qty;
      else stores += qty;
    }
    // Damaged stock is held apart and never counted as sellable stock.
    const total = stores + showroom;

    if (p.totalStock !== total || p.storesStock !== stores || p.showroomStock !== showroom || (p.damagedStock ?? 0) !== damaged) {
      await updateDoc(productDoc.ref, { totalStock: total, storesStock: stores, showroomStock: showroom, damagedStock: damaged });
      fixed.push({
        name: p.name ?? productDoc.id,
        before: `${p.totalStock ?? 0} (S ${p.storesStock ?? 0} / SR ${p.showroomStock ?? 0})`,
        after: `${total} (S ${stores} / SR ${showroom})`,
      });
    }
  }

  return { checked: productsSnap.size, fixed };
}

// ─── STOCK LOCATION MIGRATION (one-time) ──────────────────────────────────────
// Introducing the Stores/Showroom split requires every pre-existing batch and
// unit to be tagged with a location, and every product to gain storesStock/
// showroomStock aggregates. Everything becomes Stores Stock — nothing is
// sellable via POS until it's Transferred to Showroom.

export async function getStockLocationMigrationStatus(): Promise<{
  done: boolean;
  migratedAt?: any;
  migratedByName?: string;
} | null> {
  const snap = await getDoc(doc(db, "migrations", "stockLocation"));
  return snap.exists() ? (snap.data() as any) : null;
}

export async function migrateStockToLocations(
  migratedBy: { uid: string; name: string }
): Promise<{ productsTouched: number; batchesTouched: number; unitsTouched: number }> {
  const productsSnap = await getDocs(collection(db, "products"));
  let productsTouched = 0;
  let batchesTouched = 0;
  let unitsTouched = 0;

  for (const productDoc of productsSnap.docs) {
    const product = productDoc.data() as { totalStock?: number; storesStock?: number; showroomStock?: number };
    const [batchesSnap, unitsSnap] = await Promise.all([
      getDocs(collection(db, "products", productDoc.id, "batches")),
      getDocs(collection(db, "products", productDoc.id, "units")),
    ]);

    // Only touch documents that don't already have a location — safe to
    // re-run after an interruption without redoing already-migrated work.
    const pending: { ref: any; data: Record<string, any> }[] = [];
    for (const b of batchesSnap.docs) {
      if (!b.data().location) {
        pending.push({ ref: b.ref, data: { location: "stores" } });
        batchesTouched++;
      }
    }
    for (const u of unitsSnap.docs) {
      if (!u.data().location) {
        pending.push({ ref: u.ref, data: { location: "stores" } });
        unitsTouched++;
      }
    }
    if (product.storesStock === undefined || product.showroomStock === undefined) {
      pending.push({ ref: productDoc.ref, data: { storesStock: product.totalStock ?? 0, showroomStock: 0 } });
    }

    if (pending.length === 0) continue;
    for (let i = 0; i < pending.length; i += 450) {
      const wb = writeBatch(db);
      pending.slice(i, i + 450).forEach((p) => wb.update(p.ref, p.data));
      await wb.commit();
    }
    productsTouched++;
  }

  await setDoc(doc(db, "migrations", "stockLocation"), {
    done: true,
    migratedAt: serverTimestamp(),
    migratedById: migratedBy.uid,
    migratedByName: migratedBy.name,
  });

  return { productsTouched, batchesTouched, unitsTouched };
}
