"use client";
import { useEffect, useState, useRef } from "react";
import { getProducts, getCustomerByPhone, addCustomer, createSale, getBatches, getAvailableUnits, getMainCategories, getSubCategories, getCurrentOpenShift, openShift, closeShift, getJobsByStatus, updateJobStatus, getServices } from "@/lib/firestore";
import { Product, Customer, CartItem, MainCategory, SubCategory, Shift, SalePaymentMethod, SalePaymentSplit, SALE_PAYMENT_METHODS, SALE_PAYMENT_METHOD_LABEL, CREDIT_SETTLE_METHODS, jobServicesTotal, jobBillableServices, formatJobEstimate, Service, JobServiceItem } from "@/types";
import { Search, Plus, Minus, Trash2, Printer, User, X, Check, Download, Mail, Wallet, Lock, Wrench, Package, Hammer, Edit2, Clock } from "lucide-react";
import { dateInputValue } from "@/lib/dates";
import { useAuth } from "@/hooks/useAuth";
import { useCustomerSearch } from "@/hooks/useCustomerSearch";
import BillPrint from "@/components/pos/BillPrint";
import { useReactToPrint } from "react-to-print";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { downloadElementAsPdf, getElementPdfBase64 } from "@/lib/pdf";
import AccessRestricted from "@/components/ui/AccessRestricted";
import RefreshButton from "@/components/ui/RefreshButton";

// A quick service on the bill. `service` (a snapshot of the catalog entry)
// and `values` (raw inputs keyed by field id) let the line be reopened and
// edited even if the service is changed or removed meanwhile; both are
// stripped before the sale is saved — `fields` is the printable copy.
// "YYYY-MM-DD" (local) n days from today — credit due-date input values.
function dateAfterDays(n: number) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return dateInputValue(d);
}

type PosServiceLine = JobServiceItem & { service: Service; values: Record<string, string | boolean> };

type ServiceModalState = {
  service: Service;
  editingId: string | null;
  price: string;
  costPrice: string;
  values: Record<string, string | boolean>;
  error: string;
};

// Override a cart line's selling price for this bill only — the product/batch
// price in the catalog is untouched. The original price is kept in `listPrice`
// so the line can show it; the key is dropped again once it's back to normal.
function withUnitPrice(item: CartItem, price: number): CartItem {
  const { listPrice: prevList, ...rest } = item;
  const listPrice = prevList ?? item.unitPrice;
  const unitPrice = Math.max(0, Math.round(price || 0));
  const discount = Math.min(item.discount, unitPrice);
  return {
    ...rest,
    unitPrice,
    discount,
    lineTotal: item.qty * (unitPrice - discount),
    ...(unitPrice !== listPrice ? { listPrice } : {}),
  };
}

export default function SalesPage() {
  const { user, userDisplayName, can } = useAuth();
  const canView = can("sales.view");
  const canViewServiceCost = can("services.viewCost");
  const [products, setProducts] = useState<Product[]>([]);
  const [mainCats, setMainCats] = useState<MainCategory[]>([]);
  const [subCats, setSubCats] = useState<SubCategory[]>([]);
  const [filterMainCat, setFilterMainCat] = useState("");
  const [filterSubCat, setFilterSubCat] = useState("");
  const [cart, setCart] = useState<CartItem[]>([]);
  const [productSearch, setProductSearch] = useState("");
  const [customerSearch, setCustomerSearch] = useState("");
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [showCustomerPicker, setShowCustomerPicker] = useState(false);
  const [showAddCustomer, setShowAddCustomer] = useState(false);
  const [discount, setDiscount] = useState(0);
  // 2+ selected = split payment (e.g. Cash + Card). KokoPay can never appear
  // alongside another method — selecting it replaces the whole array, and
  // selecting anything else while it's active replaces it right back out.
  const [selectedMethods, setSelectedMethods] = useState<SalePaymentMethod[]>(["cash"]);
  const [splitAmounts, setSplitAmounts] = useState<Record<string, string>>({});
  // Surcharge % for a single-method Card or KokoPay sale. Which method it
  // belongs to is derived from selectedMethods (see chargeMethod below).
  const [chargePercent, setChargePercent] = useState(0);
  const [chargeModalMethod, setChargeModalMethod] = useState<"card" | "kokopay" | null>(null);
  const [chargePercentInput, setChargePercentInput] = useState("");
  const [amountTendered, setAmountTendered] = useState("");
  // Credit sale (selectedMethods === ["credit"]): customer takes the goods
  // now and pays by the due date. An optional advance can be taken up front.
  const [creditDueDate, setCreditDueDate] = useState(() => dateAfterDays(14));
  const [creditAdvance, setCreditAdvance] = useState("");
  const [creditAdvanceMethod, setCreditAdvanceMethod] = useState<SalePaymentMethod>("cash");
  // Same "credit" method, two flavours: "credit" (goods now, pay later) or
  // "advance" (customer pays a deposit now, the balance on a later date).
  const [creditKind, setCreditKind] = useState<"credit" | "advance">("credit");
  const [note, setNote] = useState("");
  const [completedSale, setCompletedSale] = useState<any>(null);
  const [processing, setProcessing] = useState(false);
  const [newCustomerForm, setNewCustomerForm] = useState({ name: "", phone: "", email: "" });
  const [savingCustomer, setSavingCustomer] = useState(false);
  const [addCustomerError, setAddCustomerError] = useState("");
  const [batchPickerProduct, setBatchPickerProduct] = useState<Product | null>(null);
  const [productBatches, setProductBatches] = useState<any[]>([]);
  const [loadingBatches, setLoadingBatches] = useState(false);
  const [pointsToRedeem, setPointsToRedeem] = useState(0);
  const [serialPickerProduct, setSerialPickerProduct] = useState<Product | null>(null);
  const [availableUnits, setAvailableUnits] = useState<{ id: string; serialNumber: string; batchId: string; costPrice: number; sellingPrice?: number | null }[]>([]);
  const [selectedUnitIds, setSelectedUnitIds] = useState<string[]>([]);
  const [loadingUnits, setLoadingUnits] = useState(false);

  // Jobs ready to be billed & handed back — only "ready" (repaired, not yet
  // delivered) jobs show up here, so a job can't be attached/billed twice.
  // Legacy "done" jobs are included too, since that status was retired.
  const [billableJobs, setBillableJobs] = useState<any[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [attachedJob, setAttachedJob] = useState<any | null>(null);
  // Final-cost prompt shown when a job is picked: the cashier sees the
  // estimate (or range) and the advance, then confirms the final price.
  const [jobCostPrompt, setJobCostPrompt] = useState<{ job: any; value: string } | null>(null);
  const [showJobPicker, setShowJobPicker] = useState(false);
  const [jobSearch, setJobSearch] = useState("");

  // Quick services (Services tab) — short fixes billed on the spot, alongside
  // any products and an attached job on the same bill.
  const [catalogTab, setCatalogTab] = useState<"products" | "services">("products");
  const [services, setServices] = useState<Service[]>([]);
  const [serviceSearch, setServiceSearch] = useState("");
  const [serviceLines, setServiceLines] = useState<PosServiceLine[]>([]);
  const [serviceModal, setServiceModal] = useState<ServiceModalState | null>(null);

  // Per-sale warranty override on a cart line (Admin / granted users only).
  const canEditWarranty = can("sales.editWarranty");
  // Admin/Super Admin always; others only if granted from Settings > Team.
  const canSellBelowMin = can("sales.sellBelowMinPrice");
  // Per-bill selling price override, and seeing product cost prices in POS.
  const canEditPrice = can("sales.editPrice");
  const canViewProductCost = can("sales.viewCost");
  const canEditLine = canEditWarranty || canEditPrice;
  const [warrantyModal, setWarrantyModal] = useState<{ tempId: string; months: string; note: string; price: string; error: string } | null>(null);

  const [downloadingBill, setDownloadingBill] = useState(false);
  const printRef = useRef<HTMLDivElement>(null);
  const handlePrint = useReactToPrint({ content: () => printRef.current });

  const [confirmingEmailBill, setConfirmingEmailBill] = useState(false);
  const [sendingBillEmail, setSendingBillEmail] = useState(false);
  const [billEmailNotice, setBillEmailNotice] = useState("");

  const [currentShift, setCurrentShift] = useState<Shift | null>(null);
  const [shiftLoading, setShiftLoading] = useState(true);
  const [showOpenShift, setShowOpenShift] = useState(false);
  const [openingFloatInput, setOpeningFloatInput] = useState("");
  const [openNoteInput, setOpenNoteInput] = useState("");
  const [openingShift, setOpeningShift] = useState(false);
  const [openShiftError, setOpenShiftError] = useState("");
  const [showCloseShift, setShowCloseShift] = useState(false);
  const [countedCashInput, setCountedCashInput] = useState("");
  const [closeNoteInput, setCloseNoteInput] = useState("");
  const [closingShift, setClosingShift] = useState(false);
  const [closeShiftError, setCloseShiftError] = useState("");
  const [closeSummary, setCloseSummary] = useState<{ expectedCash: number; countedCash: number; variance: number } | null>(null);

  // Draft persistence — the in-progress bill (cart, customer, payment inputs…)
  // is mirrored to sessionStorage so navigating to another page (or the
  // browser reloading/discarding the tab) doesn't wipe it. Keyed per user so
  // a different login on the same browser never inherits someone's cart.
  const draftKey = user ? `mfixpro.posDraft.${user.uid}` : null;
  const draftRestored = useRef(false);

  useEffect(() => {
    if (!draftKey || draftRestored.current) return;
    draftRestored.current = true;
    try {
      const raw = sessionStorage.getItem(draftKey);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (Array.isArray(d.cart)) setCart(d.cart);
      if (Array.isArray(d.serviceLines)) setServiceLines(d.serviceLines);
      if (d.selectedCustomer) setSelectedCustomer(d.selectedCustomer);
      if (d.attachedJob) setAttachedJob(d.attachedJob);
      if (typeof d.discount === "number") setDiscount(d.discount);
      if (typeof d.pointsToRedeem === "number") setPointsToRedeem(d.pointsToRedeem);
      if (Array.isArray(d.selectedMethods) && d.selectedMethods.length) setSelectedMethods(d.selectedMethods);
      if (d.splitAmounts && typeof d.splitAmounts === "object") setSplitAmounts(d.splitAmounts);
      if (typeof d.chargePercent === "number") setChargePercent(d.chargePercent);
      if (typeof d.amountTendered === "string") setAmountTendered(d.amountTendered);
      if (typeof d.creditDueDate === "string" && d.creditDueDate) setCreditDueDate(d.creditDueDate);
      if (typeof d.creditAdvance === "string") setCreditAdvance(d.creditAdvance);
      if (typeof d.creditAdvanceMethod === "string") setCreditAdvanceMethod(d.creditAdvanceMethod);
      if (d.creditKind === "credit" || d.creditKind === "advance") setCreditKind(d.creditKind);
      if (typeof d.note === "string") setNote(d.note);
      if (d.catalogTab === "products" || d.catalogTab === "services") setCatalogTab(d.catalogTab);
      if (typeof d.productSearch === "string") setProductSearch(d.productSearch);
      if (typeof d.serviceSearch === "string") setServiceSearch(d.serviceSearch);
      if (typeof d.filterMainCat === "string") setFilterMainCat(d.filterMainCat);
      if (typeof d.filterSubCat === "string") setFilterSubCat(d.filterSubCat);
    } catch (err) {
      console.error("Failed to restore POS draft:", err);
    }
  }, [draftKey]);

  useEffect(() => {
    if (!draftKey || !draftRestored.current) return;
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({
        cart, serviceLines, selectedCustomer, attachedJob, discount, pointsToRedeem,
        selectedMethods, splitAmounts, chargePercent, amountTendered, note,
        creditDueDate, creditAdvance, creditAdvanceMethod, creditKind,
        catalogTab, productSearch, serviceSearch, filterMainCat, filterSubCat,
      }));
    } catch {
      // Storage full / blocked (private mode) — the POS still works, just unsaved.
    }
  }, [draftKey, cart, serviceLines, selectedCustomer, attachedJob, discount, pointsToRedeem,
      selectedMethods, splitAmounts, chargePercent, amountTendered, note,
      creditDueDate, creditAdvance, creditAdvanceMethod, creditKind,
      catalogTab, productSearch, serviceSearch, filterMainCat, filterSubCat]);

  async function handleDownloadBill() {
    if (!printRef.current || downloadingBill) return;
    setDownloadingBill(true);
    try {
      await downloadElementAsPdf(printRef.current, `${completedSale?.invoiceNo || "invoice"}.pdf`);
    } finally {
      setDownloadingBill(false);
    }
  }

  async function handleSendBillEmail() {
    if (!printRef.current || !completedSale?.customerEmail || sendingBillEmail) return;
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
          saleId: completedSale.saleId,
          pdfBase64,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send email");
      setBillEmailNotice(`Emailed ${completedSale.customerEmail}.`);
    } catch (err: any) {
      setBillEmailNotice(err?.message || "Failed to send email.");
    } finally {
      setSendingBillEmail(false);
      setConfirmingEmailBill(false);
    }
  }

  // A failed services read (e.g. rules not deployed yet) must not take
  // the whole POS down with it — products/jobs still load, the tab is empty.
  // Only "ready" (plus legacy "done") jobs are billable, and customers are
  // searched on demand in the picker — neither loads the full history, so
  // opening the POS doesn't get more expensive as jobs/customers pile up.
  // force = true (Refresh button) skips the shared product/category cache.
  async function loadPosData(force = false) {
    const opts = { force };
    const [p, mc, sc, j, sv] = await Promise.all([
      getProducts(opts), getMainCategories(opts), getSubCategories(undefined, opts), getJobsByStatus(["ready", "done"]),
      getServices().catch((err) => { console.error("Failed to load services:", err); return []; }),
    ]);
    setServices((sv as Service[]).filter(s => s.active !== false));
    // POS only sells from Showroom Stock — items with stock only in Stores
    // must be Transferred to Showroom first.
    setProducts(p.filter((p: any) => p.active && p.showroomStock > 0) as Product[]);
    setMainCats(mc as MainCategory[]);
    setSubCats(sc as SubCategory[]);
    setBillableJobs(j);
    setJobsLoaded(true);
  }

  useEffect(() => {
    loadPosData();
  }, []);

  // A restored draft may reference a job that was billed/delivered elsewhere
  // since — drop it so it can't be billed twice.
  useEffect(() => {
    if (jobsLoaded && attachedJob && !billableJobs.some((j: any) => j.id === attachedJob.id)) {
      setAttachedJob(null);
    }
  }, [jobsLoaded, billableJobs, attachedJob]);

  useEffect(() => {
    async function loadShift() {
      if (!user) return;
      setShiftLoading(true);
      const shift = await getCurrentOpenShift(user.uid);
      setCurrentShift(shift as Shift | null);
      setShiftLoading(false);
    }
    loadShift();
  }, [user]);

  const handleOpenShift = async () => {
    if (!user) return;
    const openingFloat = Number(openingFloatInput);
    if (!openingFloatInput || openingFloat < 0) {
      setOpenShiftError("Enter a valid opening float");
      return;
    }
    setOpeningShift(true);
    setOpenShiftError("");
    try {
      const { shiftId, shiftNo } = await openShift({
        cashierId: user.uid,
        cashierName: userDisplayName || "Cashier",
        openingFloat,
        openNote: openNoteInput || undefined,
      });
      setCurrentShift({
        id: shiftId,
        shiftNo,
        cashierId: user.uid,
        cashierName: userDisplayName || "Cashier",
        status: "open",
        openingFloat,
        openedAt: null,
        cashSalesTotal: 0,
        cardSalesTotal: 0,
        transferSalesTotal: 0,
        kokoPaySalesTotal: 0,
        salesCount: 0,
        cashExpensesTotal: 0,
      });
      setShowOpenShift(false);
      setOpeningFloatInput("");
      setOpenNoteInput("");
    } catch (err: any) {
      setOpenShiftError(err?.message || "Failed to open shift");
    }
    setOpeningShift(false);
  };

  const handleCloseShift = async () => {
    if (!user || !currentShift) return;
    const countedCash = Number(countedCashInput);
    if (!countedCashInput || countedCash < 0) {
      setCloseShiftError("Enter a valid counted cash amount");
      return;
    }
    setClosingShift(true);
    setCloseShiftError("");
    try {
      const result = await closeShift(currentShift.id, {
        countedCash,
        closeNote: closeNoteInput || undefined,
        performedBy: { uid: user.uid, name: userDisplayName || "Cashier" },
      });
      setCloseSummary(result);
      setCurrentShift(null);
      setShowCloseShift(false);
      setCountedCashInput("");
      setCloseNoteInput("");
    } catch (err: any) {
      setCloseShiftError(err?.message || "Failed to close shift");
    }
    setClosingShift(false);
  };

  const filterSubCatOptions = subCats.filter(s => s.mainCategoryId === filterMainCat);

  const filteredProducts = products.filter(p => {
    const matchesSearch =
      p.name.toLowerCase().includes(productSearch.toLowerCase()) || p.sku?.includes(productSearch) || p.barcode?.includes(productSearch.trim());
    if (!matchesSearch) return false;
    if (filterMainCat && p.mainCategoryId !== filterMainCat) return false;
    if (filterSubCat && p.subCategoryId !== filterSubCat) return false;
    return true;
  });

  const { results: filteredCustomers, searching: searchingCustomers } = useCustomerSearch(customerSearch);

  const filteredJobs = jobSearch
    ? billableJobs.filter(j =>
        j.jobNo?.toLowerCase().includes(jobSearch.toLowerCase()) ||
        j.customerName?.toLowerCase().includes(jobSearch.toLowerCase()) ||
        j.customerPhone?.includes(jobSearch)
      ).slice(0, 20)
    : billableJobs.slice(0, 20);

  // Pre-fill: the Repair Cost if one was set, else the services total, else
  // a single-price estimate. A range with nothing else is left blank so the
  // cashier must type the agreed price.
  const openJobCostPrompt = (job: any) => {
    const services = job.services || [];
    const hasRange = (Number(job.estimatedCostMax) || 0) > (Number(job.estimatedCost) || 0);
    const prefill =
      job.repairCost != null ? job.repairCost
      : services.length > 0 ? jobServicesTotal(services)
      : hasRange ? ""
      : job.estimatedCost || "";
    setJobCostPrompt({ job, value: prefill === "" ? "" : String(prefill) });
  };

  const confirmJobCost = () => {
    if (!jobCostPrompt) return;
    const finalCost = Number(jobCostPrompt.value);
    if (jobCostPrompt.value === "" || !(finalCost >= 0)) return;
    // repairCost drives jobBillableServices (lines + advance deduction); the
    // original is kept so checkout knows whether to save a new final cost.
    const original = jobCostPrompt.job.posOriginalRepairCost !== undefined
      ? jobCostPrompt.job.posOriginalRepairCost
      : jobCostPrompt.job.repairCost ?? null;
    const job = jobCostPrompt.job;
    const isNewAttach = attachedJob?.id !== job.id;
    setAttachedJob({ ...job, repairCost: finalCost, posOriginalRepairCost: original });
    setJobCostPrompt(null);
    // If this job's customer already has a loyalty account, select it too —
    // otherwise the job's own name/phone/email are used at checkout.
    if (isNewAttach && job.customerPhone) {
      getCustomerByPhone(job.customerPhone)
        .then((match) => { if (match) setSelectedCustomer(match as Customer); })
        .catch(() => {});
    }
  };

  const selectJob = (job: any) => {
    openJobCostPrompt(job);
    setShowJobPicker(false);
    setJobSearch("");
  };

  const detachJob = () => setAttachedJob(null);

  const filteredServices = services.filter(s => {
    const q = serviceSearch.trim().toLowerCase();
    return !q || s.name.toLowerCase().includes(q) || (s.description || "").toLowerCase().includes(q);
  });

  const openServiceModal = (service: Service, line?: PosServiceLine) => {
    const values: Record<string, string | boolean> = {};
    for (const f of service.customFields || []) values[f.id] = line?.values[f.id] ?? (f.type === "checkbox" ? false : "");
    setServiceModal({
      service,
      editingId: line?.id ?? null,
      price: String(line ? line.price : service.defaultPrice ?? 0),
      costPrice: String(line ? line.costPrice ?? 0 : service.costPrice ?? 0),
      values,
      error: "",
    });
  };

  const editServiceLine = (line: PosServiceLine) => openServiceModal(line.service, line);

  const saveServiceLine = () => {
    if (!serviceModal) return;
    const { service, editingId, values } = serviceModal;
    const price = Number(serviceModal.price);
    if (serviceModal.price === "" || isNaN(price) || price < 0) {
      setServiceModal({ ...serviceModal, error: "Enter a valid price." });
      return;
    }
    // Only cost-permitted users can change the cost; everyone else silently
    // carries the catalog cost so profit reports stay accurate.
    const costPrice = canViewServiceCost
      ? (serviceModal.costPrice === "" ? 0 : Number(serviceModal.costPrice))
      : Number(service.costPrice) || 0;
    if (isNaN(costPrice) || costPrice < 0) {
      setServiceModal({ ...serviceModal, error: "Enter a valid cost price." });
      return;
    }
    const fields: { label: string; value: string }[] = [];
    for (const f of service.customFields || []) {
      const v = values[f.id];
      if (f.type === "checkbox") {
        if (f.required && !v) {
          setServiceModal({ ...serviceModal, error: `"${f.label}" must be ticked.` });
          return;
        }
        fields.push({ label: f.label, value: v ? "Yes" : "No" });
        continue;
      }
      const text = String(v ?? "").trim();
      if (!text) {
        if (f.required) {
          setServiceModal({ ...serviceModal, error: `"${f.label}" is required.` });
          return;
        }
        continue;
      }
      fields.push({ label: f.label, value: text });
    }
    const line: PosServiceLine = {
      id: editingId ?? `svc-${Date.now()}`,
      serviceId: service.id,
      name: service.name,
      price,
      costPrice,
      chargeType: "paid",
      fields,
      service,
      values,
    };
    setServiceLines(prev => editingId ? prev.map(l => (l.id === editingId ? line : l)) : [...prev, line]);
    setServiceModal(null);
  };

  const removeServiceLine = (id: string) => setServiceLines(prev => prev.filter(l => l.id !== id));

  const openBatchPicker = async (product: Product) => {
    if (product.trackSerial) {
      openSerialPicker(product);
      return;
    }
    setLoadingBatches(true);
    const b = await getBatches(product.id, "showroom");
    setLoadingBatches(false);
    if (b.length === 0) {
      // Nothing to pick between — add straight to cart.
      addToCart(product);
      return;
    }
    setProductBatches(b);
    setBatchPickerProduct(product);
  };

  const openSerialPicker = async (product: Product) => {
    setLoadingUnits(true);
    const units = (await getAvailableUnits(product.id, "showroom")) as { id: string; serialNumber: string; batchId: string; costPrice: number; sellingPrice?: number | null }[];
    setLoadingUnits(false);
    // Units already picked into another cart line for this product aren't available to pick again.
    const takenUnitIds = new Set(cart.flatMap(i => i.units?.map(u => u.unitId) ?? []));
    setAvailableUnits(units.filter(u => !takenUnitIds.has(u.id)));
    setSelectedUnitIds([]);
    setSerialPickerProduct(product);
  };

  const toggleUnitSelected = (unitId: string) => {
    setSelectedUnitIds(ids => ids.includes(unitId) ? ids.filter(id => id !== unitId) : [...ids, unitId]);
  };

  // Each unit sells at its own batch's price (falling back to the product price),
  // so units picked at different prices are split into separate cart lines.
  const addSerializedToCart = (product: Product) => {
    const chosen = availableUnits.filter(u => selectedUnitIds.includes(u.id));
    if (chosen.length === 0) return;

    const groups = new Map<number, typeof chosen>();
    for (const u of chosen) {
      const price = u.sellingPrice ?? product.sellingPrice;
      groups.set(price, [...(groups.get(price) ?? []), u]);
    }

    let nextCart = cart;
    for (const [price, units] of Array.from(groups.entries())) {
      const newUnits = units.map(u => ({ unitId: u.id, serialNumber: u.serialNumber, batchId: u.batchId }));
      const existing = nextCart.find(i => i.productId === product.id && i.units && i.unitPrice === price);
      if (existing) {
        const allUnits = [...(existing.units || []), ...newUnits];
        nextCart = nextCart.map(i => i.tempId === existing.tempId
          ? { ...i, qty: allUnits.length, units: allUnits, lineTotal: allUnits.length * (price - i.discount) }
          : i);
      } else {
        nextCart = [...nextCart, {
          tempId: `${Date.now()}-${price}`,
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          batchId: null,
          qty: units.length,
          unitPrice: price,
          costPrice: units[0].costPrice,
          discount: 0,
          lineTotal: units.length * price,
          warrantyMonths: product.warrantyMonths || 0,
          units: newUnits,
        }];
      }
    }
    setCart(nextCart);
    setSerialPickerProduct(null);
  };

  const removeLastUnit = (item: CartItem) => {
    if (!item.units || item.units.length === 0) return;
    const units = item.units.slice(0, -1);
    if (units.length === 0) { removeItem(item.tempId); return; }
    setCart(cart.map(i => i.tempId === item.tempId
      ? { ...i, units, qty: units.length, lineTotal: units.length * (i.unitPrice - i.discount) }
      : i));
  };

  const addToCart = (product: Product, batch?: { id: string; costPrice: number; sellingPrice?: number | null } | null) => {
    const batchId = batch?.id || null;
    const unitPrice = batch?.sellingPrice ?? product.sellingPrice;
    const existing = cart.find(i => i.productId === product.id && (i.batchId || null) === batchId);
    if (existing) {
      if (existing.qty >= product.showroomStock) return;
      setCart(cart.map(i =>
        i.tempId === existing.tempId
          ? { ...i, qty: i.qty + 1, lineTotal: (i.qty + 1) * (i.unitPrice - i.discount) }
          : i
      ));
    } else {
      setCart([...cart, {
        tempId: Date.now().toString(),
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        batchId,
        qty: 1,
        unitPrice,
        costPrice: batch?.costPrice ?? 0,
        discount: 0,
        lineTotal: unitPrice,
        warrantyMonths: product.warrantyMonths || 0,
      }]);
    }
    setBatchPickerProduct(null);
  };

  const updateQty = (tempId: string, qty: number) => {
    if (qty <= 0) { removeItem(tempId); return; }
    setCart(cart.map(i => i.tempId === tempId ? { ...i, qty, lineTotal: qty * (i.unitPrice - i.discount) } : i));
  };

  const updateDiscount = (tempId: string, disc: number) => {
    setCart(cart.map(i => {
      if (i.tempId !== tempId) return i;
      // Clamp against the KokoPay-inflated price (what's actually charged),
      // not the base DB price, so the discount input's own max lines up.
      const effectivePrice = Math.round(i.unitPrice * chargeMultiplier);
      const clamped = Math.max(0, Math.min(disc, effectivePrice));
      return { ...i, discount: clamped, lineTotal: i.qty * (i.unitPrice - clamped) };
    }));
  };

  const removeItem = (tempId: string) => setCart(cart.filter(i => i.tempId !== tempId));

  const openWarrantyModal = (item: CartItem) => {
    if (!canEditLine) return;
    setWarrantyModal({
      tempId: item.tempId,
      months: String(item.warrantyMonths ?? 0),
      note: item.warrantyNote ?? "",
      price: String(item.unitPrice),
      error: "",
    });
  };

  // Only touches this cart line — the product's own price and warrantyMonths
  // defaults are left alone, so the next sale starts from the catalog again.
  const saveWarranty = () => {
    if (!warrantyModal || !canEditLine) return;
    const months = warrantyModal.months === "" ? 0 : Number(warrantyModal.months);
    if (canEditWarranty && (!Number.isInteger(months) || months < 0 || months > 120)) {
      setWarrantyModal({ ...warrantyModal, error: "Enter whole months between 0 and 120." });
      return;
    }
    const price = Math.round(Number(warrantyModal.price));
    if (canEditPrice && (warrantyModal.price === "" || !(price > 0))) {
      setWarrantyModal({ ...warrantyModal, error: "Enter a selling price above 0." });
      return;
    }
    const note = warrantyModal.note.trim();
    setCart(prev => prev.map(i => {
      if (i.tempId !== warrantyModal.tempId) return i;
      let next: CartItem = i;
      if (canEditPrice) next = withUnitPrice(next, price);
      if (canEditWarranty) {
        const { warrantyNote: _old, ...rest } = next;
        // Omit the key entirely when blank — Firestore rejects undefined values.
        next = note ? { ...rest, warrantyMonths: months, warrantyNote: note } : { ...rest, warrantyMonths: months };
      }
      return next;
    }));
    setWarrantyModal(null);
  };

  // KokoPay charges a per-item price increase — entered as a % at
  // payment-method selection, it raises each product/service's own price
  // rather than adding a separate "fee" line. chargeAmount is kept on the
  // sale purely as reporting metadata.
  //
  // Card works differently: item prices stay untouched and the card % is
  // added once to the whole bill as a separate "Bank charges" line
  // (bankChargeAmount), shown on screen, on the printed bill and in Bills.
  // (Older card sales stored cardChargePercent/Amount with the % baked into
  // item prices — those are still displayed that way.)
  //
  // KokoPay is always alone. Card can also sit inside a split (e.g. Cash +
  // Card): there the % is charged only on the card portion — staff type the
  // other legs, the card leg is the auto-filled remainder plus its fee.
  const isKokoPay = selectedMethods.length === 1 && selectedMethods[0] === "kokopay";
  const isCredit = selectedMethods.length === 1 && selectedMethods[0] === "credit";
  const isSplitMode = selectedMethods.length > 1;
  const chargeMethod: "card" | "kokopay" | null =
    isKokoPay ? "kokopay" : selectedMethods.includes("card") ? "card" : null;
  const chargeMethodLabel = chargeMethod ? SALE_PAYMENT_METHOD_LABEL[chargeMethod] : "";
  const isCardCharge = chargeMethod === "card" && chargePercent > 0;
  const isSplitCardCharge = isSplitMode && isCardCharge;
  const attachedJobServices = jobBillableServices(attachedJob);
  const baseJobServicesAmount = jobServicesTotal(attachedJobServices);
  const baseQuickServicesAmount = serviceLines.reduce((s, l) => s + l.price, 0);
  const baseCartSubtotal = cart.reduce((s, i) => s + i.lineTotal, 0);
  const baseSubtotal = baseCartSubtotal + baseJobServicesAmount + baseQuickServicesAmount;
  const otherLegsTotal = selectedMethods.filter(m => m !== "card").reduce((s, m) => s + (Number(splitAmounts[m]) || 0), 0);
  // Card portion before its fee = what's left of the (pre-surcharge) bill
  // after the cash/transfer legs.
  const splitCardBase = Math.max(0, baseSubtotal - discount - pointsToRedeem - otherLegsTotal);
  // Only KokoPay inflates item prices now; Card adds a bank-charge line instead.
  const chargeMultiplier = chargeMethod === "kokopay" && chargePercent > 0 ? 1 + chargePercent / 100 : 1;
  const jobServicesAmount = Math.round(baseJobServicesAmount * chargeMultiplier);
  const cartSubtotal = cart.reduce((s, i) => {
    const unitPrice = Math.round(i.unitPrice * chargeMultiplier);
    return s + i.qty * (unitPrice - i.discount);
  }, 0);
  const quickServicesAmount = serviceLines.reduce((s, l) => s + Math.round(l.price * chargeMultiplier), 0);
  const subtotal = cartSubtotal + jobServicesAmount + quickServicesAmount;
  const hasBillLines = cart.length > 0 || serviceLines.length > 0 || !!attachedJob;
  const billBeforeBankCharge = Math.max(0, subtotal - discount - pointsToRedeem);
  // Card % on the whole bill (after discount/points), or on the card leg only in a split.
  const bankChargeAmount = isCardCharge
    ? Math.round((isSplitCardCharge ? splitCardBase : billBeforeBankCharge) * chargePercent / 100)
    : 0;
  const totalAmount = billBeforeBankCharge + bankChargeAmount;
  const chargeAmount = chargeMultiplier > 1 ? Math.max(0, subtotal - baseSubtotal) : 0;
  const change = Number(amountTendered) - totalAmount;
  // With a split card charge the card leg isn't typed — it's whatever the
  // (surcharged) total still needs after the other legs, so it always balances.
  const splitCardLeg = Math.max(0, totalAmount - otherLegsTotal);
  const legAmount = (m: SalePaymentMethod) =>
    isSplitCardCharge && m === "card" ? splitCardLeg : Number(splitAmounts[m]) || 0;
  const splitAmountsTotal = selectedMethods.reduce((s, m) => s + legAmount(m), 0);
  const splitRemaining = totalAmount - splitAmountsTotal;
  const toggleMethod = (value: SalePaymentMethod) => {
    // The card % stays while Card stays selected (e.g. adding Cash to make a
    // split); removing Card or leaving KokoPay clears it.
    if (value === "card" || value === "credit" || selectedMethods.includes("kokopay")) setChargePercent(0);
    setSelectedMethods(prev => {
      // KokoPay and Credit are always alone — picking one, or leaving one, replaces the selection.
      if (value === "credit" || prev.includes("kokopay") || prev.includes("credit")) return [value];
      if (prev.includes(value)) return prev.length === 1 ? prev : prev.filter(m => m !== value);
      return [...prev, value];
    });
  };
  const openChargeModal = (method: "card" | "kokopay") => {
    setChargePercentInput(chargeMethod === method && chargePercent > 0 ? String(chargePercent) : "");
    setChargeModalMethod(method);
  };
  // KokoPay always goes through the % modal. Card does too when it would be
  // the only method; inside a split it just toggles like Cash/Transfer.
  const handleMethodClick = (value: SalePaymentMethod) => {
    if (value === "kokopay") openChargeModal("kokopay");
    else if (value === "card" && !isSplitMode && !isCredit) openChargeModal("card");
    else toggleMethod(value);
  };

  // Credit needs a known customer to chase the balance with.
  const creditCustomerName = selectedCustomer?.name || attachedJob?.customerName || "";
  const creditAdvanceAmount = Math.max(0, Number(creditAdvance) || 0);
  const creditBalanceDue = Math.max(0, totalAmount - creditAdvanceAmount);
  const isAdvance = isCredit && creditKind === "advance";
  const creditError = !isCredit
    ? ""
    : !creditCustomerName
      ? `Select a customer for ${isAdvance ? "an advance" : "a credit"} sale`
      : !creditDueDate
        ? isAdvance ? "Pick the balance payment date" : "Pick a due date"
        : creditDueDate < dateAfterDays(0)
          ? "Date can't be in the past"
          : isAdvance && !(creditAdvanceAmount > 0)
            ? "Enter the advance amount"
            : creditAdvanceAmount >= totalAmount && totalAmount > 0
              ? "Advance covers the full bill — use Cash/Card instead"
              : "";
  // Switch into credit/advance mode (or back to plain cash when tapping the active one).
  const pickBalanceMode = (kind: "credit" | "advance") => {
    if (isCredit && creditKind === kind) {
      toggleMethod("cash");
      return;
    }
    if (kind !== creditKind) setCreditDueDate(dateAfterDays(kind === "advance" ? 10 : 14));
    setCreditKind(kind);
    if (!isCredit) handleMethodClick("credit");
  };

  // Product minimum-price check. Compared on base prices (before any
  // Card/KokoPay surcharge): the line's unit price minus its per-unit
  // discount, minus that line's proportional share of the bill-level
  // discount — so moving the discount to the bill total can't sidestep it.
  // Products with no minSellingPrice set are skipped entirely.
  const billDiscountRatio = baseSubtotal > 0 ? Math.min(1, discount / baseSubtotal) : 0;
  const belowMinItems = cart.flatMap(i => {
    const min = products.find(p => p.id === i.productId)?.minSellingPrice;
    if (min == null || !(min > 0)) return [];
    const netUnit = Math.round((i.unitPrice - i.discount) * (1 - billDiscountRatio));
    return netUnit < min ? [{ tempId: i.tempId, name: i.productName, netUnit, min }] : [];
  });

  const handleCheckout = async () => {
    if (!hasBillLines) return;
    if (!currentShift) {
      alert("No open shift — open a shift before selling.");
      return;
    }
    if (belowMinItems.length > 0) {
      const lines = belowMinItems
        .map(b => `• ${b.name}: Rs. ${b.netUnit.toLocaleString()} (minimum Rs. ${b.min.toLocaleString()})`)
        .join("\n");
      if (!canSellBelowMin) {
        alert(`Can't complete this sale — these items are below their minimum selling price:\n\n${lines}\n\nReduce the discount or ask an Admin.`);
        return;
      }
      if (!confirm(`Warning: these items are below their minimum selling price:\n\n${lines}\n\nSell anyway?`)) return;
    }
    const zeroPriced = cart.filter(i => !(i.unitPrice > 0));
    if (zeroPriced.length > 0) {
      alert(`Enter a selling price for:\n\n${zeroPriced.map(i => `• ${i.productName}`).join("\n")}`);
      return;
    }
    setProcessing(true);
    try {
      // The stored sale carries KokoPay-inflated prices on each line. A card
      // charge leaves item prices alone and is stored as bankChargeAmount.
      const saleItems = cart.map(({ listPrice, ...i }) => {
        if (chargeMultiplier === 1) return i;
        const unitPrice = Math.round(i.unitPrice * chargeMultiplier);
        return { ...i, unitPrice, lineTotal: i.qty * (unitPrice - i.discount) };
      });
      const quickServices: JobServiceItem[] = serviceLines.map(({ values, service, ...l }) => ({
        ...l,
        price: Math.round(l.price * chargeMultiplier),
      }));
      const saleServices = [
        ...attachedJobServices.map((s) =>
          s.chargeType === "paid" && chargeMultiplier > 1 ? { ...s, price: Math.round(s.price * chargeMultiplier) } : s
        ),
        ...quickServices,
      ];
      const chargeFields = {
        kokoPayChargePercent: chargeMethod === "kokopay" ? chargePercent : undefined,
        kokoPayChargeAmount: chargeMethod === "kokopay" ? chargeAmount : undefined,
        bankChargePercent: isCardCharge ? chargePercent : undefined,
        bankChargeAmount: isCardCharge ? bankChargeAmount : undefined,
      };
      const payments: SalePaymentSplit[] | undefined = isSplitMode
        ? selectedMethods.map(m => ({ method: m, amount: legAmount(m) }))
        : undefined;
      // Legacy single-method fields (paymentMethod, amountTendered, changeAmount)
      // still need a value even on a split sale — paymentMethod falls back to
      // the largest leg so old reports/labels show something reasonable.
      const primaryMethod = payments ? payments.reduce((a, b) => (b.amount > a.amount ? b : a)).method : selectedMethods[0];
      if (isCredit && creditError) {
        alert(creditError);
        setProcessing(false);
        return;
      }
      const creditFields = isCredit
        ? {
            isCredit: true,
            creditKind,
            creditDueDate: new Date(`${creditDueDate}T23:59:59`),
            creditPayments: creditAdvanceAmount > 0
              ? [{
                  amount: creditAdvanceAmount,
                  method: creditAdvanceMethod,
                  paidAt: new Date(),
                  receivedById: user!.uid,
                  receivedByName: userDisplayName || "Cashier",
                  shiftId: currentShift.id,
                  shiftNo: currentShift.shiftNo,
                  note: isAdvance ? "Advance payment" : "Advance at checkout",
                }]
              : [],
          }
        : {};
      const result = await createSale({
        customerId: selectedCustomer?.id || null,
        customerName: selectedCustomer?.name || attachedJob?.customerName || "Walk-in Customer",
        customerPhone: selectedCustomer?.phone || attachedJob?.customerPhone || undefined,
        customerEmail: selectedCustomer?.email || attachedJob?.customerEmail || undefined,
        cashierId: user!.uid,
        cashierName: userDisplayName || "Cashier",
        items: saleItems,
        ...(attachedJob ? { jobId: attachedJob.id, jobNo: attachedJob.jobNo } : {}),
        ...(saleServices.length > 0 ? { services: saleServices } : {}),
        subtotal,
        discountAmount: discount,
        taxAmount: 0,
        totalAmount,
        pointsRedeemed: pointsToRedeem || 0,
        paymentMethod: primaryMethod,
        ...(payments ? { payments } : {}),
        ...chargeFields,
        paymentStatus: "paid",
        ...creditFields,
        amountTendered: isCredit ? creditAdvanceAmount : isSplitMode ? totalAmount : (Number(amountTendered) || totalAmount),
        changeAmount: isCredit || isSplitMode ? 0 : Math.max(0, change),
        note,
        shiftId: currentShift.id,
        shiftNo: currentShift.shiftNo,
      });

      // Paying the bill is what actually hands the device back — flip the
      // job to Delivered so it drops out of the billable-jobs list and can't
      // be billed twice. Kept best-effort: the sale itself already
      // succeeded, so a hiccup here shouldn't look like a failed checkout.
      if (attachedJob) {
        try {
          await updateJobStatus(
            attachedJob.id,
            {
              status: "delivered",
              note: `Delivered & billed via POS — Invoice ${result.invoiceNo}`,
              // Save the final cost confirmed at the POS on the job itself.
              ...(attachedJob.repairCost !== attachedJob.posOriginalRepairCost ? { repairCost: attachedJob.repairCost } : {}),
            },
            { uid: user!.uid, name: userDisplayName || user?.email || "Cashier" }
          );
          setBillableJobs(prev => prev.filter(j => j.id !== attachedJob.id));
        } catch (err) {
          console.error("Failed to mark job as delivered:", err);
        }
      }
      const splits = isCredit
        ? (creditAdvanceAmount > 0 ? [{ method: creditAdvanceMethod, amount: creditAdvanceAmount }] : [])
        : payments ?? [{ method: primaryMethod, amount: totalAmount }];
      setCurrentShift(prev => {
        if (!prev) return prev;
        const next = { ...prev, salesCount: prev.salesCount + 1 };
        for (const s of splits) {
          if (s.method === "cash") next.cashSalesTotal += s.amount;
          else if (s.method === "card") next.cardSalesTotal += s.amount;
          else if (s.method === "transfer") next.transferSalesTotal += s.amount;
          else if (s.method === "kokopay") next.kokoPaySalesTotal += s.amount;
        }
        return next;
      });
      // Warranties and loyalty-point adjustments are written server-side inside
      // createSale's own transaction, so they can't drift from the sale itself.
      setCompletedSale({ ...result, items: saleItems, jobNo: attachedJob?.jobNo, services: saleServices, subtotal, discountAmount: discount, pointsRedeemed: pointsToRedeem, totalAmount, customerName: selectedCustomer?.name || attachedJob?.customerName || "Walk-in Customer", customerPhone: selectedCustomer?.phone || attachedJob?.customerPhone, customerEmail: selectedCustomer?.email || attachedJob?.customerEmail, cashierName: userDisplayName || "Cashier", paymentMethod: primaryMethod, payments, ...chargeFields, ...(isCredit ? { isCredit: true, creditKind, creditDueDate: new Date(`${creditDueDate}T23:59:59`), amountPaid: creditAdvanceAmount, balanceDue: creditBalanceDue, paymentStatus: creditAdvanceAmount > 0 ? "partial" : "pending", creditPayments: creditFields.creditPayments } : {}), amountTendered: isCredit ? creditAdvanceAmount : isSplitMode ? totalAmount : Number(amountTendered), changeAmount: isCredit || isSplitMode ? 0 : Math.max(0, change) });
      setBillEmailNotice("");

      // Fire-and-forget: don't hold up the checkout flow on the alert email.
      if (result.lowStockItems && result.lowStockItems.length > 0) {
        user!.getIdToken()
          .then((idToken) => fetch("/api/products/low-stock-alert", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idToken, items: result.lowStockItems }),
          }))
          .catch((err) => console.error("Low stock alert failed:", err));
      }
      const soldQtyByProduct = new Map<string, number>();
      for (const item of cart) {
        soldQtyByProduct.set(item.productId, (soldQtyByProduct.get(item.productId) || 0) + item.qty);
      }
      setProducts(prev => prev
        .map(p => soldQtyByProduct.has(p.id)
          ? { ...p, totalStock: p.totalStock - soldQtyByProduct.get(p.id)!, showroomStock: p.showroomStock - soldQtyByProduct.get(p.id)! }
          : p)
        .filter(p => p.showroomStock > 0));
      setCart([]);
      setServiceLines([]);
      setDiscount(0);
      setPointsToRedeem(0);
      setSelectedCustomer(null);
      setAttachedJob(null);
      setAmountTendered("");
      setSplitAmounts({});
      setNote("");
      if (isCredit) {
        setSelectedMethods(["cash"]);
        setCreditAdvance("");
        setCreditKind("credit");
        setCreditDueDate(dateAfterDays(14));
      }
    } catch (err: any) {
      console.error("Checkout failed:", err);
      alert(err?.message || "Error processing sale. Please try again.");
    }
    setProcessing(false);
  };

  const handleAddCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingCustomer) return;
    setSavingCustomer(true);
    setAddCustomerError("");
    try {
      const ref = await addCustomer(newCustomerForm);
      const newCust = { id: ref.id, ...newCustomerForm, loyaltyPoints: 0 } as Customer;
      setSelectedCustomer(newCust);
      setShowAddCustomer(false);
      setShowCustomerPicker(false);
      setNewCustomerForm({ name: "", phone: "", email: "" });
    } catch (err: any) {
      setAddCustomerError(err?.message || "Failed to add customer. Please try again.");
    } finally {
      setSavingCustomer(false);
    }
  };

  if (!canView) return <AccessRestricted message="You don't have permission to view the POS / New Sale page." />;

  return (
    <div className="flex flex-col lg:flex-row lg:h-full lg:overflow-hidden">
      {/* Left: Product search */}
      <div className="flex flex-col border-b lg:border-b-0 lg:border-r border-zinc-200 lg:flex-1 lg:min-h-0 lg:overflow-hidden">
        <div className="px-4 sm:px-6 py-4 border-b border-zinc-100">
          <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
            <h1 className="font-prata text-xl text-ink">New Sale</h1>
            <div className="flex items-center gap-2 flex-wrap">
              <RefreshButton onRefresh={() => loadPosData(true)} className="py-1.5" />
              <button
                onClick={() => setShowJobPicker(true)}
                className="nexora-btn nexora-btn-outline text-xs py-1.5"
              >
                <Wrench size={13} /> Find Job to Bill
              </button>
              {!shiftLoading && (
              currentShift ? (
                <button
                  onClick={() => setShowCloseShift(true)}
                  className="flex items-center gap-2 text-xs bg-zinc-50 border border-zinc-200 rounded px-3 py-1.5 hover:border-black transition-colors"
                >
                  <Wallet size={13} />
                  <span className="font-medium">{currentShift.shiftNo}</span>
                  <span className="text-zinc-400">
                    Cash Rs. {currentShift.cashSalesTotal.toLocaleString()} · Card Rs. {currentShift.cardSalesTotal.toLocaleString()}
                  </span>
                  <span className="underline">Close Shift</span>
                </button>
              ) : (
                <button
                  onClick={() => setShowOpenShift(true)}
                  className="flex items-center gap-2 text-xs bg-amber-50 text-amber-700 border border-amber-200 rounded px-3 py-1.5 hover:border-amber-400 transition-colors"
                >
                  <Lock size={13} />
                  No open shift — tap to open
                </button>
              )
              )}
            </div>
          </div>
          {/* Products / Services tabs */}
          <div className="flex gap-1 mb-3 border-b border-zinc-100 -mx-4 sm:-mx-6 px-4 sm:px-6">
            {([
              { key: "products", label: "Products", icon: Package, count: products.length },
              { key: "services", label: "Services", icon: Hammer, count: services.length },
            ] as const).map(t => (
              <button
                key={t.key}
                type="button"
                onClick={() => setCatalogTab(t.key)}
                className={`flex items-center gap-1.5 px-3 py-2 -mb-px text-sm border-b-2 transition-colors ${
                  catalogTab === t.key ? "border-brand text-brand font-medium" : "border-transparent text-zinc-500 hover:text-ink"
                }`}
              >
                <t.icon size={14} /> {t.label}
                <span className={`text-[10px] rounded-full px-1.5 py-0.5 ${catalogTab === t.key ? "bg-brand-light text-brand" : "bg-zinc-100 text-zinc-500"}`}>{t.count}</span>
              </button>
            ))}
          </div>
          {catalogTab === "services" ? (
            <div className="relative">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
              <input
                className="nexora-input pl-9"
                placeholder="Search service by name…"
                value={serviceSearch}
                onChange={e => setServiceSearch(e.target.value)}
                onKeyDown={e => {
                  // A barcode scanned while on this tab is still a product.
                  if (e.key !== "Enter") return;
                  const code = serviceSearch.trim();
                  const match = code ? products.find(p => p.barcode === code || p.sku === code) : null;
                  if (match) {
                    e.preventDefault();
                    setServiceSearch("");
                    openBatchPicker(match);
                  }
                }}
              />
            </div>
          ) : (
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
              <input
                className="nexora-input pl-9"
                placeholder="Search product by name, SKU or barcode…"
                value={productSearch}
                onChange={e => setProductSearch(e.target.value)}
                onKeyDown={e => {
                  // Barcode scanners type the code then press Enter — jump
                  // straight to the exact match instead of making them tap it.
                  if (e.key !== "Enter") return;
                  const code = productSearch.trim();
                  if (!code) return;
                  const match = products.find(p => p.barcode === code || p.sku === code);
                  if (match) {
                    e.preventDefault();
                    setProductSearch("");
                    openBatchPicker(match);
                  }
                }}
              />
            </div>
            <select
              className="nexora-input w-auto"
              value={filterMainCat}
              onChange={e => { setFilterMainCat(e.target.value); setFilterSubCat(""); }}
            >
              <option value="">All categories</option>
              {mainCats.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <select
              className="nexora-input w-auto"
              value={filterSubCat}
              onChange={e => setFilterSubCat(e.target.value)}
              disabled={!filterMainCat}
            >
              <option value="">All subcategories</option>
              {filterSubCatOptions.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {(filterMainCat || filterSubCat) && (
              <button
                onClick={() => { setFilterMainCat(""); setFilterSubCat(""); }}
                className="nexora-btn nexora-btn-ghost text-xs py-2"
              >
                Clear
              </button>
            )}
          </div>
          )}
        </div>
        {catalogTab === "services" ? (
        <div className="lg:flex-1 lg:overflow-y-auto p-4 grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 content-start">
          {filteredServices.map(s => {
            const inBill = serviceLines.filter(l => l.serviceId === s.id).length;
            return (
              <button
                key={s.id}
                onClick={() => openServiceModal(s)}
                className="nexora-card p-3 text-left hover:border-black transition-colors group"
              >
                <p className="text-sm font-medium text-ink group-hover:underline">{s.name}</p>
                <p className="text-xs text-zinc-400 mt-0.5 truncate">
                  {s.description || ((s.customFields || []).length > 0 ? (s.customFields || []).map(f => f.label).join(" · ") : "Service")}
                </p>
                <div className="flex items-center justify-between mt-2">
                  <span className="text-sm font-medium">Rs. {Number(s.defaultPrice || 0).toLocaleString()}</span>
                  {inBill > 0 && <span className="badge badge-success">{inBill} in bill</span>}
                </div>
              </button>
            );
          })}
          {filteredServices.length === 0 && (
            <p className="col-span-2 sm:col-span-3 xl:col-span-4 text-center py-12 text-sm text-zinc-400">
              {services.length === 0 ? "No active services — add them from the Services page." : "No services found"}
            </p>
          )}
        </div>
        ) : (
        <div className="lg:flex-1 lg:overflow-y-auto p-4 grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 content-start">
          {filteredProducts.map(p => (
            <button
              key={p.id}
              onClick={() => openBatchPicker(p)}
              className="nexora-card p-3 text-left hover:border-black transition-colors group"
            >
              <p className="text-sm font-medium text-ink group-hover:underline">{p.name}</p>
              <p className="text-xs text-zinc-400 mt-0.5">{p.sku}</p>
              <div className="flex items-center justify-between mt-2">
                <span className="text-sm font-medium">Rs. {p.sellingPrice?.toLocaleString()}</span>
                <span className={`badge ${p.showroomStock <= 5 ? "badge-warning" : "badge-default"}`}>{p.showroomStock}</span>
              </div>
            </button>
          ))}
          {filteredProducts.length === 0 && (
            <p className="col-span-2 sm:col-span-3 xl:col-span-4 text-center py-12 text-sm text-zinc-400">No products found</p>
          )}
        </div>
        )}
      </div>

      {/* Right: Cart */}
      <div className="lg:flex-none lg:w-96 lg:min-h-0 flex flex-col bg-white lg:overflow-hidden lg:border-l lg:border-zinc-100">
        {/* Scrollable body: customer, attached job and cart lines scroll
            together so the item list is never squeezed by the footer */}
        <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
        {/* Customer */}
        <div className="px-3 py-2 sm:px-4 sm:py-2.5 border-b border-zinc-100">
          <div
            role="button"
            tabIndex={0}
            onClick={() => setShowCustomerPicker(true)}
            onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setShowCustomerPicker(true); } }}
            title={selectedCustomer ? "Change customer" : "Select customer"}
            className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg border border-zinc-200 hover:border-black focus:outline-none focus:border-black transition-colors cursor-pointer"
          >
            <span className={`shrink-0 h-8 w-8 rounded-full flex items-center justify-center text-xs font-semibold ${selectedCustomer ? "bg-black text-white" : "bg-zinc-100 text-zinc-400"}`}>
              {selectedCustomer ? (selectedCustomer.name?.trim()?.[0] || "?").toUpperCase() : <User size={14} />}
            </span>
            <span className="flex-1 min-w-0 leading-tight">
              <span className={`block text-sm truncate ${selectedCustomer ? "text-ink font-medium" : "text-zinc-500"}`}>
                {selectedCustomer ? selectedCustomer.name : "Walk-in customer"}
              </span>
              <span className="block text-[11px] text-zinc-400 truncate mt-0.5">
                {selectedCustomer
                  ? <>{selectedCustomer.phone || "No phone"}<span className="hidden sm:inline"> · 1 pt / Rs. 100</span></>
                  : "Tap to select · earn 1% rewards"}
              </span>
            </span>
            {selectedCustomer && (
              <>
                <span className="shrink-0 rounded-full bg-amber-50 border border-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-600 whitespace-nowrap">
                  {selectedCustomer.loyaltyPoints || 0} pts
                </span>
                <button
                  type="button"
                  aria-label="Remove customer"
                  onClick={e => { e.stopPropagation(); setSelectedCustomer(null); setPointsToRedeem(0); }}
                  className="shrink-0 p-1 -mr-1 rounded hover:bg-zinc-100"
                >
                  <X size={13} className="text-zinc-400" />
                </button>
              </>
            )}
          </div>
        </div>

        {/* Attached job (services being billed alongside any products below) */}
        {attachedJob && (
          <div className="px-4 py-3 border-b border-zinc-100 bg-zinc-50">
            <div className="flex items-center justify-between mb-1.5">
              <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
                <Wrench size={13} className="text-zinc-400" /> {attachedJob.jobNo}
              </span>
              <button onClick={detachJob}><X size={13} className="text-zinc-400" /></button>
            </div>
            <p className="text-xs text-zinc-500 mb-1">{attachedJob.customerName} · {attachedJob.deviceType === "Other" ? attachedJob.deviceTypeOther : attachedJob.deviceType}</p>
            <div className="flex items-center justify-between text-xs text-zinc-500 mb-2">
              <span>Estimate {formatJobEstimate(attachedJob)} · Advance Rs. {(Number(attachedJob.advancePaid) || 0).toLocaleString()}</span>
              <button onClick={() => openJobCostPrompt(attachedJob)} className="flex items-center gap-1 text-zinc-500 hover:text-ink shrink-0" title="Change final cost">
                <Edit2 size={11} /> Final cost
              </button>
            </div>
            {attachedJobServices.length === 0 ? (
              <p className="text-xs text-zinc-400">No services or repair cost recorded on this job.</p>
            ) : (
              <div className="space-y-1">
                {attachedJobServices.map((s) => (
                  <div key={s.id} className="flex items-center justify-between text-xs">
                    <span className="text-zinc-600">{s.name}{s.chargeType === "free" && s.freeReason ? ` — ${s.freeReason}` : ""}</span>
                    <span className={`font-medium ${s.chargeType === "free" ? "text-green-600" : "text-ink"}`}>
                      {s.chargeType === "free" ? "Free" : `Rs. ${Math.round(Number(s.price) * chargeMultiplier).toLocaleString()}`}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Cart items */}
        <div>
          {(cart.length > 0 || serviceLines.length > 0) && (
            <div className="px-4 pt-3 pb-1 flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                Bill items
              </span>
              <span className="text-[11px] font-medium text-zinc-500 bg-zinc-100 rounded-full px-2 py-0.5">
                {cart.reduce((s, i) => s + i.qty, 0) + serviceLines.length}
              </span>
            </div>
          )}
          {serviceLines.length > 0 && (
            <div className="divide-y divide-zinc-50 border-b border-zinc-100">
              {serviceLines.map(line => (
                <div key={line.id} className="px-4 py-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-ink flex items-center gap-1.5">
                        <Hammer size={12} className="text-zinc-400 shrink-0" /> {line.name}
                      </p>
                      {(line.fields || []).length > 0 && (
                        <p className="text-xs text-zinc-400 mt-0.5">
                          {(line.fields || []).map(f => `${f.label}: ${f.value}`).join(" · ")}
                        </p>
                      )}
                    </div>
                    <span className="text-sm font-medium text-ink whitespace-nowrap">
                      Rs. {Math.round(line.price * chargeMultiplier).toLocaleString()}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => editServiceLine(line)} className="text-red-500 hover:text-red-700 transition-colors" title="Edit price / details">
                        <Edit2 size={14} />
                      </button>
                      <button onClick={() => removeServiceLine(line.id)} className="text-red-500 hover:text-red-700 transition-colors" title="Remove">
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                  {chargeMultiplier > 1 && (
                    <p className="text-[11px] text-zinc-400 mt-1 text-right">Rs. {line.price.toLocaleString()} + {chargePercent}% {chargeMethodLabel}</p>
                  )}
                </div>
              ))}
            </div>
          )}
          {cart.length === 0 ? (
            serviceLines.length === 0 && (
            <div className="flex flex-col items-center justify-center text-zinc-300 py-12">
              <p className="text-sm">{attachedJob ? "No products added" : "Cart is empty"}</p>
              <p className="text-xs mt-1">Tap a product or service to add</p>
            </div>
            )
          ) : (
            <div className="divide-y divide-zinc-50">
              {cart.map(item => {
                const displayUnitPrice = Math.round(item.unitPrice * chargeMultiplier);
                const displayLineTotal = item.qty * (displayUnitPrice - item.discount);
                return (
                <div key={item.tempId} className="px-4 py-3">
                  <div className="flex items-start justify-between mb-1.5">
                    <div className="flex-1 pr-2">
                      <p className="text-sm font-medium text-ink">{item.productName}</p>
                      <p className="text-xs text-zinc-400">
                        {item.units
                          ? `Serial: ${item.units.map(u => u.serialNumber).join(", ")}`
                          : item.batchId
                            ? (canViewProductCost ? `Batch · Rs. ${item.costPrice?.toLocaleString()}/unit cost` : "Batch")
                            : "Auto (FIFO)"}
                        {(() => {
                          const min = products.find(p => p.id === item.productId)?.minSellingPrice;
                          if (min == null || !(min > 0)) return null;
                          const below = belowMinItems.some(b => b.tempId === item.tempId);
                          return (
                            <span className={below ? "text-red-500 font-medium" : "text-zinc-400"}>
                              {" · "}Min: Rs. {min.toLocaleString()}
                            </span>
                          );
                        })()}
                      </p>
                      {((item.warrantyMonths ?? 0) > 0 || item.warrantyNote) && (
                        <p className="text-xs text-zinc-500 mt-0.5">
                          Warranty: {(item.warrantyMonths ?? 0) > 0 ? `${item.warrantyMonths} month${item.warrantyMonths === 1 ? "" : "s"}` : "None"}
                          {item.warrantyNote && <span className="text-zinc-400"> · {item.warrantyNote}</span>}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {canEditLine && (
                        <button onClick={() => openWarrantyModal(item)} className="text-red-500 hover:text-red-700 transition-colors" title="Edit this line for this sale">
                          <Edit2 size={14} />
                        </button>
                      )}
                      <button onClick={() => removeItem(item.tempId)} className="text-red-500 hover:text-red-700 transition-colors" title="Remove">
                        <X size={15} />
                      </button>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="flex items-center border border-zinc-200 rounded shrink-0">
                      <button
                        onClick={() => item.units ? removeLastUnit(item) : updateQty(item.tempId, item.qty - 1)}
                        className="w-7 h-7 flex items-center justify-center hover:bg-zinc-50 transition-colors"
                      >
                        <Minus size={11} />
                      </button>
                      <span className="w-8 text-center text-sm font-medium">{item.qty}</span>
                      <button
                        onClick={() => {
                          if (item.units) { openSerialPicker(products.find(p => p.id === item.productId)!); return; }
                          const product = products.find(p => p.id === item.productId);
                          if (product && item.qty >= product.showroomStock) return;
                          updateQty(item.tempId, item.qty + 1);
                        }}
                        disabled={!item.units && (products.find(p => p.id === item.productId)?.showroomStock ?? Infinity) <= item.qty}
                        className="w-7 h-7 flex items-center justify-center hover:bg-zinc-50 transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                      >
                        <Plus size={11} />
                      </button>
                    </div>
                    <input
                      type="number"
                      min={0}
                      max={displayUnitPrice}
                      value={item.discount || ""}
                      onChange={e => updateDiscount(item.tempId, Number(e.target.value))}
                      className="nexora-input flex-1 min-w-0 py-1.5 text-xs"
                      placeholder="Disc. / unit"
                    />
                    <span className="text-sm font-semibold text-ink min-w-[5.5rem] text-right whitespace-nowrap">Rs. {displayLineTotal.toLocaleString()}</span>
                  </div>
                  {item.listPrice != null && (
                    <p className="text-[11px] text-blue-600 mt-1">
                      Price changed for this bill: Rs. {item.unitPrice.toLocaleString()}/unit
                      <span className="text-zinc-400"> (normal Rs. {item.listPrice.toLocaleString()})</span>
                    </p>
                  )}
                  {(() => {
                    const below = belowMinItems.find(b => b.tempId === item.tempId);
                    if (!below) return null;
                    return (
                      <p className={`text-[11px] mt-1 ${canSellBelowMin ? "text-amber-600" : "text-red-600"}`}>
                        Below minimum price (Rs. {below.min.toLocaleString()}/unit) — net Rs. {below.netUnit.toLocaleString()}/unit
                        {canSellBelowMin ? ". You can still sell after confirming." : ". Not allowed — reduce the discount."}
                      </p>
                    );
                  })()}
                  {chargeMultiplier > 1 && (
                    <p className="text-[11px] text-zinc-400 mt-1 text-right">Rs. {item.unitPrice.toLocaleString()}/unit + {chargePercent}% {chargeMethodLabel} = Rs. {displayUnitPrice.toLocaleString()}</p>
                  )}
                </div>
                );
              })}
            </div>
          )}
        </div>
        </div>

        {/* Totals & Checkout — pinned footer; scrolls internally if a split
            payment makes it tall so it never crowds out the cart */}
        <div className="shrink-0 border-t border-zinc-200 bg-white px-4 py-3 space-y-2.5 lg:max-h-[60%] lg:overflow-y-auto shadow-[0_-6px_16px_-8px_rgba(0,0,0,0.08)]">
          <div className="flex justify-between text-sm">
            <span className="text-zinc-500">Subtotal</span>
            <span>Rs. {subtotal.toLocaleString()}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm text-zinc-500">Bill Discount</span>
            <input
              type="number"
              value={discount || ""}
              onChange={e => setDiscount(Math.max(0, Math.min(Number(e.target.value) || 0, subtotal)))}
              className="nexora-input w-28 py-1.5 text-sm text-right"
              placeholder="0"
            />
          </div>
          {selectedCustomer && (selectedCustomer.loyaltyPoints || 0) > 0 && (
            <div className="flex items-center justify-between">
              <div>
                <span className="text-sm text-zinc-500">Redeem Points</span>
                <p className="text-xs text-zinc-400">{(selectedCustomer.loyaltyPoints || 0)} pts available</p>
              </div>
              <input
                type="number"
                value={pointsToRedeem || ""}
                onChange={e => {
                  const val = Number(e.target.value);
                  const max = Math.min(selectedCustomer.loyaltyPoints || 0, Math.floor(subtotal - discount));
                  setPointsToRedeem(Math.max(0, Math.min(val, max)));
                }}
                className="nexora-input w-28 py-1.5 text-sm text-right"
                placeholder="0"
                max={Math.min(selectedCustomer.loyaltyPoints || 0, Math.floor(subtotal - discount))}
                min={0}
              />
            </div>
          )}
          {isCardCharge && (
            <div className="flex items-center justify-between text-sm">
              <span className="text-zinc-500">
                Bank charges
                <span className="text-xs text-zinc-400"> ({chargePercent}%{isSplitCardCharge ? " on card portion" : ""})</span>
                <button
                  type="button"
                  onClick={() => openChargeModal("card")}
                  className="ml-2 text-xs underline text-zinc-500 hover:text-black"
                >
                  Edit %
                </button>
              </span>
              <span>+ Rs. {bankChargeAmount.toLocaleString()}</span>
            </div>
          )}
          <div className="flex items-baseline justify-between font-prata border-t border-dashed border-zinc-200 pt-2.5">
            <span className="text-base">Total</span>
            <span className="text-xl">Rs. {totalAmount.toLocaleString()}</span>
          </div>

          {/* Payment method — tap more than one (except KokoPay, which is
              always alone) to split the total across methods */}
          <div className={`grid gap-2 ${isSplitMode ? "grid-cols-3" : "grid-cols-4"}`}>
            {SALE_PAYMENT_METHODS.filter(({ value }) => value !== "kokopay" || !isSplitMode).map(({ value, label }) => (
              <button
                key={value}
                onClick={() => handleMethodClick(value)}
                className={`py-2 text-xs font-medium rounded border transition-colors ${
                  selectedMethods.includes(value) ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-500 hover:border-black"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Advance payment (deposit now, balance later) / Credit sale (goods now, pay later) */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => pickBalanceMode("advance")}
              title={isAdvance ? "Tap again to cancel advance" : "Customer pays a deposit now, balance later"}
              className={`flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium rounded border whitespace-nowrap transition-colors ${
                isAdvance ? "bg-violet-600 text-white border-violet-600" : "border-violet-300 text-violet-700 bg-violet-50 hover:border-violet-500"
              }`}
            >
              <Wallet size={13} className="shrink-0" /> Advance payment {isAdvance && <X size={12} className="shrink-0 opacity-80" />}
            </button>
            <button
              type="button"
              onClick={() => pickBalanceMode("credit")}
              title={isCredit && !isAdvance ? "Tap again to cancel credit" : "Customer takes the goods now, pays later"}
              className={`flex items-center justify-center gap-1.5 py-2 px-2 text-xs font-medium rounded border whitespace-nowrap transition-colors ${
                isCredit && !isAdvance ? "bg-amber-500 text-white border-amber-500" : "border-amber-300 text-amber-700 bg-amber-50 hover:border-amber-500"
              }`}
            >
              <Clock size={13} className="shrink-0" /> Credit (pay later) {isCredit && !isAdvance && <X size={12} className="shrink-0 opacity-80" />}
            </button>
          </div>

          {isCredit && (() => {
            // One colour theme per mode so the panel never mixes violet and amber.
            const t = isAdvance
              ? { panel: "border-violet-200 bg-violet-50", label: "text-violet-900", accent: "text-violet-700", chipOn: "bg-violet-600 text-white border-violet-600", chipOff: "border-violet-200 text-violet-700 bg-white hover:border-violet-400", divider: "border-violet-200" }
              : { panel: "border-amber-200 bg-amber-50", label: "text-amber-800", accent: "text-amber-700", chipOn: "bg-amber-500 text-white border-amber-500", chipOff: "border-amber-200 text-amber-700 bg-white hover:border-amber-400", divider: "border-amber-200" };
            return (
            <div className={`space-y-2.5 rounded-lg border px-3 py-3 ${t.panel}`}>
              {isAdvance && (
                <p className={`text-[11px] leading-snug ${t.accent}`}>
                  Take an advance now — collect the balance later from Bills → Record payment.
                </p>
              )}
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className={`${t.label} font-medium`}>Customer</span>
                <span className={`truncate ${creditCustomerName ? "text-ink font-medium" : "text-red-600"}`}>
                  {creditCustomerName || "Select a customer above"}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <label className={`text-xs ${t.label} font-medium w-24 shrink-0`}>{isAdvance ? "Balance by" : "Due date"}</label>
                <input
                  type="date"
                  value={creditDueDate}
                  min={dateAfterDays(0)}
                  onChange={e => setCreditDueDate(e.target.value)}
                  className="nexora-input flex-1 min-w-0 py-1.5 text-sm bg-white"
                />
              </div>
              <div className="flex gap-1">
                {(isAdvance ? [7, 10, 14, 30] : [7, 14, 30]).map(n => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setCreditDueDate(dateAfterDays(n))}
                    className={`flex-1 py-1 text-[11px] font-medium rounded border transition-colors ${creditDueDate === dateAfterDays(n) ? t.chipOn : t.chipOff}`}
                  >
                    {n} days
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <label className={`text-xs ${t.label} font-medium w-24 shrink-0`}>Advance paid{isAdvance && <span className="text-red-600"> *</span>}</label>
                <input
                  type="number"
                  min={0}
                  value={creditAdvance}
                  onChange={e => setCreditAdvance(e.target.value)}
                  className="nexora-input flex-1 min-w-0 py-1.5 text-sm bg-white"
                  placeholder={isAdvance ? "e.g. 500" : "0"}
                  title={isAdvance ? "Amount the customer pays now" : "Optional — amount the customer pays now"}
                />
                <select
                  value={creditAdvanceMethod}
                  onChange={e => setCreditAdvanceMethod(e.target.value as SalePaymentMethod)}
                  className="nexora-input w-24 shrink-0 py-1.5 text-sm bg-white"
                >
                  {CREDIT_SETTLE_METHODS.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </div>
              <div className={`space-y-1 border-t border-dashed ${t.divider} pt-2`}>
                {isAdvance && (
                  <div className="flex items-baseline justify-between text-xs text-zinc-500">
                    <span>Bill total</span>
                    <span>Rs. {totalAmount.toLocaleString()}</span>
                  </div>
                )}
                <div className="flex items-baseline justify-between">
                  <span className={`text-xs font-medium ${t.label}`}>{isAdvance ? "Balance to pay" : "Balance due"}</span>
                  <span className={`text-base font-semibold ${t.accent}`}>Rs. {creditBalanceDue.toLocaleString()}</span>
                </div>
              </div>
              {creditError && hasBillLines && <p className="text-xs text-red-600">{creditError}</p>}
            </div>
            );
          })()}

          {isKokoPay && (
            <div className="flex items-center justify-between text-xs bg-zinc-50 rounded px-3 py-2">
              <span className="text-zinc-500">
                Item prices above include a {chargePercent}% {chargeMethodLabel} surcharge (Rs. {chargeAmount.toLocaleString()}) — staff view only, not shown on the customer's bill
              </span>
              <button
                type="button"
                onClick={() => openChargeModal("kokopay")}
                className="underline text-zinc-500 hover:text-black shrink-0 ml-2"
              >
                Edit %
              </button>
            </div>
          )}
          {isSplitMode && chargeMethod === "card" && chargePercent <= 0 && (
            <button
              type="button"
              onClick={() => openChargeModal("card")}
              className="text-xs underline text-zinc-500 hover:text-black"
            >
              + Add bank charge %
            </button>
          )}

          {isSplitMode ? (
            <div className="space-y-2">
              {selectedMethods.map(m => (
                <div key={m} className="flex items-center gap-2">
                  <span className="text-xs font-medium text-zinc-500 w-16 shrink-0">{SALE_PAYMENT_METHOD_LABEL[m]}</span>
                  {isSplitCardCharge && m === "card" ? (
                    <div className="flex-1 py-1.5 px-3 text-sm bg-zinc-50 border border-zinc-200 rounded">
                      Rs. {splitCardLeg.toLocaleString()}
                      <span className="text-xs text-zinc-400 ml-1">(Rs. {splitCardBase.toLocaleString()} + bank charge Rs. {bankChargeAmount.toLocaleString()} — swipe this)</span>
                    </div>
                  ) : (
                    <input
                      type="number"
                      value={splitAmounts[m] ?? ""}
                      onChange={e => setSplitAmounts(prev => ({ ...prev, [m]: e.target.value }))}
                      className="nexora-input flex-1 py-1.5 text-sm"
                      placeholder="0"
                    />
                  )}
                </div>
              ))}
              <p className={`text-xs font-medium text-right ${splitRemaining === 0 ? "text-green-600" : "text-red-600"}`}>
                {splitRemaining === 0 ? "Balanced" : splitRemaining > 0 ? `Remaining: Rs. ${splitRemaining.toLocaleString()}` : `Over by Rs. ${Math.abs(splitRemaining).toLocaleString()}`}
              </p>
            </div>
          ) : selectedMethods[0] === "cash" && (
            <div>
              <input
                type="number"
                value={amountTendered}
                onChange={e => setAmountTendered(e.target.value)}
                className="nexora-input"
                placeholder="Amount tendered"
              />
              {Number(amountTendered) > 0 && totalAmount > 0 && Number(amountTendered) >= totalAmount && (
                <p className="text-xs text-green-600 mt-1 font-medium">Change: Rs. {change.toLocaleString()}</p>
              )}
            </div>
          )}

          {selectedCustomer && hasBillLines && (
            <div className="flex items-center justify-between text-xs text-zinc-400 bg-zinc-50 rounded px-3 py-2">
              <span>Points after this sale</span>
              <span className="font-medium text-zinc-600">
                {(selectedCustomer.loyaltyPoints || 0) - pointsToRedeem + Math.floor((subtotal - discount) / 100)} pts
                <span className="text-green-600 ml-1">(+{Math.floor((subtotal - discount) / 100)})</span>
              </span>
            </div>
          )}

          <button
            onClick={handleCheckout}
            disabled={
              !hasBillLines ||
              processing ||
              !currentShift ||
              (isSplitMode && (splitRemaining !== 0 || selectedMethods.some(m => legAmount(m) <= 0))) ||
              (isCredit && !!creditError)
            }
            className={`nexora-btn w-full justify-center py-3 text-base ${isAdvance ? "bg-violet-600 hover:bg-violet-700 text-white border-violet-600" : isCredit ? "bg-amber-500 hover:bg-amber-600 text-white border-amber-500" : "nexora-btn-primary"}`}
          >
            {processing
              ? "Processing…"
              : !shiftLoading && !currentShift
                ? "Open a shift to check out"
                : isAdvance
                  ? `Take advance Rs. ${creditAdvanceAmount.toLocaleString()} — Rs. ${creditBalanceDue.toLocaleString()} balance`
                  : isCredit
                  ? `Credit sale — Rs. ${creditBalanceDue.toLocaleString()} due`
                  : `Checkout — Rs. ${totalAmount.toLocaleString()}`}
          </button>
        </div>
      </div>

      {/* Batch picker modal */}
      {batchPickerProduct && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">{batchPickerProduct.name}</h2>
              <button onClick={() => setBatchPickerProduct(null)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-3 space-y-2 max-h-80 overflow-y-auto">
              <button
                onClick={() => addToCart(batchPickerProduct)}
                className="w-full text-left px-3 py-2.5 rounded border border-zinc-200 hover:border-black transition-colors"
              >
                <p className="text-sm font-medium">Auto (FIFO)</p>
                <p className="text-xs text-zinc-400">Bills from the oldest stock automatically</p>
              </button>
              {loadingBatches ? (
                <p className="text-xs text-zinc-400 text-center py-3">Loading batches…</p>
              ) : productBatches.length === 0 ? (
                <p className="text-xs text-zinc-400 text-center py-3">No batches recorded for this product</p>
              ) : (
                productBatches.map((b, i) => {
                  const effectivePrice = b.sellingPrice ?? batchPickerProduct.sellingPrice;
                  const isLoss = effectivePrice < b.costPrice;
                  return (
                    <button
                      key={b.id}
                      onClick={() => addToCart(batchPickerProduct, { id: b.id, costPrice: b.costPrice, sellingPrice: b.sellingPrice })}
                      className="w-full text-left px-3 py-2.5 rounded border border-zinc-200 hover:border-black transition-colors flex items-center justify-between"
                    >
                      <div>
                        <p className="text-sm font-medium">Batch {i + 1}</p>
                        <p className="text-xs text-zinc-400">
                          {canViewProductCost && <>Cost Rs. {b.costPrice?.toLocaleString()} · </>}Sells Rs. {effectivePrice?.toLocaleString()} · {b.remainingQty} left
                        </p>
                      </div>
                      {isLoss && canViewProductCost && <span className="badge badge-danger text-xs shrink-0 ml-2">Selling at a loss</span>}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Serial picker modal */}
      {serialPickerProduct && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">{serialPickerProduct.name}</h2>
              <button onClick={() => setSerialPickerProduct(null)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-3">
              <p className="text-xs text-zinc-400 mb-2">Select the unit(s) being sold by serial number</p>
              <div className="space-y-1.5 max-h-72 overflow-y-auto">
                {loadingUnits ? (
                  <p className="text-xs text-zinc-400 text-center py-3">Loading serial numbers…</p>
                ) : availableUnits.length === 0 ? (
                  <p className="text-xs text-zinc-400 text-center py-3">No serialized units in stock for this product</p>
                ) : (
                  availableUnits.map(u => {
                    const price = u.sellingPrice ?? serialPickerProduct.sellingPrice;
                    return (
                      <button
                        key={u.id}
                        onClick={() => toggleUnitSelected(u.id)}
                        className={`w-full flex items-center justify-between px-3 py-2 rounded border transition-colors ${
                          selectedUnitIds.includes(u.id) ? "border-black bg-zinc-50" : "border-zinc-200 hover:border-black"
                        }`}
                      >
                        <span className="text-sm font-mono">{u.serialNumber}</span>
                        <span className="flex items-center gap-2">
                          <span className="text-xs text-zinc-400">Rs. {price.toLocaleString()}</span>
                          {selectedUnitIds.includes(u.id) && <Check size={13} className="text-ink" />}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
              <button
                onClick={() => addSerializedToCart(serialPickerProduct)}
                disabled={selectedUnitIds.length === 0}
                className="nexora-btn nexora-btn-primary w-full justify-center mt-3"
              >
                Add {selectedUnitIds.length || ""} to Cart
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Job picker modal — finds a completed repair job by Job No, customer
          name or mobile number, ready to bill and mark Delivered */}
      {showJobPicker && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Find Job to Bill</h2>
              <button onClick={() => setShowJobPicker(false)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-3">
              <input
                className="nexora-input mb-2"
                autoFocus
                placeholder="Job no., customer name or mobile…"
                value={jobSearch}
                onChange={e => setJobSearch(e.target.value)}
              />
              <div className="max-h-64 overflow-y-auto divide-y divide-zinc-50">
                {filteredJobs.length === 0 ? (
                  <p className="text-xs text-zinc-400 text-center py-4">
                    {jobSearch ? "No matching completed jobs" : "No jobs are ready for billing yet — a job must be marked \"Job Ready\" first."}
                  </p>
                ) : (
                  filteredJobs.map(j => (
                    <button key={j.id} onClick={() => selectJob(j)}
                      className="w-full text-left px-3 py-2.5 hover:bg-zinc-50 transition-colors flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">{j.jobNo} · {j.customerName}</p>
                        <p className="text-xs text-zinc-400 truncate">{j.customerPhone} · {j.deviceType === "Other" ? j.deviceTypeOther : j.deviceType}</p>
                      </div>
                      <span className="text-xs font-medium shrink-0">
                        {j.repairCost == null && (Number(j.estimatedCostMax) || 0) > (Number(j.estimatedCost) || 0)
                          ? `Est. ${formatJobEstimate(j)}`
                          : `Rs. ${jobServicesTotal(jobBillableServices(j)).toLocaleString()}`}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Final cost prompt — shown when a job is picked for billing */}
      {jobCostPrompt && (() => {
        const job = jobCostPrompt.job;
        const advance = Number(job.advancePaid) || 0;
        const services: JobServiceItem[] = job.services || [];
        const finalCost = Number(jobCostPrompt.value) || 0;
        const valid = jobCostPrompt.value !== "" && Number(jobCostPrompt.value) >= 0;
        const balance = finalCost - advance;
        return (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
            <div className="bg-white rounded-xl w-full max-w-sm mx-4">
              <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
                <h2 className="font-prata text-base">Final Cost · {job.jobNo}</h2>
                <button onClick={() => setJobCostPrompt(null)}><X size={16} className="text-zinc-400" /></button>
              </div>
              <div className="p-4 space-y-3">
                <div className="space-y-1.5 text-sm">
                  <div className="flex justify-between">
                    <span className="text-zinc-500">Estimated cost</span>
                    <span className="font-medium">{formatJobEstimate(job)}</span>
                  </div>
                  {services.length > 0 && (
                    <div className="flex justify-between">
                      <span className="text-zinc-500">Services total</span>
                      <span className="font-medium">Rs. {jobServicesTotal(services).toLocaleString()}</span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span className="text-zinc-500">Advance paid</span>
                    <span className="font-medium">Rs. {advance.toLocaleString()}</span>
                  </div>
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Final Cost (Rs.)</label>
                  <input
                    type="number"
                    min={0}
                    autoFocus
                    className="nexora-input"
                    placeholder="Enter the final repair cost"
                    value={jobCostPrompt.value}
                    onChange={(e) => setJobCostPrompt((p) => (p ? { ...p, value: e.target.value } : p))}
                    onKeyDown={(e) => { if (e.key === "Enter") confirmJobCost(); }}
                  />
                </div>
                <div className="flex justify-between text-sm border-t border-zinc-100 pt-3">
                  <span className="text-zinc-500">Balance to pay</span>
                  <span className="font-semibold">Rs. {Math.max(0, balance).toLocaleString()}</span>
                </div>
                {valid && balance < 0 && (
                  <p className="text-xs text-amber-600">The advance is Rs. {(-balance).toLocaleString()} more than the final cost — return this to the customer.</p>
                )}
                <div className="flex gap-2 pt-1">
                  <button onClick={confirmJobCost} disabled={!valid} className="nexora-btn nexora-btn-primary text-sm flex-1 disabled:opacity-50">
                    Add to Bill
                  </button>
                  <button onClick={() => setJobCostPrompt(null)} className="nexora-btn text-sm">Cancel</button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Service modal — price (pre-filled from the service's default, can be
          changed) plus the service's custom fields */}
      {serviceModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-md mx-4 max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100 shrink-0">
              <div>
                <h2 className="font-prata text-base">{serviceModal.service.name}</h2>
                {serviceModal.service.description && <p className="text-xs text-zinc-400">{serviceModal.service.description}</p>}
              </div>
              <button onClick={() => setServiceModal(null)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <form
              onSubmit={e => { e.preventDefault(); saveServiceLine(); }}
              className="flex-1 min-h-0 flex flex-col"
            >
              <div className="p-4 space-y-3 overflow-y-auto">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs text-zinc-500">Price (Rs.)</label>
                    {Number(serviceModal.price) !== Number(serviceModal.service.defaultPrice) && (
                      <button
                        type="button"
                        onClick={() => setServiceModal({ ...serviceModal, price: String(serviceModal.service.defaultPrice ?? 0) })}
                        className="text-xs text-zinc-400 underline hover:text-ink"
                      >
                        Reset to Rs. {Number(serviceModal.service.defaultPrice || 0).toLocaleString()}
                      </button>
                    )}
                  </div>
                  <input
                    className="nexora-input"
                    type="number"
                    min="0"
                    step="any"
                    autoFocus
                    value={serviceModal.price}
                    onChange={e => setServiceModal({ ...serviceModal, price: e.target.value, error: "" })}
                  />
                </div>

                {canViewServiceCost && (
                  <div className="rounded-lg border border-dashed border-zinc-200 bg-zinc-50 p-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs text-zinc-500">Cost Price (Rs.) · internal</label>
                      <span className="text-xs text-zinc-500">
                        Profit{" "}
                        <span className={(Number(serviceModal.price) || 0) - (Number(serviceModal.costPrice) || 0) < 0 ? "text-red-500" : "text-green-600"}>
                          Rs. {((Number(serviceModal.price) || 0) - (Number(serviceModal.costPrice) || 0)).toLocaleString()}
                        </span>
                      </span>
                    </div>
                    <input
                      className="nexora-input"
                      type="number"
                      min="0"
                      step="any"
                      placeholder="0"
                      value={serviceModal.costPrice}
                      onChange={e => setServiceModal({ ...serviceModal, costPrice: e.target.value, error: "" })}
                    />
                    <p className="text-[11px] text-zinc-400 mt-1">
                      Applies to this sale only — the service&apos;s saved cost{" "}
                      (Rs. {Number(serviceModal.service.costPrice || 0).toLocaleString()}) is not changed.
                    </p>
                  </div>
                )}

                {(serviceModal.service.customFields || []).map(f => {
                  const value = serviceModal.values[f.id];
                  const setValue = (v: string | boolean) =>
                    setServiceModal({ ...serviceModal, values: { ...serviceModal.values, [f.id]: v }, error: "" });
                  const label = <>{f.label}{f.required && <span className="text-brand"> *</span>}</>;

                  if (f.type === "checkbox") {
                    return (
                      <label key={f.id} className="flex items-center gap-2 text-sm text-zinc-700 cursor-pointer py-1">
                        <input type="checkbox" className="accent-brand w-4 h-4" checked={!!value} onChange={e => setValue(e.target.checked)} />
                        <span>{label}</span>
                      </label>
                    );
                  }
                  return (
                    <div key={f.id}>
                      <label className="block text-xs text-zinc-500 mb-1">{label}</label>
                      {f.type === "textarea" ? (
                        <textarea className="nexora-input" rows={2} placeholder={f.placeholder} value={String(value ?? "")} onChange={e => setValue(e.target.value)} />
                      ) : f.type === "select" ? (
                        <select className="nexora-input" value={String(value ?? "")} onChange={e => setValue(e.target.value)}>
                          <option value="">Select…</option>
                          {(f.options || []).map(o => <option key={o} value={o}>{o}</option>)}
                        </select>
                      ) : (
                        <input className="nexora-input" type={f.type} placeholder={f.placeholder} value={String(value ?? "")} onChange={e => setValue(e.target.value)} />
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="px-4 py-3 border-t border-zinc-100 shrink-0">
                {serviceModal.error && <p className="text-xs text-red-500 mb-2">{serviceModal.error}</p>}
                <button type="submit" className="nexora-btn nexora-btn-primary w-full justify-center">
                  {serviceModal.editingId ? "Update" : "Add to Bill"} — Rs. {(Number(serviceModal.price) || 0).toLocaleString()}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Customer picker modal */}
      {showCustomerPicker && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Select Customer</h2>
              <button onClick={() => setShowCustomerPicker(false)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-3">
              <input
                className="nexora-input mb-2"
                placeholder="Search name or phone…"
                value={customerSearch}
                onChange={e => setCustomerSearch(e.target.value)}
              />
              <div className="max-h-48 overflow-y-auto divide-y divide-zinc-50">
                {customerSearch.trim().length < 2 ? (
                  <p className="text-xs text-zinc-400 px-3 py-2">Type at least 2 letters of the name, or the start of the phone number.</p>
                ) : searchingCustomers ? (
                  <p className="text-xs text-zinc-400 px-3 py-2">Searching…</p>
                ) : filteredCustomers.length === 0 ? (
                  <p className="text-xs text-zinc-400 px-3 py-2">No matching customer.</p>
                ) : null}
                {filteredCustomers.map(c => (
                  <button key={c.id} onClick={() => { setSelectedCustomer(c); setShowCustomerPicker(false); }}
                    className="w-full text-left px-3 py-2.5 hover:bg-zinc-50 transition-colors flex items-center justify-between">
                    <div>
                      <p className="text-sm font-medium">{c.name}</p>
                      <p className="text-xs text-zinc-400">{c.phone}</p>
                    </div>
                    {selectedCustomer?.id === c.id && <Check size={13} className="text-green-500" />}
                  </button>
                ))}
              </div>
              <button onClick={() => { setAddCustomerError(""); setShowAddCustomer(true); }}
                className="nexora-btn nexora-btn-outline w-full justify-center mt-2 text-sm">
                <Plus size={13} /> New Customer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add customer modal */}
      {showAddCustomer && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60]">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">New Customer</h2>
              <button onClick={() => setShowAddCustomer(false)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <form onSubmit={handleAddCustomer} className="p-4 space-y-3">
              <input className="nexora-input" required placeholder="Full name" value={newCustomerForm.name} onChange={e => setNewCustomerForm({...newCustomerForm, name: e.target.value})} />
              <input className="nexora-input" required placeholder="Phone number" value={newCustomerForm.phone} onChange={e => setNewCustomerForm({...newCustomerForm, phone: e.target.value})} />
              <input className="nexora-input" placeholder="Email (optional)" value={newCustomerForm.email} onChange={e => setNewCustomerForm({...newCustomerForm, email: e.target.value})} />
              {addCustomerError && <p className="text-xs text-red-500">{addCustomerError}</p>}
              <button type="submit" disabled={savingCustomer} className="nexora-btn nexora-btn-primary w-full justify-center disabled:opacity-60 disabled:cursor-not-allowed">
                {savingCustomer ? "Adding…" : "Add Customer"}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Open shift modal */}
      {showOpenShift && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Open Shift</h2>
              <button onClick={() => setShowOpenShift(false)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Opening cash float</label>
                <input
                  type="number"
                  min={0}
                  autoFocus
                  className="nexora-input"
                  placeholder="0"
                  value={openingFloatInput}
                  onChange={e => setOpeningFloatInput(e.target.value)}
                />
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Note (optional)</label>
                <input
                  className="nexora-input"
                  placeholder="e.g. Morning shift"
                  value={openNoteInput}
                  onChange={e => setOpenNoteInput(e.target.value)}
                />
              </div>
              {openShiftError && <p className="text-xs text-red-600">{openShiftError}</p>}
              <button
                onClick={handleOpenShift}
                disabled={openingShift}
                className="nexora-btn nexora-btn-primary w-full justify-center"
              >
                {openingShift ? "Opening…" : "Open Shift"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Card / KokoPay charge modal */}
      {chargeModalMethod && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">{chargeModalMethod === "card" ? "Card · Bank Charges" : `${SALE_PAYMENT_METHOD_LABEL[chargeModalMethod]} Charge`}</h2>
              <button onClick={() => setChargeModalMethod(null)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">{chargeModalMethod === "card" ? "Bank charge percentage (%)" : "Surcharge percentage (%)"}</label>
                <p className="text-xs text-zinc-400 mb-2">
                  {chargeModalMethod === "card"
                    ? "Added once to the bill total as a separate \"Bank charges\" line — item prices stay the same. Leave empty or 0 for no bank charge."
                    : `Raises every item's own price by this % — the bill won't show a separate ${SALE_PAYMENT_METHOD_LABEL[chargeModalMethod]} fee line, just higher item prices.`}
                </p>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  autoFocus
                  className="nexora-input"
                  placeholder="0"
                  value={chargePercentInput}
                  onChange={e => setChargePercentInput(e.target.value)}
                />
                {chargePercentInput !== "" && Number(chargePercentInput) >= 0 && (
                  <p className="text-xs text-zinc-400 mt-1.5">
                    {chargeModalMethod === "card" ? (() => {
                      const base = isSplitMode ? splitCardBase : billBeforeBankCharge;
                      const fee = Math.round(base * Number(chargePercentInput) / 100);
                      return <>{isSplitMode ? "Card portion" : "Bill"} Rs. {base.toLocaleString()} + bank charges Rs. {fee.toLocaleString()} = Rs. {(base + fee).toLocaleString()}</>;
                    })()
                      : <>Subtotal Rs. {baseSubtotal.toLocaleString()} → Rs. {Math.round(baseSubtotal * (1 + Number(chargePercentInput) / 100)).toLocaleString()}</>}
                  </p>
                )}
              </div>
              <button
                onClick={() => {
                  const pct = Math.max(0, Number(chargePercentInput) || 0);
                  setChargePercent(pct);
                  // Card inside a split keeps the split; otherwise the method
                  // becomes the only one.
                  if (!(chargeModalMethod === "card" && isSplitMode)) setSelectedMethods([chargeModalMethod]);
                  setChargeModalMethod(null);
                }}
                className="nexora-btn nexora-btn-primary w-full justify-center"
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Per-line edit modal (price + warranty) — changes apply to this sale only */}
      {warrantyModal && (() => {
        const line = cart.find(i => i.tempId === warrantyModal.tempId);
        const normalPrice = line ? (line.listPrice ?? line.unitPrice) : 0;
        return (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Edit Item</h2>
              <button onClick={() => setWarrantyModal(null)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <p className="text-sm font-medium text-ink">{line?.productName}</p>
                <p className="text-xs text-zinc-400 mt-0.5">Applies to this sale only — the product's saved price and warranty are not changed.</p>
              </div>
              {canEditPrice && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs text-zinc-500">Unit selling price (this bill)</label>
                    {Number(warrantyModal.price) !== normalPrice && (
                      <button
                        type="button"
                        onClick={() => setWarrantyModal({ ...warrantyModal, price: String(normalPrice), error: "" })}
                        className="text-[11px] text-zinc-400 hover:text-ink underline"
                      >
                        Reset (Rs. {normalPrice.toLocaleString()})
                      </button>
                    )}
                  </div>
                  <input
                    type="number"
                    min={0}
                    autoFocus
                    className="nexora-input"
                    placeholder={String(normalPrice)}
                    value={warrantyModal.price}
                    onChange={e => setWarrantyModal({ ...warrantyModal, price: e.target.value, error: "" })}
                  />
                  <p className="text-[11px] text-zinc-400 mt-1">
                    Normal price Rs. {normalPrice.toLocaleString()}
                    {canViewProductCost && line?.costPrice ? <> · Cost Rs. {line.costPrice.toLocaleString()}</> : null}
                  </p>
                </div>
              )}
              {canEditWarranty && (<>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Warranty period (months)</label>
                <input
                  type="number"
                  min={0}
                  step={1}
                  autoFocus={!canEditPrice}
                  className="nexora-input"
                  placeholder="0 = no warranty"
                  value={warrantyModal.months}
                  onChange={e => setWarrantyModal({ ...warrantyModal, months: e.target.value, error: "" })}
                />
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Warranty description (optional)</label>
                <textarea
                  rows={3}
                  maxLength={300}
                  className="nexora-input resize-none"
                  placeholder="e.g. Replacement only · Battery not covered"
                  value={warrantyModal.note}
                  onChange={e => setWarrantyModal({ ...warrantyModal, note: e.target.value })}
                />
                <p className="text-[11px] text-zinc-400 mt-1">Printed on the bill under this item and saved with the warranty record.</p>
              </div>
              </>)}
              {warrantyModal.error && <p className="text-xs text-red-500">{warrantyModal.error}</p>}
              <button onClick={saveWarranty} className="nexora-btn nexora-btn-primary w-full justify-center">
                Apply
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* Close shift modal */}
      {showCloseShift && currentShift && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4">
            <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-100">
              <h2 className="font-prata text-base">Close Shift — {currentShift.shiftNo}</h2>
              <button onClick={() => setShowCloseShift(false)}><X size={16} className="text-zinc-400" /></button>
            </div>
            <div className="p-4 space-y-3">
              <div className="bg-zinc-50 rounded p-3 space-y-1 text-sm">
                <div className="flex justify-between"><span className="text-zinc-500">Opening float</span><span>Rs. {currentShift.openingFloat.toLocaleString()}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Cash sales</span><span>Rs. {currentShift.cashSalesTotal.toLocaleString()}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Card sales</span><span>Rs. {currentShift.cardSalesTotal.toLocaleString()}</span></div>
                <div className="flex justify-between"><span className="text-zinc-500">Transfer sales</span><span>Rs. {currentShift.transferSalesTotal.toLocaleString()}</span></div>
                {currentShift.cashExpensesTotal > 0 && (
                  <div className="flex justify-between"><span className="text-zinc-500">Cash expenses paid out</span><span>− Rs. {currentShift.cashExpensesTotal.toLocaleString()}</span></div>
                )}
                <div className="flex justify-between font-medium border-t border-zinc-200 pt-1 mt-1">
                  <span>Expected cash</span>
                  <span>Rs. {(currentShift.openingFloat + currentShift.cashSalesTotal - currentShift.cashExpensesTotal).toLocaleString()}</span>
                </div>
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Counted cash</label>
                <input
                  type="number"
                  min={0}
                  autoFocus
                  className="nexora-input"
                  placeholder="0"
                  value={countedCashInput}
                  onChange={e => setCountedCashInput(e.target.value)}
                />
                {countedCashInput !== "" && (
                  (() => {
                    const variance = Number(countedCashInput) - (currentShift.openingFloat + currentShift.cashSalesTotal - currentShift.cashExpensesTotal);
                    return (
                      <p className={`text-xs mt-1 font-medium ${variance === 0 ? "text-green-600" : "text-red-600"}`}>
                        {variance === 0 ? "Balanced" : variance > 0 ? `Over by Rs. ${variance.toLocaleString()}` : `Short by Rs. ${Math.abs(variance).toLocaleString()}`}
                      </p>
                    );
                  })()
                )}
              </div>
              <div>
                <label className="text-xs text-zinc-500 mb-1 block">Note (optional)</label>
                <input
                  className="nexora-input"
                  placeholder="e.g. Rs. 200 short — coin drawer miscount"
                  value={closeNoteInput}
                  onChange={e => setCloseNoteInput(e.target.value)}
                />
              </div>
              {closeShiftError && <p className="text-xs text-red-600">{closeShiftError}</p>}
              <button
                onClick={handleCloseShift}
                disabled={closingShift}
                className="nexora-btn nexora-btn-primary w-full justify-center"
              >
                {closingShift ? "Closing…" : "Close Shift"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Close shift summary */}
      {closeSummary && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4 text-center relative">
            <button onClick={() => setCloseSummary(null)} className="absolute top-3 right-3 text-zinc-400 hover:text-zinc-600">
              <X size={18} />
            </button>
            <div className="px-6 py-8">
              <div className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-4 ${closeSummary.variance === 0 ? "bg-green-100" : "bg-red-100"}`}>
                <Wallet size={22} className={closeSummary.variance === 0 ? "text-green-600" : "text-red-600"} />
              </div>
              <h2 className="font-prata text-xl text-ink mb-1">Shift Closed</h2>
              <div className="text-sm text-zinc-500 space-y-1 mt-3">
                <div className="flex justify-between"><span>Expected</span><span>Rs. {closeSummary.expectedCash.toLocaleString()}</span></div>
                <div className="flex justify-between"><span>Counted</span><span>Rs. {closeSummary.countedCash.toLocaleString()}</span></div>
                <div className={`flex justify-between font-medium ${closeSummary.variance === 0 ? "text-green-600" : "text-red-600"}`}>
                  <span>Variance</span>
                  <span>{closeSummary.variance === 0 ? "Balanced" : `Rs. ${closeSummary.variance.toLocaleString()}`}</span>
                </div>
              </div>
              <button onClick={() => setCloseSummary(null)} className="nexora-btn nexora-btn-primary w-full justify-center mt-6">
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Completed sale modal */}
      {completedSale && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-xl w-full max-w-sm mx-4 text-center relative">
            <button onClick={() => setCompletedSale(null)} className="absolute top-3 right-3 text-zinc-400 hover:text-zinc-600">
              <X size={18} />
            </button>
            <div className="px-6 py-8">
              <div className="w-12 h-12 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
                <Check size={22} className="text-green-600" />
              </div>
              <h2 className="font-prata text-xl text-ink mb-1">{completedSale.isCredit ? (completedSale.creditKind === "advance" ? "Advance Payment Saved" : "Credit Sale Saved") : "Sale Complete"}</h2>
              <p className="text-zinc-500 text-sm mb-1">{completedSale.invoiceNo}</p>
              <p className="text-2xl font-prata text-ink mt-3">Rs. {completedSale.totalAmount?.toLocaleString()}</p>
              {completedSale.bankChargeAmount > 0 && (
                <p className="text-xs text-zinc-500 mt-1">Includes bank charges Rs. {completedSale.bankChargeAmount.toLocaleString()} ({completedSale.bankChargePercent}%)</p>
              )}
              {completedSale.isCredit && (
                <div className={`mt-3 rounded-lg border px-3 py-2 text-sm ${completedSale.creditKind === "advance" ? "bg-violet-50 border-violet-200 text-violet-800" : "bg-amber-50 border-amber-200 text-amber-800"}`}>
                  {completedSale.amountPaid > 0 && <p>Advance: Rs. {completedSale.amountPaid.toLocaleString()}</p>}
                  <p className="font-semibold">{completedSale.creditKind === "advance" ? "Balance to pay" : "Balance due"}: Rs. {completedSale.balanceDue?.toLocaleString()}</p>
                  <p className="text-xs">{completedSale.creditKind === "advance" ? "Balance by" : "Due by"} {completedSale.creditDueDate?.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}</p>
                </div>
              )}
              {completedSale.change > 0 && (
                <p className="text-green-600 text-sm mt-1">Change: Rs. {completedSale.change.toLocaleString()}</p>
              )}
              {billEmailNotice && (
                <p className="text-xs text-zinc-500 mt-3 bg-zinc-50 border border-zinc-200 rounded px-3 py-2">{billEmailNotice}</p>
              )}
              <div className="grid grid-cols-2 gap-3 mt-6">
                <button onClick={() => { handlePrint(); }} className="nexora-btn nexora-btn-outline justify-center">
                  <Printer size={14} /> Print Bill
                </button>
                <button onClick={handleDownloadBill} disabled={downloadingBill} className="nexora-btn nexora-btn-outline justify-center">
                  <Download size={14} /> {downloadingBill ? "Downloading..." : "Download"}
                </button>
              </div>
              {completedSale.customerEmail && (
                <button onClick={() => { setBillEmailNotice(""); setConfirmingEmailBill(true); }} className="nexora-btn nexora-btn-outline w-full justify-center mt-3">
                  <Mail size={14} /> Send Mail
                </button>
              )}
              <button onClick={() => setCompletedSale(null)} className="nexora-btn nexora-btn-primary w-full justify-center mt-3">
                New Sale
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmingEmailBill}
        title="Email the receipt?"
        message={`Send this bill by email to ${completedSale?.customerEmail} with the PDF invoice attached?`}
        confirmText="Send Email"
        loadingText="Sending…"
        cancelText="Cancel"
        danger={false}
        loading={sendingBillEmail}
        onConfirm={handleSendBillEmail}
        onCancel={() => setConfirmingEmailBill(false)}
      />

      {/* Off-screen print/PDF area (kept out of view but still rendered so html2canvas can capture it) */}
      <div style={{ position: "fixed", top: 0, left: "-10000px", zIndex: -1 }}>
        <div ref={printRef}>
          {completedSale && <BillPrint sale={completedSale} />}
        </div>
      </div>
    </div>
  );
}
