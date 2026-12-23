"use client";
import { useEffect, useState } from "react";
import {
  getProducts, addProduct, updateProduct, deleteProduct,
  getBrands, getMainCategories, getSubCategories, addBatch, getAllBatches, updateBatch, getAllUnits,
  getUnitsByBatch, updateUnitSerial, deleteUnit, addUnitsToBatch,
} from "@/lib/firestore";
import { deleteField } from "firebase/firestore";
import { useAuth } from "@/hooks/useAuth";
import { Product, Brand, MainCategory, SubCategory } from "@/types";
import { Plus, Search, Edit2, Trash2, Package, ChevronDown, X, Layers, Hash, Check } from "lucide-react";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import SearchableSelect from "@/components/ui/SearchableSelect";
import Pagination from "@/components/ui/Pagination";
import AccessRestricted from "@/components/ui/AccessRestricted";
import RefreshButton from "@/components/ui/RefreshButton";
import { useDraftState } from "@/hooks/useDraftState";

const PAGE_SIZE = 10;
const DRAFT = "products";
const EMPTY_FORM = {
  name: "", brandId: "", mainCategoryId: "", subCategoryId: "",
  sku: "", barcode: "", sellingPrice: "", minSellingPrice: "", costPrice: "", totalStock: "0", lowStockAlert: "5",
  description: "", warrantyMonths: "0", trackSerial: false,
  // Where the initial stock lands (add only). With "both", totalStock is the
  // Stores qty and showroomQty the Showroom qty.
  stockLocation: "stores" as "stores" | "showroom" | "both", showroomQty: "0",
};
const EMPTY_BATCH_FORM = { costPrice: "", sellingPrice: "", qty: "", note: "", serials: "" };

const SORT_OPTIONS = [
  { value: "name-asc", label: "Name: A → Z" },
  { value: "name-desc", label: "Name: Z → A" },
  { value: "date-desc", label: "Newest added" },
  { value: "date-asc", label: "Oldest added" },
  { value: "price-asc", label: "Price: Low → High" },
  { value: "price-desc", label: "Price: High → Low" },
  { value: "stock-asc", label: "Stock: Low → High" },
  { value: "stock-desc", label: "Stock: High → Low" },
] as const;
type SortKey = (typeof SORT_OPTIONS)[number]["value"];

// createdAt may be a Firestore Timestamp, a Date, a string or missing.
function createdAtMillis(v: any): number {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v.seconds === "number") return v.seconds * 1000;
  const t = new Date(v).getTime();
  return isNaN(t) ? 0 : t;
}

function compareProducts(a: Product, b: Product, sortBy: SortKey): number {
  const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  switch (sortBy) {
    case "name-asc": return byName;
    case "name-desc": return -byName;
    case "date-desc": return createdAtMillis(b.createdAt) - createdAtMillis(a.createdAt) || byName;
    case "date-asc": return createdAtMillis(a.createdAt) - createdAtMillis(b.createdAt) || byName;
    case "price-asc": return (a.sellingPrice ?? 0) - (b.sellingPrice ?? 0) || byName;
    case "price-desc": return (b.sellingPrice ?? 0) - (a.sellingPrice ?? 0) || byName;
    case "stock-asc": return (a.totalStock ?? 0) - (b.totalStock ?? 0) || byName;
    case "stock-desc": return (b.totalStock ?? 0) - (a.totalStock ?? 0) || byName;
    default: return byName;
  }
}

export default function ProductsPage() {
  const { user, userDisplayName, can } = useAuth();
  const canView = can("products.view");
  const canEditProduct = can("products.edit");
  const canDeleteProduct = can("products.delete");
  const canEditBatch = can("products.batch.edit");
  const canDeleteUnit = can("products.unit.delete");
  const [products, setProducts] = useState<Product[]>([]);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [mainCats, setMainCats] = useState<MainCategory[]>([]);
  const [subCats, setSubCats] = useState<SubCategory[]>([]);
  // Search/filters and a half-filled Add/Edit Product form survive
  // navigating away and back (cleared on Cancel / save via openAdd/openEdit).
  const [search, setSearch] = useDraftState(DRAFT, "search", "");
  const [filterMainCat, setFilterMainCat] = useDraftState(DRAFT, "filterMainCat", "");
  const [filterSubCat, setFilterSubCat] = useDraftState(DRAFT, "filterSubCat", "");
  const [sortBy, setSortBy] = useDraftState<SortKey>(DRAFT, "sortBy", "name-asc");
  const [page, setPage] = useState(1);
  const [showModal, setShowModal] = useDraftState(DRAFT, "showModal", false);
  const [showBatchModal, setShowBatchModal] = useDraftState<string | null>(DRAFT, "showBatchModal", null);
  const [batches, setBatches] = useState<any[]>([]);
  const [editingProduct, setEditingProduct] = useDraftState<Product | null>(DRAFT, "editingProduct", null);
  const [loading, setLoading] = useState(true);
  const [editingBatchId, setEditingBatchId] = useState<string | null>(null);
  const [editBatchForm, setEditBatchForm] = useState({ costPrice: "", sellingPrice: "", totalQty: "", remainingQty: "", note: "" });
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [addingBatch, setAddingBatch] = useState(false);
  const [addingSerials, setAddingSerials] = useState(false);

  const [form, setForm] = useDraftState(DRAFT, "form", EMPTY_FORM);
  // The unsaved "Add Product" draft, kept apart from `form` so closing the
  // modal (or opening an Edit in between) doesn't lose what was typed. It is
  // only cleared once the product is actually added.
  const [addDraft, setAddDraft] = useDraftState(DRAFT, "addDraft", EMPTY_FORM);
  useEffect(() => {
    if (showModal && !editingProduct) setAddDraft(form);
  }, [form, showModal, editingProduct]);
  const [batchForm, setBatchForm] = useDraftState(DRAFT, "batchForm", EMPTY_BATCH_FORM);
  const [batchDrafts, setBatchDrafts] = useDraftState<Record<string, typeof EMPTY_BATCH_FORM>>(DRAFT, "batchDrafts", {});
  const [batchError, setBatchError] = useState("");
  const [savingBatchEdit, setSavingBatchEdit] = useState(false);
  const [batchEditError, setBatchEditError] = useState("");
  const [manageSerialsBatch, setManageSerialsBatch] = useState<any | null>(null);
  const [editingBatchUnits, setEditingBatchUnits] = useState<any[]>([]);
  const [newSerialsForBatch, setNewSerialsForBatch] = useState("");
  const [unitActionError, setUnitActionError] = useState("");
  const [deleteUnitTarget, setDeleteUnitTarget] = useState<{ unitId: string; batchId: string; serialNumber: string } | null>(null);
  const [deletingUnit, setDeletingUnit] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const filteredSubCats = subCats.filter(s => s.mainCategoryId === form.mainCategoryId);

  // Initial stock split by location for a new (non-serial) product.
  const stockLocation = form.stockLocation ?? "stores";
  const initialQtys = {
    storesQty: stockLocation === "showroom" ? 0 : Math.max(0, Number(form.totalStock) || 0),
    showroomQty:
      stockLocation === "stores" ? 0
      : Math.max(0, Number(stockLocation === "showroom" ? form.totalStock : form.showroomQty) || 0),
  };
  const initialTotal = initialQtys.storesQty + initialQtys.showroomQty;

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    setPage(1);
  }, [search, filterMainCat, filterSubCat, sortBy]);

  async function loadData(force = false) {
    const opts = { force };
    const [p, b, mc, sc] = await Promise.all([
      getProducts(opts), getBrands(opts), getMainCategories(opts), getSubCategories(undefined, opts),
    ]);
    setProducts(p as Product[]);
    setBrands(b as Brand[]);
    setMainCats(mc as MainCategory[]);
    setSubCats(sc as SubCategory[]);
    setLoading(false);
  }

  const openAdd = () => {
    setEditingProduct(null);
    // Older saved drafts may hold a blank stock — default it to 0.
    setForm({ ...EMPTY_FORM, ...addDraft, totalStock: addDraft.totalStock === "" ? "0" : addDraft.totalStock });
    setShowModal(true);
  };

  const openEdit = (p: Product) => {
    setEditingProduct(p);
    setForm({
      name: p.name, brandId: p.brandId, mainCategoryId: p.mainCategoryId,
      subCategoryId: p.subCategoryId, sku: p.sku, barcode: p.barcode || "",
      sellingPrice: String(p.sellingPrice),
      minSellingPrice: p.minSellingPrice != null ? String(p.minSellingPrice) : "",
      costPrice: "", totalStock: String(p.totalStock),
      lowStockAlert: String(p.lowStockAlert), description: p.description || "",
      warrantyMonths: String(p.warrantyMonths || 0), trackSerial: !!p.trackSerial,
      stockLocation: "stores", showroomQty: "0",
    });
    setShowModal(true);
  };

  const openBatches = async (productId: string) => {
    setShowBatchModal(productId);
    setBatchError("");
    setUnitActionError("");
    setEditingBatchId(null);
    setManageSerialsBatch(null);
    setEditingBatchUnits([]);
    setNewSerialsForBatch("");
    setBatches([]);
    setBatchForm(batchDrafts[productId] ?? EMPTY_BATCH_FORM);
  };

  // Batches are (re)fetched whenever the batch modal is open for a product —
  // including when it was restored open after navigating back to this page.
  useEffect(() => {
    if (!showBatchModal) return;
    let cancelled = false;
    getAllBatches(showBatchModal).then((b) => { if (!cancelled) setBatches(b); });
    return () => { cancelled = true; };
  }, [showBatchModal]);

  // Keep each product's unsaved "Add New Batch" inputs, so closing the modal
  // or leaving the page doesn't lose them. Cleared after the batch is added.
  useEffect(() => {
    if (!showBatchModal) return;
    setBatchDrafts((d) => (d[showBatchModal] === batchForm ? d : { ...d, [showBatchModal]: batchForm }));
  }, [batchForm, showBatchModal]);

  const openEditBatch = (b: any) => {
    setEditingBatchId(b.id);
    setBatchEditError("");
    setEditBatchForm({
      costPrice: String(b.costPrice),
      sellingPrice: b.sellingPrice != null ? String(b.sellingPrice) : "",
      totalQty: String(b.totalQty),
      remainingQty: String(b.remainingQty),
      note: b.note || "",
    });
  };

  const openManageSerials = async (b: any) => {
    setManageSerialsBatch(b);
    setUnitActionError("");
    setNewSerialsForBatch("");
    if (!showBatchModal) return;
    const units = await getUnitsByBatch(showBatchModal, b.id);
    setEditingBatchUnits(units);
  };

  const refreshBatchModal = async () => {
    if (!showBatchModal) return;
    const b = await getAllBatches(showBatchModal);
    setBatches(b);
    if (manageSerialsBatch) {
      const units = await getUnitsByBatch(showBatchModal, manageSerialsBatch.id);
      setEditingBatchUnits(units);
      setManageSerialsBatch(b.find((x: any) => x.id === manageSerialsBatch.id) ?? null);
    }
    loadData();
  };

  const handleSaveUnitSerial = async (unitId: string, serialNumber: string) => {
    if (!showBatchModal) return;
    const trimmed = serialNumber.trim();
    if (!trimmed) { setUnitActionError("Serial number can't be empty."); return; }
    const dupe = editingBatchUnits.some(u => u.id !== unitId && u.serialNumber.toLowerCase() === trimmed.toLowerCase());
    if (dupe) { setUnitActionError(`"${trimmed}" is already used by another unit.`); return; }
    setUnitActionError("");
    await updateUnitSerial(showBatchModal, unitId, trimmed);
    await refreshBatchModal();
  };

  const handleDeleteUnit = (unitId: string, batchId: string, serialNumber: string) => {
    setDeleteUnitTarget({ unitId, batchId, serialNumber });
  };

  const confirmDeleteUnit = async () => {
    if (!showBatchModal || !deleteUnitTarget) return;
    setDeletingUnit(true);
    setUnitActionError("");
    try {
      await deleteUnit(showBatchModal, deleteUnitTarget.unitId, deleteUnitTarget.batchId);
      await refreshBatchModal();
      setDeleteUnitTarget(null);
    } catch (err: any) {
      setUnitActionError(err.message || "Could not remove this unit.");
      setDeleteUnitTarget(null);
    } finally {
      setDeletingUnit(false);
    }
  };

  const handleAddSerialsToBatch = async (batchId: string) => {
    if (!showBatchModal || addingSerials) return;
    const serials = Array.from(new Set(
      newSerialsForBatch.split("\n").map(s => s.trim()).filter(Boolean)
    ));
    if (serials.length === 0) { setUnitActionError("Enter at least one serial number."); return; }
    setAddingSerials(true);
    try {
      const existingUnits = await getAllUnits(showBatchModal) as unknown as { serialNumber: string }[];
      const existingSerials = new Set(existingUnits.map(u => u.serialNumber.toLowerCase()));
      const dupes = serials.filter(s => existingSerials.has(s.toLowerCase()));
      if (dupes.length > 0) { setUnitActionError(`Already in stock: ${dupes.join(", ")}`); return; }
      setUnitActionError("");
      await addUnitsToBatch(showBatchModal, batchId, serials);
      setNewSerialsForBatch("");
      await refreshBatchModal();
    } finally {
      setAddingSerials(false);
    }
  };

  const handleUpdateBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!showBatchModal || !editingBatchId || savingBatchEdit) return;
    setBatchEditError("");

    const costPrice = Number(editBatchForm.costPrice);
    const totalQty = Number(editBatchForm.totalQty);
    const remainingQty = Number(editBatchForm.remainingQty);
    if (!(costPrice > 0)) { setBatchEditError("Cost price must be greater than zero."); return; }
    if (editBatchForm.sellingPrice && Number(editBatchForm.sellingPrice) < 0) { setBatchEditError("Selling price cannot be negative."); return; }
    if (!(totalQty >= 0) || !(remainingQty >= 0)) { setBatchEditError("Quantities cannot be negative."); return; }
    if (remainingQty > totalQty) { setBatchEditError("Remaining qty cannot exceed total qty."); return; }

    setSavingBatchEdit(true);
    try {
      await updateBatch(showBatchModal, editingBatchId, {
        costPrice,
        sellingPrice: editBatchForm.sellingPrice ? Number(editBatchForm.sellingPrice) : undefined,
        totalQty,
        remainingQty,
        note: editBatchForm.note,
      }, user?.uid, userDisplayName);
      setEditingBatchId(null);
      const b = await getAllBatches(showBatchModal);
      setBatches(b);
      loadData();
    } catch (err: any) {
      setBatchEditError(err?.message || "Failed to save batch changes.");
    } finally {
      setSavingBatchEdit(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      // Stock is never written from this form: totalStock/storesStock/showroomStock
      // are only changed through batches, transfers, stock-out and sales, so they
      // stay in sync with each other.
      const data = {
        name: form.name,
        brandId: form.brandId,
        mainCategoryId: form.mainCategoryId,
        subCategoryId: form.subCategoryId,
        sku: form.sku,
        barcode: form.barcode.trim(),
        sellingPrice: Number(form.sellingPrice),
        lowStockAlert: Number(form.lowStockAlert),
        description: form.description,
        warrantyMonths: Number(form.warrantyMonths),
        trackSerial: form.trackSerial,
      };
      // Optional POS floor price — blank means "no limit". Firestore rejects
      // undefined, so omit it on create and deleteField() it on edit.
      const minPriceStr = String(form.minSellingPrice ?? "").trim();
      const minSellingPrice = minPriceStr === "" ? null : Number(minPriceStr);
      if (editingProduct) {
        await updateProduct(editingProduct.id, {
          ...data,
          minSellingPrice: minSellingPrice != null ? minSellingPrice : deleteField(),
        });
      } else {
        // Seed stock at 0 — addBatch below increments it from there, so
        // pre-filling it here would double-count the initial quantity.
        const productRef = await addProduct({
          ...data,
          ...(minSellingPrice != null ? { minSellingPrice } : {}),
          totalStock: 0,
        } as any);
        // (addProduct seeds storesStock/showroomStock at 0 too.)
        if (!form.trackSerial) {
          const { storesQty, showroomQty } = initialQtys;
          const base = { costPrice: Number(form.costPrice), sellingPrice: Number(form.sellingPrice) };
          if (storesQty > 0) await addBatch(productRef.id, { ...base, qty: storesQty, location: "stores" });
          if (showroomQty > 0) await addBatch(productRef.id, { ...base, qty: showroomQty, location: "showroom" });
        }
        setAddDraft(EMPTY_FORM);
      }
      setShowModal(false);
      loadData();
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (p: Product) => {
    if (togglingId) return;
    setTogglingId(p.id);
    try {
      await updateProduct(p.id, { active: !p.active });
      setProducts(prev => prev.map(x => x.id === p.id ? { ...x, active: !p.active } : x));
    } finally {
      setTogglingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteId) return;
    setDeleting(true);
    try {
      await deleteProduct(deleteId);
      setDeleteId(null);
      loadData();
    } finally {
      setDeleting(false);
    }
  };

  const batchModalProduct = products.find(p => p.id === showBatchModal);

  const handleAddBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!showBatchModal || addingBatch) return;
    setBatchError("");
    setAddingBatch(true);
    try {
      let serials: string[] | undefined;
      if (batchModalProduct?.trackSerial) {
        serials = Array.from(new Set(
          batchForm.serials.split("\n").map(s => s.trim()).filter(Boolean)
        ));
        if (serials.length === 0) {
          setBatchError("Enter at least one serial number.");
          return;
        }
        const existingUnits = await getAllUnits(showBatchModal) as unknown as { serialNumber: string }[];
        const existingSerials = new Set(existingUnits.map(u => u.serialNumber.toLowerCase()));
        const dupes = serials.filter(s => existingSerials.has(s.toLowerCase()));
        if (dupes.length > 0) {
          setBatchError(`Already in stock: ${dupes.join(", ")}`);
          return;
        }
      }

      await addBatch(showBatchModal, {
        costPrice: Number(batchForm.costPrice),
        sellingPrice: batchForm.sellingPrice ? Number(batchForm.sellingPrice) : undefined,
        qty: Number(batchForm.qty),
        note: batchForm.note,
        serials,
      });
      setBatchForm(EMPTY_BATCH_FORM);
      const b = await getAllBatches(showBatchModal);
      setBatches(b);
      loadData();
    } finally {
      setAddingBatch(false);
    }
  };

  const filterSubCatOptions = subCats.filter(s => s.mainCategoryId === filterMainCat);

  const filtered = products.filter(p => {
    const matchesSearch =
      p.name.toLowerCase().includes(search.toLowerCase()) ||
      p.sku?.toLowerCase().includes(search.toLowerCase()) ||
      p.barcode?.toLowerCase().includes(search.toLowerCase());
    if (!matchesSearch) return false;
    if (filterMainCat && p.mainCategoryId !== filterMainCat) return false;
    if (filterSubCat && p.subCategoryId !== filterSubCat) return false;
    return true;
  }).sort((a, b) => compareProducts(a, b, sortBy));

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const paginated = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const getBrand = (id: string) => brands.find(b => b.id === id)?.name || "—";
  const getMainCat = (id: string) => mainCats.find(c => c.id === id)?.name || "—";
  const getSubCat = (id: string) => subCats.find(c => c.id === id)?.name || "—";

  if (!canView) return <AccessRestricted message="You don't have permission to view Products." />;

  return (
    <div className="p-4 sm:p-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="font-prata text-2xl text-ink">Products</h1>
          <p className="text-zinc-500 text-sm mt-1">{products.length} items in inventory</p>
        </div>
        <div className="flex items-center gap-2 self-start sm:self-auto">
          <RefreshButton onRefresh={() => loadData(true)} />
          <button onClick={openAdd} className="nexora-btn nexora-btn-primary">
            <Plus size={14} /> Add Product
          </button>
        </div>
      </div>

      {/* Search & filters */}
      <div className="flex flex-wrap items-center gap-2 mb-6">
        <div className="relative flex-1 min-w-[200px] sm:max-w-sm">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
          <input
            className="nexora-input pl-9"
            placeholder="Search by name, SKU or barcode…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
        </div>
        <SearchableSelect
          className="w-56"
          options={[{ id: "", label: "All categories" }, ...mainCats.map(c => ({ id: c.id, label: c.name }))]}
          value={filterMainCat}
          onChange={id => { setFilterMainCat(id); setFilterSubCat(""); }}
          placeholder="All categories"
          searchPlaceholder="Search categories…"
          emptyText="No categories found"
        />
        <SearchableSelect
          className="w-56"
          options={[{ id: "", label: "All subcategories" }, ...filterSubCatOptions.map(c => ({ id: c.id, label: c.name }))]}
          value={filterSubCat}
          onChange={setFilterSubCat}
          disabled={!filterMainCat}
          placeholder="All subcategories"
          searchPlaceholder="Search subcategories…"
          emptyText="No subcategories found"
        />
        <select
          className="nexora-input w-auto"
          value={sortBy}
          onChange={e => setSortBy(e.target.value as SortKey)}
          title="Sort products"
        >
          {SORT_OPTIONS.map(o => <option key={o.value} value={o.value}>Sort: {o.label}</option>)}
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

      {/* Table */}
      <div className="nexora-card overflow-x-auto">
        <table className="w-full text-sm min-w-[860px]">
          <thead>
            <tr className="border-b border-zinc-100">
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Product</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Brand</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Category</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Selling Price</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Warranty</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Stock</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Batches</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Status</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-50">
            {loading ? (
              <tr><td colSpan={9} className="text-center py-10 text-zinc-400">Loading…</td></tr>
            ) : filtered.length === 0 ? (
              <tr><td colSpan={9} className="text-center py-10 text-zinc-400">No products found</td></tr>
            ) : (
              paginated.map(p => (
                <tr key={p.id} className="hover:bg-zinc-50 transition-colors">
                  <td className="px-4 py-3">
                    <p className="font-medium text-ink">{p.name}</p>
                    <p className="text-xs text-zinc-400">{p.sku}</p>
                  </td>
                  <td className="px-4 py-3 text-zinc-600">{getBrand(p.brandId)}</td>
                  <td className="px-4 py-3 text-zinc-600">
                    <p>{getMainCat(p.mainCategoryId)}</p>
                    <p className="text-xs text-zinc-400">{getSubCat(p.subCategoryId)}</p>
                  </td>
                  <td className="px-4 py-3 font-medium">Rs. {p.sellingPrice?.toLocaleString()}</td>
                  <td className="px-4 py-3 text-zinc-600">
                    {p.warrantyMonths ? `${p.warrantyMonths} mo` : "—"}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`badge ${p.totalStock <= p.lowStockAlert ? "badge-danger" : "badge-success"}`}>
                      {p.totalStock} units
                    </span>
                    <p className="text-xs text-zinc-400 mt-1">
                      Stores: {p.storesStock ?? 0} · Showroom: {p.showroomStock ?? 0}
                      {(p.damagedStock ?? 0) > 0 && <span className="text-red-500"> · Damaged: {p.damagedStock}</span>}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => openBatches(p.id)}
                      className="nexora-btn nexora-btn-ghost text-xs py-1 px-2"
                    >
                      <Layers size={12} /> View batches
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => toggleActive(p)}
                      disabled={togglingId === p.id || !canEditProduct}
                      className="flex items-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
                      title={
                        !canEditProduct
                          ? "You don't have permission to edit products."
                          : p.active !== false ? "Active — visible on POS. Click to deactivate." : "Inactive — hidden from POS. Click to reactivate."
                      }
                    >
                      <span className={`text-xs font-medium ${p.active !== false ? "text-ink" : "text-zinc-300"}`}>Active</span>
                      <span className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${p.active !== false ? "bg-green-500" : "bg-zinc-200"}`}>
                        <span className={`inline-flex h-4 w-4 items-center justify-center rounded-full bg-white shadow transition-transform ${p.active !== false ? "translate-x-4" : "translate-x-0.5"}`}>
                          {p.active !== false ? <Check size={10} className="text-green-600" strokeWidth={3} /> : <X size={10} className="text-zinc-400" strokeWidth={3} />}
                        </span>
                      </span>
                      <span className={`text-xs font-medium ${p.active !== false ? "text-zinc-300" : "text-ink"}`}>Inactive</span>
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      {canEditProduct && (
                        <button onClick={() => openEdit(p)} className="nexora-btn nexora-btn-ghost py-1 px-2">
                          <Edit2 size={13} />
                        </button>
                      )}
                      {canDeleteProduct && (
                        <button onClick={() => setDeleteId(p.id)} className="nexora-btn nexora-btn-ghost py-1 px-2 text-red-500">
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Pagination page={page} totalPages={totalPages} totalItems={filtered.length} pageSize={PAGE_SIZE} onPageChange={setPage} />

      {/* Product Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl w-full max-w-lg lg:max-w-4xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-100">
              <h2 className="font-prata text-lg text-ink">{editingProduct ? "Edit Product" : "Add Product"}</h2>
              <button disabled={saving} onClick={() => setShowModal(false)} className="text-zinc-400 hover:text-ink transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
                <X size={18} />
              </button>
            </div>
            <form onSubmit={handleSubmit} className="px-6 py-5 space-y-6">
              <section>
              <h3 className="text-sm font-medium text-ink mb-3">Product Details</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-x-3 gap-y-4">
              <div className="sm:col-span-2">
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Product Name</label>
                <input className="nexora-input" required value={form.name} onChange={e => setForm({...form, name: e.target.value})} />
              </div>
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Brand</label>
                <SearchableSelect
                  required
                  options={brands.map(b => ({ id: b.id, label: b.name }))}
                  value={form.brandId}
                  onChange={id => setForm({...form, brandId: id})}
                  placeholder="Select brand"
                  searchPlaceholder="Search brands…"
                  emptyText="No matching brands"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">SKU</label>
                <input className="nexora-input" required value={form.sku} onChange={e => setForm({...form, sku: e.target.value})} />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Barcode <span className="normal-case tracking-normal text-zinc-400">(optional)</span></label>
                <input className="nexora-input" value={form.barcode} placeholder="Scan or type the product barcode" onChange={e => setForm({...form, barcode: e.target.value})} />
              </div>
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Main Category</label>
                <SearchableSelect
                  required
                  options={mainCats.map(c => ({ id: c.id, label: c.name }))}
                  value={form.mainCategoryId}
                  onChange={id => setForm({...form, mainCategoryId: id, subCategoryId: id === form.mainCategoryId ? form.subCategoryId : ""})}
                  placeholder="Select"
                  searchPlaceholder="Search categories…"
                  emptyText="No matching categories"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Sub Category <span className="normal-case tracking-normal text-zinc-400">(optional)</span></label>
                <SearchableSelect
                  options={[
                    ...(form.subCategoryId ? [{ id: "", label: "— None —" }] : []),
                    ...filteredSubCats.map(c => ({ id: c.id, label: c.name })),
                  ]}
                  value={form.subCategoryId}
                  onChange={id => setForm({...form, subCategoryId: id})}
                  placeholder="Select"
                  searchPlaceholder="Search subcategories…"
                  emptyText={form.mainCategoryId ? "No matching subcategories" : "Select a main category first"}
                />
              </div>
              </div>
              </section>

              <section className="pt-5 border-t border-zinc-100">
              <h3 className="text-sm font-medium text-ink mb-3">Pricing &amp; Stock</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex gap-x-3 gap-y-4 lg:[&>div]:flex-1 [&>div]:min-w-0">
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Selling Price (Rs.)</label>
                <input type="number" className="nexora-input" required value={form.sellingPrice} onChange={e => setForm({...form, sellingPrice: e.target.value})} />
              </div>
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5 whitespace-nowrap truncate" title="Optional — lowest price this can be sold for at POS after discounts">Min. Price (Rs.)</label>
                <input
                  type="number"
                  className="nexora-input"
                  min={0}
                  max={form.sellingPrice || undefined}
                  value={form.minSellingPrice ?? ""}
                  onChange={e => setForm({...form, minSellingPrice: e.target.value})}
                  placeholder="Optional"
                  title="Lowest price this can be sold for at POS after discounts"
                />
              </div>
              {!editingProduct && !form.trackSerial && (
                <div>
                  <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Cost Price (Rs.)</label>
                  <input type="number" className="nexora-input" required={initialTotal > 0} value={form.costPrice} onChange={e => setForm({...form, costPrice: e.target.value})} placeholder="Per unit" />
                </div>
              )}
              {(form.trackSerial || editingProduct) && (
                <div>
                  <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Initial Stock</label>
                  <div
                    className="nexora-input flex items-center text-zinc-400 text-sm whitespace-nowrap overflow-hidden"
                    title={editingProduct ? "Change via batches / Stock Out" : "Add via batches"}
                  >
                    <span className="truncate">
                      {editingProduct
                        ? `${editingProduct.totalStock} units — change via batches / Stock Out`
                        : "0 — add via batches"}
                    </span>
                  </div>
                </div>
              )}
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Low Stock Alert</label>
                <input type="number" className="nexora-input" value={form.lowStockAlert} onChange={e => setForm({...form, lowStockAlert: e.target.value})} />
              </div>
              <div>
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Warranty (months)</label>
                <input type="number" className="nexora-input" value={form.warrantyMonths} onChange={e => setForm({...form, warrantyMonths: e.target.value})} />
              </div>
              </div>
              {!editingProduct && !form.trackSerial && (
                <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-x-3 gap-y-4">
                  <div>
                    <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Stock Location</label>
                    <div className="grid grid-cols-3 rounded-lg border border-zinc-200 p-0.5 bg-zinc-50">
                      {([
                        ["stores", "Stores"],
                        ["showroom", "Showroom"],
                        ["both", "Both"],
                      ] as const).map(([value, label]) => (
                        <button
                          key={value}
                          type="button"
                          onClick={() => setForm({ ...form, stockLocation: value })}
                          className={`py-2 text-sm rounded-md transition-colors ${stockLocation === value ? "bg-[#e30613] text-white font-medium shadow-sm" : "text-zinc-500 hover:text-ink"}`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">
                      {stockLocation === "showroom" ? "Showroom Qty" : "Stores Qty"}
                    </label>
                    <input type="number" min="0" className="nexora-input" value={form.totalStock} onChange={e => setForm({...form, totalStock: e.target.value})} />
                  </div>
                  {stockLocation === "both" && (
                    <div>
                      <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Showroom Qty</label>
                      <input type="number" min="0" className="nexora-input" value={form.showroomQty} onChange={e => setForm({...form, showroomQty: e.target.value})} />
                    </div>
                  )}
                  {initialTotal > 0 && (
                    <p className="sm:col-span-3 text-xs text-zinc-400 -mt-2">
                      Initial stock: {initialTotal} units
                      {" "}(Stores: {initialQtys.storesQty} · Showroom: {initialQtys.showroomQty})
                    </p>
                  )}
                </div>
              )}
              <label className="mt-4 flex items-start gap-2.5 p-3 rounded-lg border border-zinc-200 bg-zinc-50/60 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={form.trackSerial}
                  onChange={e => setForm({...form, trackSerial: e.target.checked})}
                />
                <span>
                  <span className="block text-sm font-medium text-ink">Track Serial Numbers</span>
                  <span className="block text-xs text-zinc-400 mt-0.5">For items like laptops or phones — each unit is stocked in with its own serial, sold individually, and gets its own warranty record.</span>
                </span>
              </label>
              </section>

              <section className="pt-5 border-t border-zinc-100">
                <label className="block text-xs text-zinc-500 uppercase tracking-wider mb-1.5">Description <span className="normal-case tracking-normal text-zinc-400">(optional)</span></label>
                <textarea className="nexora-input resize-none" rows={2} value={form.description} onChange={e => setForm({...form, description: e.target.value})} />
              </section>

              <div className="flex gap-3 pt-5 border-t border-zinc-100 sm:justify-end">
                <button type="button" disabled={saving} onClick={() => setShowModal(false)} className="nexora-btn nexora-btn-outline justify-center sm:min-w-[120px] disabled:opacity-60 disabled:cursor-not-allowed">Cancel</button>
                <button type="submit" disabled={saving} className="nexora-btn nexora-btn-primary flex-1 sm:flex-none justify-center sm:min-w-[160px] disabled:opacity-60 disabled:cursor-not-allowed">
                  {saving ? "Saving…" : editingProduct ? "Update" : "Add Product"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Batch Modal */}
      {showBatchModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl w-full max-w-md lg:max-w-5xl max-h-[90vh] lg:h-[85vh] flex flex-col">
            <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-100 shrink-0">
              <h2 className="font-prata text-lg text-ink">Stock Batches</h2>
              <button onClick={() => { setShowBatchModal(null); setEditingBatchId(null); setBatchError(""); setManageSerialsBatch(null); setEditingBatchUnits([]); setUnitActionError(""); }} className="text-zinc-400 hover:text-ink">
                <X size={18} />
              </button>
            </div>
            <div className="px-6 py-4 overflow-y-auto flex-1 min-h-0 lg:py-0 lg:overflow-hidden lg:grid lg:grid-cols-[1fr_380px] lg:grid-rows-[minmax(0,1fr)] lg:gap-6">
              {/* Existing batches */}
              <div className="lg:min-w-0 lg:min-h-0 lg:overflow-y-auto lg:py-4 lg:pr-1">
              {batches.length === 0 ? (
                <p className="text-sm text-zinc-400 mb-4 lg:mb-0">No batches yet</p>
              ) : (
                <div className="space-y-2 mb-4 max-h-72 overflow-y-auto lg:mb-0 lg:max-h-none lg:overflow-visible">
                  {batches.map((b, i) =>
                    editingBatchId === b.id ? (
                      <form key={b.id} onSubmit={handleUpdateBatch} className="p-3 bg-zinc-50 rounded-lg space-y-2">
                        <p className="text-sm font-medium text-ink">Editing Batch {i + 1}</p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <div>
                            <label className="block text-xs text-zinc-500 mb-1">Cost Price (Rs.)</label>
                            <input type="number" required className="nexora-input" value={editBatchForm.costPrice} onChange={e => setEditBatchForm({ ...editBatchForm, costPrice: e.target.value })} />
                          </div>
                          <div>
                            <label className="block text-xs text-zinc-500 mb-1">Selling Price (Rs.)</label>
                            <input type="number" className="nexora-input" value={editBatchForm.sellingPrice} onChange={e => setEditBatchForm({ ...editBatchForm, sellingPrice: e.target.value })} placeholder="Use product price" />
                          </div>
                          {batchModalProduct?.trackSerial ? (
                            <div className="col-span-2">
                              <label className="block text-xs text-zinc-500 mb-1">Units</label>
                              <div className="nexora-input flex items-center text-zinc-400 text-sm">
                                {editBatchForm.remainingQty} / {editBatchForm.totalQty} — managed via serial numbers below
                              </div>
                            </div>
                          ) : (
                            <>
                              <div>
                                <label className="block text-xs text-zinc-500 mb-1">Total Qty</label>
                                <input type="number" required className="nexora-input" value={editBatchForm.totalQty} onChange={e => setEditBatchForm({ ...editBatchForm, totalQty: e.target.value })} />
                              </div>
                              <div>
                                <label className="block text-xs text-zinc-500 mb-1">Remaining Qty</label>
                                <input type="number" required className="nexora-input" value={editBatchForm.remainingQty} onChange={e => setEditBatchForm({ ...editBatchForm, remainingQty: e.target.value })} />
                              </div>
                            </>
                          )}
                        </div>
                        <input className="nexora-input" placeholder="Note (optional)" value={editBatchForm.note} onChange={e => setEditBatchForm({ ...editBatchForm, note: e.target.value })} />
                        {batchEditError && <p className="text-xs text-red-500">{batchEditError}</p>}
                        <div className="flex gap-2">
                          <button type="submit" disabled={savingBatchEdit} className="nexora-btn nexora-btn-primary flex-1 justify-center text-xs py-1.5 disabled:opacity-60 disabled:cursor-not-allowed">
                            {savingBatchEdit ? "Saving…" : "Save"}
                          </button>
                          <button type="button" disabled={savingBatchEdit} onClick={() => setEditingBatchId(null)} className="nexora-btn nexora-btn-outline text-xs py-1.5">Cancel</button>
                        </div>
                      </form>
                    ) : (
                      <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-zinc-50 rounded-lg">
                        <div>
                          <p className="text-sm font-medium text-ink flex items-center gap-1.5">
                            Batch {i + 1}
                            <span className={`badge text-[10px] ${(b.location ?? "stores") === "showroom" ? "badge-success" : b.location === "damaged" ? "badge-danger" : "badge-default"}`}>
                              {(b.location ?? "stores") === "showroom" ? "Showroom" : b.location === "damaged" ? "Damaged" : "Stores"}
                            </span>
                          </p>
                          <p className="text-xs text-zinc-400">
                            Cost: Rs. {b.costPrice?.toLocaleString()}
                            {b.sellingPrice != null && <> · Sells: Rs. {b.sellingPrice.toLocaleString()}</>}
                          </p>
                          {b.note && <p className="text-xs text-zinc-400">{b.note}</p>}
                        </div>
                        <div className="flex items-center gap-3 ml-auto">
                          <div className="text-right">
                            <p className="text-sm font-medium">{b.remainingQty} / {b.totalQty} units</p>
                            <span className={`badge ${b.status === "active" ? "badge-success" : b.status === "voided" ? "badge-danger" : "badge-default"}`}>{b.status === "voided" ? "removed from GRN" : b.status}</span>
                          </div>
                          {/* A voided batch was removed from its GRN (stock + supplier already reversed) — editing it here would put stock back without the GRN. */}
                          {batchModalProduct?.trackSerial && b.status !== "voided" && (
                            <button onClick={() => openManageSerials(b)} className="nexora-btn nexora-btn-ghost p-1.5" title="Manage serial numbers"><Hash size={12} /></button>
                          )}
                          {canEditBatch && b.status !== "voided" && (
                            <button onClick={() => openEditBatch(b)} className="nexora-btn nexora-btn-ghost p-1.5" title="Edit price"><Edit2 size={12} /></button>
                          )}
                        </div>
                      </div>
                    )
                  )}
                </div>
              )}
              </div>

              {/* Add new batch */}
              <div className="border-t border-zinc-100 pt-4 lg:border-t-0 lg:py-4 lg:border-l lg:pl-6 lg:pr-1 lg:min-h-0 lg:overflow-y-auto">
                <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Add New Batch</p>
                <p className="text-xs text-zinc-400 mb-3">Goes to Stores Stock — use Stock Transfer to move it to Showroom.</p>
                <form onSubmit={handleAddBatch} className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-zinc-500 mb-1">Cost Price (Rs.)</label>
                      <input type="number" required className="nexora-input" value={batchForm.costPrice} onChange={e => setBatchForm({...batchForm, costPrice: e.target.value})} placeholder="e.g. 2000" />
                    </div>
                    <div>
                      <label className="block text-xs text-zinc-500 mb-1">Selling Price (Rs.)</label>
                      <input type="number" className="nexora-input" value={batchForm.sellingPrice} onChange={e => setBatchForm({...batchForm, sellingPrice: e.target.value})} placeholder="Use product price" />
                    </div>
                    {!batchModalProduct?.trackSerial && (
                      <div>
                        <label className="block text-xs text-zinc-500 mb-1">Quantity</label>
                        <input type="number" required className="nexora-input" value={batchForm.qty} onChange={e => setBatchForm({...batchForm, qty: e.target.value})} placeholder="e.g. 50" />
                      </div>
                    )}
                  </div>
                  {batchModalProduct?.trackSerial && (
                    <div>
                      <label className="block text-xs text-zinc-500 mb-1">
                        Serial Numbers (one per line) — {batchForm.serials.split("\n").map(s => s.trim()).filter(Boolean).length} units
                      </label>
                      <textarea
                        className="nexora-input resize-none font-mono text-xs"
                        rows={5}
                        required
                        value={batchForm.serials}
                        onChange={e => setBatchForm({...batchForm, serials: e.target.value})}
                        placeholder={"e.g.\nSN-0001\nSN-0002\nSN-0003"}
                      />
                    </div>
                  )}
                  {batchError && <p className="text-xs text-red-500">{batchError}</p>}
                  <input className="nexora-input" placeholder="Note (optional)" value={batchForm.note} onChange={e => setBatchForm({...batchForm, note: e.target.value})} />
                  <button type="submit" disabled={addingBatch} className="nexora-btn nexora-btn-primary w-full justify-center disabled:opacity-60 disabled:cursor-not-allowed">
                    <Plus size={14} /> {addingBatch ? "Adding…" : "Add Batch"}
                  </button>
                </form>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Manage Serials Modal */}
      {manageSerialsBatch && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-xl w-full max-w-sm max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-100 shrink-0">
              <div>
                <h2 className="font-prata text-lg text-ink">Serial Numbers</h2>
                <p className="text-xs text-zinc-400">{editingBatchUnits.length} units in this batch</p>
              </div>
              <button onClick={() => { setManageSerialsBatch(null); setEditingBatchUnits([]); setUnitActionError(""); }} className="text-zinc-400 hover:text-ink">
                <X size={18} />
              </button>
            </div>
            <div className="px-5 py-4 overflow-y-auto flex-1 min-h-0 space-y-3">
              <div className="space-y-1.5">
                {editingBatchUnits.length === 0 ? (
                  <p className="text-xs text-zinc-400 text-center py-3">No serials yet</p>
                ) : (
                  editingBatchUnits.map(u => (
                    <div key={u.id} className="flex items-center gap-2">
                      {u.status === "sold" ? (
                        <>
                          <span className="nexora-input flex-1 text-zinc-400 font-mono text-xs py-1.5">{u.serialNumber}</span>
                          <span className="badge badge-default text-xs shrink-0">sold</span>
                        </>
                      ) : (
                        <>
                          <input
                            className="nexora-input flex-1 font-mono text-xs py-1.5"
                            defaultValue={u.serialNumber}
                            onBlur={e => e.target.value.trim() !== u.serialNumber && handleSaveUnitSerial(u.id, e.target.value)}
                          />
                          {canDeleteUnit && (
                            <button type="button" onClick={() => handleDeleteUnit(u.id, manageSerialsBatch.id, u.serialNumber)} className="text-zinc-300 hover:text-red-500 shrink-0">
                              <Trash2 size={13} />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>
              <div className="border-t border-zinc-100 pt-3 space-y-2">
                <p className="text-xs text-zinc-500 uppercase tracking-wider">Add More Serials</p>
                <textarea
                  className="nexora-input resize-none font-mono text-xs"
                  rows={3}
                  placeholder={"One per line…"}
                  value={newSerialsForBatch}
                  onChange={e => setNewSerialsForBatch(e.target.value)}
                />
                {unitActionError && <p className="text-xs text-red-500">{unitActionError}</p>}
                <button type="button" disabled={addingSerials} onClick={() => handleAddSerialsToBatch(manageSerialsBatch.id)} className="nexora-btn nexora-btn-outline w-full justify-center text-xs py-1.5 disabled:opacity-60 disabled:cursor-not-allowed">
                  <Plus size={12} /> {addingSerials ? "Adding…" : "Add Serials"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!deleteId}
        title="Delete product?"
        message="This product and its batch history will be permanently removed. This action cannot be undone."
        loading={deleting}
        onConfirm={handleDelete}
        onCancel={() => setDeleteId(null)}
      />

      <ConfirmDialog
        open={!!deleteUnitTarget}
        title="Remove this unit?"
        message={deleteUnitTarget ? `Serial "${deleteUnitTarget.serialNumber}" will be removed from stock. This can't be undone.` : ""}
        loading={deletingUnit}
        onConfirm={confirmDeleteUnit}
        onCancel={() => setDeleteUnitTarget(null)}
      />
    </div>
  );
}
