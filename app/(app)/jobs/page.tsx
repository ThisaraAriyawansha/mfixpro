"use client";
import { useEffect, useMemo, useState, useRef } from "react";
import type { QueryDocumentSnapshot } from "firebase/firestore";
import {
  getTechnicians, getJobsPage, countJobs, searchJobs, getJob, createJob, updateJobStatus, getAllJobsWithHistory, adminUpdateJob,
  deleteJob, getNextJobNo, getShopSettings, type JobFilters,
} from "@/lib/firestore";
import { flushSync } from "react-dom";
import { useCustomerSearch } from "@/hooks/useCustomerSearch";
import type { Customer, JobStatus, JobServiceItem, JobDevicePart, UserProfile, ShopSettings } from "@/types";
import { jobServicesTotal, formatJobEstimate } from "@/types";
import {
  Search, Printer, Eye, X, Plus, Wrench, Download, FileDown, FileText, Pencil, RotateCcw, Trash2,
} from "lucide-react";
import JobPrint from "@/components/pos/JobPrint";
import JobReportPrint from "@/components/pos/JobReportPrint";
import JobsReportPrint from "@/components/pos/JobsReportPrint";
import { useReactToPrint } from "react-to-print";
import Pagination from "@/components/ui/Pagination";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useAuth } from "@/hooks/useAuth";
import { downloadElementAsPdf } from "@/lib/pdf";
import AccessRestricted from "@/components/ui/AccessRestricted";

interface EmailPrompt {
  jobId: string;
  email: string;
  jobNo: string;
  note: string;
  isNew: boolean;
}

const PAGE_SIZE = 10;
// Temporarily hide the "Detailed Report PDF" button in the job view modal
const SHOW_DETAILED_REPORT_BTN = false;

const DEVICE_TYPES = ["Desktop", "Laptop", "Printer", "Monitor", "CCTV", "Other"];
const ACCESSORY_OPTIONS = ["Charger", "Power Cable", "Battery", "Adapter", "Bag", "Mouse", "Keyboard", "HDD/SSD"];
const CONDITION_OPTIONS = ["Good", "Scratches", "Cracked", "Broken Hinges", "Liquid Damage", "Missing Parts"];

// Quick-add suggestions for the Device Parts list, per device type. Staff can
// still type any part name via "Add Part".
const PART_SUGGESTIONS: Record<string, string[]> = {
  Laptop: ["RAM", "SSD", "HDD", "Battery", "WiFi Card", "Keyboard", "Display"],
  Desktop: ["RAM", "SSD", "HDD", "Processor", "Motherboard", "GPU", "Power Supply", "WiFi Card"],
  Printer: ["Cartridge", "Toner", "Drum Unit", "Power Cable"],
  Monitor: ["Power Adapter", "Stand", "Cable"],
  CCTV: ["HDD", "DVR/NVR", "Camera", "Power Adapter"],
  Other: [],
};

const STATUS_LABEL: Record<JobStatus, string> = {
  pending: "Job Pending",
  ongoing: "Ongoing Job",
  done: "Job Done",
  ready: "Job Ready",
  delivered: "Delivered",
  unrepairable: "Can't Repair",
};

const STATUS_BADGE: Record<JobStatus, string> = {
  pending: "badge-warning",
  ongoing: "badge-default",
  done: "badge-success",
  ready: "badge-success",
  delivered: "badge-info",
  unrepairable: "badge-danger",
};

const STATUS_DOT: Record<JobStatus, string> = {
  pending: "bg-amber-400",
  ongoing: "bg-zinc-400",
  done: "bg-green-500",
  ready: "bg-emerald-600",
  delivered: "bg-blue-500",
  unrepairable: "bg-red-500",
};

function emptyForm() {
  return {
    customerId: null as string | null,
    customerName: "",
    customerCompany: "",
    customerAddress: "",
    customerCity: "",
    customerPhone: "",
    customerPhone2: "",
    customerEmail: "",
    deviceType: "Laptop",
    deviceTypeOther: "",
    brand: "",
    model: "",
    serialNo: "",
    color: "",
    parts: [] as JobDevicePart[],
    faultDescription: "",
    accessories: [] as string[],
    accessoriesOther: "",
    physicalCondition: [] as string[],
    specialNotes: "",
    assignedTechnicianId: null as string | null,
    assignedTechnicianName: "",
    services: [] as JobServiceItem[],
    estimatedCost: 0,
    estimatedCostMax: 0,
    advancePaid: 0,
    expectedDeliveryDate: "",
  };
}

// Upper end of the estimate to save: null unless it is above the lower end,
// so a single-price job stays exactly as jobs were saved before ranges.
function estimateMaxToSave(min: unknown, max: unknown): number | null {
  const lo = Number(min) || 0;
  const hi = Number(max) || 0;
  return hi > lo ? hi : null;
}

// "Rs. 2,000 – 4,000" balance when a range is quoted, else a single figure.
function balanceLabel(min: unknown, max: unknown, advance: unknown): string {
  const adv = Number(advance) || 0;
  const lo = Math.max(0, (Number(min) || 0) - adv);
  const hiRaw = estimateMaxToSave(min, max);
  if (hiRaw == null) return `Rs. ${lo.toLocaleString()}`;
  return `Rs. ${lo.toLocaleString()} – ${Math.max(0, hiRaw - adv).toLocaleString()}`;
}

// Drops rows left without a part name and trims the rest before saving.
function cleanParts(parts: JobDevicePart[]): JobDevicePart[] {
  return parts
    .filter((p) => p.name.trim())
    .map((p) => ({ id: p.id, name: p.name.trim(), spec: (p.spec || "").trim(), serialNo: (p.serialNo || "").trim() }));
}

// Shared editor for the Device Parts list (RAM, SSD, HDD… with spec and
// serial) — used in both the New Job and Edit Job forms.
function DevicePartsEditor({
  parts,
  deviceType,
  setForm,
}: {
  parts: JobDevicePart[];
  deviceType: string;
  setForm: React.Dispatch<React.SetStateAction<any>>;
}) {
  const suggestions = PART_SUGGESTIONS[deviceType] || [];

  const addRow = (name = "") =>
    setForm((f: any) => ({
      ...f,
      parts: [...(f.parts || []), { id: crypto.randomUUID(), name, spec: "", serialNo: "" }],
    }));

  const updateRow = (id: string, patch: Partial<JobDevicePart>) =>
    setForm((f: any) => ({
      ...f,
      parts: (f.parts || []).map((p: JobDevicePart) => (p.id === id ? { ...p, ...patch } : p)),
    }));

  const removeRow = (id: string) =>
    setForm((f: any) => ({ ...f, parts: (f.parts || []).filter((p: JobDevicePart) => p.id !== id) }));

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <label className="text-xs text-zinc-500 uppercase tracking-wider">Device Parts</label>
        <button type="button" onClick={() => addRow()} className="nexora-btn nexora-btn-ghost py-1 px-2 text-xs">
          <Plus size={12} /> Add Part
        </button>
      </div>
      {suggestions.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-2">
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => addRow(s)}
              className="px-3 py-1 rounded-full text-xs border border-dashed border-zinc-300 text-zinc-600 hover:border-zinc-500 flex items-center gap-1"
            >
              <Plus size={10} /> {s}
            </button>
          ))}
        </div>
      )}
      {parts.length === 0 ? (
        <p className="text-xs text-zinc-400">No parts recorded — add RAM, SSD, HDD etc. with their serials for safekeeping.</p>
      ) : (
        <div className="space-y-2">
          {parts.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-2 bg-zinc-50 border border-zinc-100 rounded-lg p-2">
              <input
                className="nexora-input flex-1 min-w-[110px]"
                placeholder="Part, e.g. RAM"
                value={p.name}
                onChange={(e) => updateRow(p.id, { name: e.target.value })}
              />
              <input
                className="nexora-input flex-1 min-w-[130px]"
                placeholder="Spec, e.g. 8GB DDR4 Kingston"
                value={p.spec || ""}
                onChange={(e) => updateRow(p.id, { spec: e.target.value })}
              />
              <input
                className="nexora-input flex-1 min-w-[130px]"
                placeholder="Serial No."
                value={p.serialNo || ""}
                onChange={(e) => updateRow(p.id, { serialNo: e.target.value })}
              />
              <button type="button" onClick={() => removeRow(p.id)} className="text-zinc-400 hover:text-red-600 shrink-0">
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Shared editor for the Services & Charges line items — used in both the
// New Job and Edit Job forms, which each hold their own form state.
function ServiceLineItems({
  services,
  setForm,
}: {
  services: JobServiceItem[];
  setForm: React.Dispatch<React.SetStateAction<any>>;
}) {
  const total = jobServicesTotal(services);

  const addRow = () =>
    setForm((f: any) => ({
      ...f,
      services: [...(f.services || []), { id: crypto.randomUUID(), name: "", price: 0, chargeType: "paid", freeReason: "" }],
    }));

  const updateRow = (id: string, patch: Partial<JobServiceItem>) =>
    setForm((f: any) => ({
      ...f,
      services: (f.services || []).map((s: JobServiceItem) => (s.id === id ? { ...s, ...patch } : s)),
    }));

  const removeRow = (id: string) =>
    setForm((f: any) => ({ ...f, services: (f.services || []).filter((s: JobServiceItem) => s.id !== id) }));

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <label className="text-xs text-zinc-500 uppercase tracking-wider">Services & Charges</label>
        <button type="button" onClick={addRow} className="nexora-btn nexora-btn-ghost py-1 px-2 text-xs">
          <Plus size={12} /> Add Service
        </button>
      </div>
      {services.length === 0 ? (
        <p className="text-xs text-zinc-400">No services added yet — e.g. Replace SSD, Install OS.</p>
      ) : (
        <div className="space-y-2">
          {services.map((s) => (
            <div key={s.id} className="flex flex-wrap items-center gap-2 bg-zinc-50 border border-zinc-100 rounded-lg p-2">
              <input
                className="nexora-input flex-1 min-w-[140px]"
                placeholder="Service, e.g. Replace SSD"
                value={s.name}
                onChange={(e) => updateRow(s.id, { name: e.target.value })}
              />
              <input
                type="number"
                min={0}
                className="nexora-input w-24"
                placeholder="Price"
                value={s.price || ""}
                onChange={(e) => updateRow(s.id, { price: Number(e.target.value) || 0 })}
              />
              <select
                className="nexora-input w-auto"
                value={s.chargeType}
                onChange={(e) => {
                  const chargeType = e.target.value as JobServiceItem["chargeType"];
                  updateRow(s.id, { chargeType, freeReason: chargeType === "paid" ? "" : s.freeReason });
                }}
              >
                <option value="paid">Paid</option>
                <option value="free">Free</option>
              </select>
              {s.chargeType === "free" && (
                <input
                  className="nexora-input flex-1 min-w-[120px]"
                  placeholder="Reason (Warranty, Loyalty, Goodwill…)"
                  value={s.freeReason || ""}
                  onChange={(e) => updateRow(s.id, { freeReason: e.target.value })}
                />
              )}
              <button type="button" onClick={() => removeRow(s.id)} className="text-zinc-400 hover:text-red-600 shrink-0">
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      {services.length > 0 && (
        <div className="flex justify-between text-sm mt-2 pt-2 border-t border-zinc-100">
          <span className="text-zinc-500">Services Total (paid only)</span>
          <span className="font-medium">Rs. {total.toLocaleString()}</span>
        </div>
      )}
    </div>
  );
}

function toggleInList(list: string[], value: string) {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function formatDate(ts: any, opts?: Intl.DateTimeFormatOptions) {
  if (!ts) return "—";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleDateString("en-US", opts || { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

// Read-only label/value pair used in the job detail popup.
function DetailField({ label, value, className = "" }: { label: string; value?: React.ReactNode; className?: string }) {
  const empty = value === undefined || value === null || value === "";
  return (
    <div className={`min-w-0 ${className}`}>
      <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">{label}</p>
      <p className="text-sm font-medium break-words whitespace-pre-line">{empty ? "—" : value}</p>
    </div>
  );
}

function DetailSection({ title, children, className = "" }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`rounded-xl border border-zinc-200 bg-white p-4 sm:p-5 ${className}`}>
      <p className="text-xs font-semibold text-ink uppercase tracking-wider mb-4 pb-2 border-b border-zinc-100">{title}</p>
      {children}
    </div>
  );
}

function csvEscape(value: any) {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toDateInputValue(ts: any): string {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toISOString().slice(0, 10);
}

export default function JobsPage() {
  const { user, userDisplayName, can } = useAuth();
  const canView = can("jobs.view");
  const canAdminEdit = can("jobs.edit");
  const canDelete = can("jobs.delete");
  // Only the current page of jobs is held here — pages are fetched from
  // Firestore one at a time (see loadPage), not sliced out of the full list.
  const [jobs, setJobs] = useState<any[]>([]);
  const [totalJobs, setTotalJobs] = useState(0);
  const [loadError, setLoadError] = useState("");
  // cursorsRef.current[p] = last doc of page p, i.e. where page p+1 starts.
  const cursorsRef = useRef<(QueryDocumentSnapshot | null)[]>([null]);
  const loadReqRef = useRef(0);
  const [searchResults, setSearchResults] = useState<any[] | null>(null);
  const [searchingJobs, setSearchingJobs] = useState(false);
  const [technicians, setTechnicians] = useState<UserProfile[]>([]);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [exportingReport, setExportingReport] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState(emptyForm());
  const [customerSearch, setCustomerSearch] = useState("");
  // jobNo is prefilled with the auto number but editable; autoJobNo keeps the
  // preview so we know whether staff changed it.
  const [jobNo, setJobNo] = useState("");
  const [autoJobNo, setAutoJobNo] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const [viewJob, setViewJob] = useState<any>(null);
  const [newStatus, setNewStatus] = useState<JobStatus>("pending");
  const [statusNote, setStatusNote] = useState("");
  const [statusCost, setStatusCost] = useState("");
  const [statusUpdating, setStatusUpdating] = useState(false);
  const [statusError, setStatusError] = useState("");

  const [editingJob, setEditingJob] = useState(false);
  const [editJobForm, setEditJobForm] = useState(emptyForm());
  const [savingJobEdit, setSavingJobEdit] = useState(false);
  const [jobEditError, setJobEditError] = useState("");

  const [deleteTarget, setDeleteTarget] = useState<{ id: string; jobNo: string; customerName?: string } | null>(null);
  const [deletingJob, setDeletingJob] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const [emailPrompt, setEmailPrompt] = useState<EmailPrompt | null>(null);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailNotice, setEmailNotice] = useState("");

  const printRef = useRef<HTMLDivElement>(null);
  const handlePrint = useReactToPrint({ content: () => printRef.current });
  const [downloadingJob, setDownloadingJob] = useState(false);

  const handleDownloadJob = async () => {
    if (!printRef.current || downloadingJob) return;
    setDownloadingJob(true);
    try {
      await downloadElementAsPdf(printRef.current, `${viewJob?.jobNo || "job"}.pdf`);
    } finally {
      setDownloadingJob(false);
    }
  };

  // Detailed Job Report PDF — every field, services, payment summary and the
  // full status history. Rendered off-screen on demand, then captured.
  const reportRef = useRef<HTMLDivElement>(null);
  const [reportJob, setReportJob] = useState<any>(null);
  const [shopSettings, setShopSettings] = useState<ShopSettings>({ name: "M-Fixpro", phone: "", email: "", address: "" });
  const [downloadingReportId, setDownloadingReportId] = useState<string | null>(null);
  const [reportError, setReportError] = useState("");

  useEffect(() => {
    getShopSettings().then((s) => { if (s) setShopSettings(s); }).catch(() => {});
  }, []);

  const handleDownloadReport = async (jobId: string) => {
    if (downloadingReportId) return;
    setDownloadingReportId(jobId);
    setReportError("");
    try {
      // getJob also returns the statusHistory subcollection the report needs.
      const full: any = viewJob?.id === jobId && viewJob.statusHistory ? viewJob : await getJob(jobId);
      if (!full) throw new Error("Job not found");
      flushSync(() => setReportJob(full));
      const el = reportRef.current;
      if (!el) throw new Error("Report could not be prepared");
      // Make sure the logo is decoded before html2canvas captures the page.
      await Promise.all(Array.from(el.querySelectorAll("img")).map((img) => img.decode().catch(() => {})));
      await downloadElementAsPdf(el, `${full.jobNo || "job"}-report.pdf`);
    } catch (err: any) {
      console.error("Failed to generate job report:", err);
      setReportError(err?.message || "Failed to generate the job report");
    } finally {
      setDownloadingReportId(null);
      setReportJob(null);
    }
  };

  const filters = useMemo<JobFilters>(() => ({
    status: statusFilter === "all" ? undefined : (statusFilter as JobStatus),
    fromDate: fromDate ? new Date(`${fromDate}T00:00:00`) : undefined,
    toDate: toDate ? new Date(`${toDate}T23:59:59.999`) : undefined,
  }), [statusFilter, fromDate, toDate]);

  // Pages are only ever reached one step at a time (Prev/Next), so the
  // cursor for page p is always already known from loading page p-1.
  const loadPage = async (p: number, f: JobFilters = filters) => {
    const req = ++loadReqRef.current;
    setLoading(true);
    setLoadError("");
    try {
      const { rows, cursor } = await getJobsPage(f, PAGE_SIZE, cursorsRef.current[p - 1] ?? null);
      if (req !== loadReqRef.current) return;
      cursorsRef.current[p] = cursor;
      setJobs(rows);
    } catch (err: any) {
      if (req !== loadReqRef.current) return;
      console.error("Failed to load jobs:", err);
      setJobs([]);
      setLoadError(
        err?.code === "failed-precondition"
          ? "This filter needs a Firestore index. Open the browser console for the link to create it, or deploy firestore.indexes.json."
          : err?.message || "Failed to load jobs"
      );
    } finally {
      if (req === loadReqRef.current) setLoading(false);
    }
  };

  const refreshCount = (f: JobFilters = filters) =>
    countJobs(f).then(setTotalJobs).catch((err) => console.error("Failed to count jobs:", err));

  const reloadJobs = (f: JobFilters = filters) => {
    cursorsRef.current = [null];
    setPage(1);
    refreshCount(f);
    return loadPage(1, f);
  };

  // Refresh after an edit/status change: stay on the same page.
  const loadJobs = () => {
    refreshCount();
    if (search.trim().length >= 2) searchJobs(search.trim(), 30).then(setSearchResults).catch(() => {});
    return loadPage(page);
  };

  const goToPage = (p: number) => {
    setPage(p);
    loadPage(p);
  };

  const confirmSendEmail = async () => {
    if (!emailPrompt || !user) return;
    setSendingEmail(true);
    setEmailNotice("");
    try {
      const idToken = await user.getIdToken();
      const res = await fetch("/api/jobs/notify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idToken,
          jobId: emailPrompt.jobId,
          note: emailPrompt.note,
          isNew: emailPrompt.isNew,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send email");
      setEmailNotice(`Emailed ${emailPrompt.email}.`);
    } catch (err: any) {
      setEmailNotice(err?.message || "Failed to send email.");
    } finally {
      setSendingEmail(false);
      setEmailPrompt(null);
    }
  };

  useEffect(() => {
    getTechnicians().then(setTechnicians);
  }, []);

  // Runs on mount too — loads page 1 for the current filters.
  useEffect(() => {
    reloadJobs(filters);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  // Search queries Firestore directly (job no. / phone / name prefix), then
  // the status & date filters are applied to those few results.
  useEffect(() => {
    const t = search.trim();
    if (t.length < 2) {
      setSearchResults(null);
      setSearchingJobs(false);
      return;
    }
    let cancelled = false;
    setSearchingJobs(true);
    const timer = setTimeout(() => {
      searchJobs(t, 30)
        .then((r) => { if (!cancelled) setSearchResults(r); })
        .catch(() => { if (!cancelled) setSearchResults([]); })
        .finally(() => { if (!cancelled) setSearchingJobs(false); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [search]);

  const resetForm = () => {
    setForm(emptyForm());
    setCustomerSearch("");
    setSaveError("");
  };

  const openCreate = () => {
    resetForm();
    setJobNo("");
    setAutoJobNo("");
    setShowCreate(true);
    getNextJobNo()
      .then((next) => {
        setAutoJobNo(next);
        setJobNo((cur) => cur || next);
      })
      .catch(() => {});
  };

  const { results: filteredCustomers } = useCustomerSearch(customerSearch);

  const pickCustomer = (c: Customer) => {
    setForm((f) => ({
      ...f,
      customerId: c.id,
      customerName: c.name,
      customerPhone: c.phone || "",
      customerPhone2: c.phone2 || "",
      customerEmail: c.email || "",
      customerAddress: c.address || "",
    }));
    setCustomerSearch("");
  };

  const handleCreate = async () => {
    setSaveError("");
    if (!form.customerName.trim() || !form.customerPhone.trim()) {
      setSaveError("Customer name and mobile number are required.");
      return;
    }
    if (!form.faultDescription.trim()) {
      setSaveError("Please describe the fault / customer complaint.");
      return;
    }
    // Unchanged (or cleared) → let createJob claim the next number itself.
    const typedJobNo = jobNo.trim().toUpperCase();
    const customJobNo = typedJobNo && typedJobNo !== autoJobNo ? typedJobNo : undefined;
    setSaving(true);
    try {
      const result = await createJob({
        customerId: form.customerId,
        customerName: form.customerName.trim(),
        customerCompany: form.customerCompany.trim(),
        customerAddress: form.customerAddress.trim(),
        customerCity: form.customerCity.trim(),
        customerPhone: form.customerPhone.trim(),
        customerPhone2: form.customerPhone2.trim(),
        customerEmail: form.customerEmail.trim(),
        deviceType: form.deviceType,
        deviceTypeOther: form.deviceType === "Other" ? form.deviceTypeOther.trim() : "",
        brand: form.brand.trim(),
        model: form.model.trim(),
        serialNo: form.serialNo.trim(),
        color: form.color.trim(),
        parts: cleanParts(form.parts),
        faultDescription: form.faultDescription.trim(),
        accessories: form.accessories,
        accessoriesOther: form.accessoriesOther.trim(),
        physicalCondition: form.physicalCondition,
        specialNotes: form.specialNotes.trim(),
        receivedById: user?.uid || "",
        receivedByName: userDisplayName || user?.email || "Staff",
        assignedTechnicianId: form.assignedTechnicianId,
        assignedTechnicianName: form.assignedTechnicianName,
        services: form.services,
        estimatedCost: Number(form.estimatedCost) || 0,
        estimatedCostMax: estimateMaxToSave(form.estimatedCost, form.estimatedCostMax),
        advancePaid: Number(form.advancePaid) || 0,
        expectedDeliveryDate: form.expectedDeliveryDate ? new Date(`${form.expectedDeliveryDate}T00:00:00`) : null,
      }, customJobNo);
      await reloadJobs();
      setShowCreate(false);
      const full = await getJob(result.jobId);
      setViewJob(full);
      const email = form.customerEmail.trim();
      if (email) {
        setEmailNotice("");
        setEmailPrompt({
          jobId: result.jobId,
          email,
          jobNo: result.jobNo,
          note: "",
          isNew: true,
        });
      }
    } catch (err: any) {
      setSaveError(err?.message || "Failed to save the job note");
    } finally {
      setSaving(false);
    }
  };

  const openJob = async (id: string) => {
    const full = await getJob(id);
    setViewJob(full);
    // "done" is retired — older jobs still carrying it are shown as "ready".
    const currentStatus = (full as any)?.status;
    setNewStatus(currentStatus === "done" ? "ready" : currentStatus || "pending");
    setStatusNote("");
    setStatusCost(full && (full as any).repairCost != null ? String((full as any).repairCost) : "");
    setStatusError("");
  };

  const closeJob = () => setViewJob(null);

  const openEditJob = () => {
    if (!viewJob) return;
    setEditJobForm({
      customerId: viewJob.customerId ?? null,
      customerName: viewJob.customerName || "",
      customerCompany: viewJob.customerCompany || "",
      customerAddress: viewJob.customerAddress || "",
      customerCity: viewJob.customerCity || "",
      customerPhone: viewJob.customerPhone || "",
      customerPhone2: viewJob.customerPhone2 || "",
      customerEmail: viewJob.customerEmail || "",
      deviceType: viewJob.deviceType || "Laptop",
      deviceTypeOther: viewJob.deviceTypeOther || "",
      brand: viewJob.brand || "",
      model: viewJob.model || "",
      serialNo: viewJob.serialNo || "",
      color: viewJob.color || "",
      parts: viewJob.parts || [],
      faultDescription: viewJob.faultDescription || "",
      accessories: viewJob.accessories || [],
      accessoriesOther: viewJob.accessoriesOther || "",
      physicalCondition: viewJob.physicalCondition || [],
      specialNotes: viewJob.specialNotes || "",
      assignedTechnicianId: viewJob.assignedTechnicianId ?? null,
      assignedTechnicianName: viewJob.assignedTechnicianName || "",
      services: viewJob.services || [],
      estimatedCost: viewJob.estimatedCost || 0,
      estimatedCostMax: viewJob.estimatedCostMax || 0,
      advancePaid: viewJob.advancePaid || 0,
      expectedDeliveryDate: toDateInputValue(viewJob.expectedDeliveryDate),
    });
    setJobEditError("");
    setEditingJob(true);
  };

  const handleSaveJobEdit = async () => {
    if (!viewJob) return;
    setSavingJobEdit(true);
    setJobEditError("");
    try {
      await adminUpdateJob(
        viewJob.id,
        {
          customerName: editJobForm.customerName,
          customerCompany: editJobForm.customerCompany,
          customerAddress: editJobForm.customerAddress,
          customerCity: editJobForm.customerCity,
          customerPhone: editJobForm.customerPhone,
          customerPhone2: editJobForm.customerPhone2.trim(),
          customerEmail: editJobForm.customerEmail,
          deviceType: editJobForm.deviceType,
          deviceTypeOther: editJobForm.deviceTypeOther,
          brand: editJobForm.brand,
          model: editJobForm.model,
          serialNo: editJobForm.serialNo,
          color: editJobForm.color,
          parts: cleanParts(editJobForm.parts),
          faultDescription: editJobForm.faultDescription,
          accessories: editJobForm.accessories,
          accessoriesOther: editJobForm.accessoriesOther,
          physicalCondition: editJobForm.physicalCondition,
          specialNotes: editJobForm.specialNotes,
          assignedTechnicianId: editJobForm.assignedTechnicianId,
          assignedTechnicianName: editJobForm.assignedTechnicianName,
          services: editJobForm.services,
          estimatedCost: Number(editJobForm.estimatedCost) || 0,
          estimatedCostMax: estimateMaxToSave(editJobForm.estimatedCost, editJobForm.estimatedCostMax),
          advancePaid: Number(editJobForm.advancePaid) || 0,
          expectedDeliveryDate: editJobForm.expectedDeliveryDate ? new Date(`${editJobForm.expectedDeliveryDate}T00:00:00`) : null,
        },
        { uid: user!.uid, name: userDisplayName || user?.email || "Admin" }
      );
      await loadJobs();
      const refreshed = await getJob(viewJob.id);
      setViewJob(refreshed);
      setEditingJob(false);
    } catch (err: any) {
      setJobEditError(err?.message || "Failed to save changes");
    } finally {
      setSavingJobEdit(false);
    }
  };

  const handleDeleteJob = async () => {
    if (!deleteTarget || !user) return;
    setDeletingJob(true);
    setDeleteError("");
    try {
      await deleteJob(deleteTarget.id, { uid: user.uid, name: userDisplayName || user.email || "Staff" });
      if (viewJob?.id === deleteTarget.id) setViewJob(null);
      setSearchResults((r) => (r ? r.filter((j) => j.id !== deleteTarget.id) : r));
      setDeleteTarget(null);
      await loadJobs();
    } catch (err: any) {
      setDeleteError(err?.message || "Failed to delete the job");
    } finally {
      setDeletingJob(false);
    }
  };

  const handleUpdateStatus = async () => {
    if (!viewJob) return;
    setStatusUpdating(true);
    setStatusError("");
    try {
      const note = statusNote.trim();
      const repairCost = statusCost.trim() === "" ? undefined : Number(statusCost);
      await updateJobStatus(
        viewJob.id,
        { status: newStatus, note, repairCost },
        { uid: user!.uid, name: userDisplayName || user?.email || "Staff" }
      );
      await loadJobs();
      const refreshed = await getJob(viewJob.id);
      setViewJob(refreshed);
      setStatusNote("");
      const email = (refreshed as any)?.customerEmail?.trim();
      if (email) {
        setEmailNotice("");
        setEmailPrompt({
          jobId: viewJob.id,
          email,
          jobNo: (refreshed as any).jobNo,
          note,
          isNew: false,
        });
      }
    } catch (err: any) {
      setStatusError(err?.message || "Failed to update job status");
    } finally {
      setStatusUpdating(false);
    }
  };

  const searching = searchResults !== null || searchingJobs;
  const filteredSearchResults = (searchResults ?? []).filter((j) => {
    if (filters.status && j.status !== filters.status) return false;
    const created = j.createdAt?.toDate ? j.createdAt.toDate() : new Date(j.createdAt);
    if (filters.fromDate && created < filters.fromDate) return false;
    if (filters.toDate && created > filters.toDate) return false;
    return true;
  });
  const paginated = searching ? filteredSearchResults : jobs;
  const totalPages = Math.max(1, Math.ceil(totalJobs / PAGE_SIZE));
  const hasFilters = statusFilter !== "all" || !!fromDate || !!toDate;

  const handleExportReport = async () => {
    setExportingReport(true);
    try {
      // Date/status filters are applied in the Firestore query itself, so the
      // report only reads the jobs in range (plus their history).
      const inRange = await getAllJobsWithHistory(filters);

      const header = [
        "Job No", "Received Date", "Customer", "Phone", "Device", "Current Status",
        "Estimated Cost", "Repair Cost", "Activity Date", "Activity Status", "Activity Note", "Updated By",
      ];
      const rows: string[] = [header.join(",")];

      for (const job of inRange) {
        const device = job.deviceType === "Other" ? job.deviceTypeOther : job.deviceType;
        const history = job.statusHistory?.length ? job.statusHistory : [{}];
        for (const entry of history) {
          rows.push([
            csvEscape(job.jobNo),
            csvEscape(formatDate(job.createdAt)),
            csvEscape(job.customerName),
            csvEscape([job.customerPhone, job.customerPhone2].filter(Boolean).join(" / ")),
            csvEscape(device),
            csvEscape(STATUS_LABEL[job.status as JobStatus] ?? job.status),
            csvEscape(formatJobEstimate(job).replace(/^Rs\. /, "")),
            csvEscape(job.repairCost ?? ""),
            csvEscape(entry.createdAt ? formatDate(entry.createdAt) : ""),
            csvEscape(entry.status ? STATUS_LABEL[entry.status as JobStatus] ?? entry.status : ""),
            csvEscape(entry.note ?? ""),
            csvEscape(entry.updatedByName ?? ""),
          ].join(","));
        }
      }

      const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const suffix = fromDate || toDate ? `_${fromDate || "start"}_to_${toDate || "now"}` : "";
      a.href = url;
      a.download = `jobs_report${suffix}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setExportingReport(false);
    }
  };

  // PDF version of the report above — same filters, one row per job.
  const listReportRef = useRef<HTMLDivElement>(null);
  const [listReport, setListReport] = useState<{ jobs: any[]; periodLabel: string; statusLabel: string } | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);

  const handleExportPdf = async () => {
    if (exportingPdf) return;
    setExportingPdf(true);
    setReportError("");
    try {
      const inRange = await getAllJobsWithHistory(filters);
      const fmt = (v: string) => new Date(`${v}T00:00:00`).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" });
      const periodLabel = fromDate || toDate ? `${fromDate ? fmt(fromDate) : "Start"} – ${toDate ? fmt(toDate) : "Today"}` : "All dates";
      const statusLabel = statusFilter === "all" ? "All statuses" : STATUS_LABEL[statusFilter as JobStatus] ?? statusFilter;
      flushSync(() => setListReport({ jobs: inRange, periodLabel, statusLabel }));
      const el = listReportRef.current;
      if (!el) throw new Error("Report could not be prepared");
      await Promise.all(Array.from(el.querySelectorAll("img")).map((img) => img.decode().catch(() => {})));
      const suffix = fromDate || toDate ? `_${fromDate || "start"}_to_${toDate || "now"}` : "";
      await downloadElementAsPdf(el, `jobs_report${suffix}.pdf`, { orientation: "landscape" });
    } catch (err: any) {
      console.error("Failed to export jobs PDF:", err);
      setReportError(err?.message || "Failed to export the jobs PDF");
    } finally {
      setListReport(null);
      setExportingPdf(false);
    }
  };

  if (!canView) return <AccessRestricted message="You don't have permission to view Jobs." />;

  return (
    <div className="p-4 sm:p-8">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 mb-6">
        <div>
          <h1 className="font-prata text-2xl text-ink">Jobs</h1>
          <p className="text-zinc-500 text-sm mt-1">
            {totalJobs} {hasFilters ? "matching" : "total"} job notes
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={handleExportReport} disabled={exportingReport} className="nexora-btn nexora-btn-outline text-sm">
            <FileDown size={14} /> {exportingReport ? "Preparing…" : "Export CSV"}
          </button>
          <button onClick={handleExportPdf} disabled={exportingPdf} className="nexora-btn nexora-btn-outline text-sm disabled:opacity-50">
            <FileText size={14} /> {exportingPdf ? "Preparing PDF…" : "Export PDF"}
          </button>
          <button onClick={openCreate} className="nexora-btn nexora-btn-primary text-sm">
            <Plus size={14} /> New Job
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-6">
        <div className="relative flex-1 min-w-[200px] sm:max-w-sm">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
          <input
            className="nexora-input pl-9"
            placeholder="Search job no., customer or phone…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select
          aria-label="Filter by status"
          className="nexora-input w-auto"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="all">All Statuses</option>
          <option value="pending">Job Pending</option>
          <option value="ongoing">Ongoing Job</option>
          <option value="ready">Job Ready</option>
          <option value="delivered">Delivered</option>
          <option value="unrepairable">Can't Repair</option>
        </select>
        <input
          type="date"
          aria-label="From date"
          className="nexora-input w-auto"
          value={fromDate}
          max={toDate || undefined}
          onChange={(e) => setFromDate(e.target.value)}
        />
        <span className="text-zinc-300 text-xs">–</span>
        <input
          type="date"
          aria-label="To date"
          className="nexora-input w-auto"
          value={toDate}
          min={fromDate || undefined}
          onChange={(e) => setToDate(e.target.value)}
        />
        {(statusFilter !== "all" || fromDate || toDate) && (
          <button
            onClick={() => { setStatusFilter("all"); setFromDate(""); setToDate(""); }}
            className="nexora-btn nexora-btn-ghost text-xs py-2"
          >
            Clear
          </button>
        )}
      </div>

      {reportError && (
        <div className="mb-4 px-4 py-2.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-600 flex items-center justify-between">
          <span>{reportError}</span>
          <button onClick={() => setReportError("")} className="text-red-400 hover:text-red-600"><X size={14} /></button>
        </div>
      )}

      <div className="nexora-card overflow-x-auto">
        <table className="w-full text-sm min-w-[760px]">
          <thead>
            <tr className="border-b border-zinc-100">
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Job No</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Customer</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Device</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Received</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Est. Cost</th>
              <th className="text-left px-4 py-3 text-xs text-zinc-500 font-medium uppercase tracking-wider">Status</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-50">
            {(searching ? searchingJobs : loading) ? (
              <tr><td colSpan={7} className="text-center py-10 text-zinc-400">{searching ? "Searching…" : "Loading…"}</td></tr>
            ) : !searching && loadError ? (
              <tr><td colSpan={7} className="text-center py-10 text-red-500">{loadError}</td></tr>
            ) : paginated.length === 0 ? (
              <tr><td colSpan={7} className="text-center py-10 text-zinc-400">No jobs found</td></tr>
            ) : (
              paginated.map((job) => (
                <tr key={job.id} className="hover:bg-zinc-50 transition-colors">
                  <td className="px-4 py-3 font-medium text-ink">{job.jobNo}</td>
                  <td className="px-4 py-3 text-zinc-600">{job.customerName}</td>
                  <td className="px-4 py-3 text-zinc-600">{job.deviceType === "Other" ? job.deviceTypeOther : job.deviceType}</td>
                  <td className="px-4 py-3 text-zinc-500 text-xs">{formatDate(job.createdAt)}</td>
                  <td className="px-4 py-3 font-medium text-ink">{formatJobEstimate(job)}</td>
                  <td className="px-4 py-3">
                    <span className={`badge ${STATUS_BADGE[job.status as JobStatus] ?? "badge-default"}`}>
                      {STATUS_LABEL[job.status as JobStatus] ?? job.status}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1">
                      <button onClick={() => openJob(job.id)} className="nexora-btn nexora-btn-ghost py-1 px-2 text-xs">
                        <Eye size={12} /> View
                      </button>
                      {canDelete && (
                        <button
                          onClick={() => { setDeleteError(""); setDeleteTarget({ id: job.id, jobNo: job.jobNo, customerName: job.customerName }); }}
                          title="Delete job"
                          aria-label={`Delete ${job.jobNo}`}
                          className="nexora-btn nexora-btn-ghost py-1 px-2 text-xs text-red-500 hover:text-red-600"
                        >
                          <Trash2 size={12} />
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

      {searching ? (
        !searchingJobs && (
          <p className="text-xs text-zinc-500 mt-4 px-1">
            {filteredSearchResults.length} result{filteredSearchResults.length === 1 ? "" : "s"} — matches job no., or the start of the customer name / phone.
          </p>
        )
      ) : (
        <Pagination page={page} totalPages={totalPages} totalItems={totalJobs} pageSize={PAGE_SIZE} onPageChange={goToPage} />
      )}

      {/* Create job modal */}
      {showCreate && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl w-full max-w-3xl xl:w-[70vw] xl:max-w-none max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-zinc-100 sticky top-0 z-20 bg-white flex items-center justify-between">
              <h2 className="font-prata text-lg flex items-center gap-2"><Wrench size={16} /> New Job Note</h2>
              <button onClick={() => setShowCreate(false)} className="text-zinc-400 hover:text-ink">
                <X size={18} />
              </button>
            </div>

            <div className="px-6 py-4 space-y-5">
              {/* Job number — auto-filled, editable */}
              <div className="sm:max-w-xs">
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Job No.</label>
                <div className="flex items-center gap-2">
                  <input
                    className="nexora-input font-medium"
                    placeholder={autoJobNo || "Auto"}
                    value={jobNo}
                    onChange={(e) => setJobNo(e.target.value)}
                  />
                  {autoJobNo && jobNo.trim().toUpperCase() !== autoJobNo && (
                    <button
                      type="button"
                      onClick={() => setJobNo(autoJobNo)}
                      title="Use auto number"
                      className="nexora-btn nexora-btn-ghost py-1 px-2 text-xs shrink-0"
                    >
                      <RotateCcw size={12} /> Auto
                    </button>
                  )}
                </div>
                <p className="text-xs text-zinc-400 mt-1">
                  {autoJobNo && jobNo.trim().toUpperCase() !== autoJobNo && jobNo.trim()
                    ? "Custom job number — must not already be used."
                    : "Auto-generated. You can type a different number."}
                </p>
              </div>

              {/* Customer search */}
              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Find Existing Customer</label>
                <div className="relative">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
                  <input
                    className="nexora-input pl-9"
                    placeholder="Search customers by name or phone…"
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                  />
                  {filteredCustomers.length > 0 && (
                    <div className="absolute z-10 mt-1 w-full bg-white border border-zinc-200 rounded-lg shadow-lg max-h-56 overflow-y-auto">
                      {filteredCustomers.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => pickCustomer(c)}
                          className="w-full text-left px-3 py-2 text-sm hover:bg-zinc-50 flex items-center justify-between"
                        >
                          <span className="font-medium">{c.name}</span>
                          <span className="text-zinc-500 text-xs">{c.phone}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Customer details */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Customer Name *</label>
                  <input className="nexora-input" value={form.customerName} onChange={(e) => setForm((f) => ({ ...f, customerId: null, customerName: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Mobile No. *</label>
                  <input className="nexora-input" value={form.customerPhone} onChange={(e) => setForm((f) => ({ ...f, customerPhone: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Mobile No. 2 (Optional)</label>
                  <input className="nexora-input" value={form.customerPhone2} onChange={(e) => setForm((f) => ({ ...f, customerPhone2: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Company (Optional)</label>
                  <input className="nexora-input" value={form.customerCompany} onChange={(e) => setForm((f) => ({ ...f, customerCompany: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Email (Optional)</label>
                  <input className="nexora-input" value={form.customerEmail} onChange={(e) => setForm((f) => ({ ...f, customerEmail: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">City</label>
                  <input className="nexora-input" value={form.customerCity} onChange={(e) => setForm((f) => ({ ...f, customerCity: e.target.value }))} />
                </div>
                <div className="sm:col-span-3">
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Address</label>
                  <input className="nexora-input" value={form.customerAddress} onChange={(e) => setForm((f) => ({ ...f, customerAddress: e.target.value }))} />
                </div>
              </div>

              {/* Device details */}
              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-2 block">Device Type</label>
                <div className="flex flex-wrap gap-2">
                  {DEVICE_TYPES.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, deviceType: t }))}
                      className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${form.deviceType === t ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-600 hover:border-zinc-400"}`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                {form.deviceType === "Other" && (
                  <input
                    className="nexora-input mt-2"
                    placeholder="Specify device type"
                    value={form.deviceTypeOther}
                    onChange={(e) => setForm((f) => ({ ...f, deviceTypeOther: e.target.value }))}
                  />
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Brand</label>
                  <input className="nexora-input" value={form.brand} onChange={(e) => setForm((f) => ({ ...f, brand: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Model</label>
                  <input className="nexora-input" value={form.model} onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Serial No.</label>
                  <input className="nexora-input" value={form.serialNo} onChange={(e) => setForm((f) => ({ ...f, serialNo: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Color</label>
                  <input className="nexora-input" value={form.color} onChange={(e) => setForm((f) => ({ ...f, color: e.target.value }))} />
                </div>
              </div>

              <DevicePartsEditor parts={form.parts} deviceType={form.deviceType} setForm={setForm} />

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Fault / Customer Complaint *</label>
                <textarea className="nexora-input" rows={2} value={form.faultDescription} onChange={(e) => setForm((f) => ({ ...f, faultDescription: e.target.value }))} />
              </div>

              {/* Accessories */}
              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-2 block">Accessories Received</label>
                <div className="flex flex-wrap gap-2">
                  {ACCESSORY_OPTIONS.map((a) => (
                    <label key={a} className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition-colors ${form.accessories.includes(a) ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-600 hover:border-zinc-400"}`}>
                      <input type="checkbox" className="sr-only" checked={form.accessories.includes(a)} onChange={() => setForm((f) => ({ ...f, accessories: toggleInList(f.accessories, a) }))} />
                      {a}
                    </label>
                  ))}
                </div>
                <input
                  className="nexora-input mt-2"
                  placeholder="Other accessories"
                  value={form.accessoriesOther}
                  onChange={(e) => setForm((f) => ({ ...f, accessoriesOther: e.target.value }))}
                />
              </div>

              {/* Physical condition */}
              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-2 block">Physical Condition</label>
                <div className="flex flex-wrap gap-2">
                  {CONDITION_OPTIONS.map((c) => (
                    <label key={c} className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition-colors ${form.physicalCondition.includes(c) ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-600 hover:border-zinc-400"}`}>
                      <input type="checkbox" className="sr-only" checked={form.physicalCondition.includes(c)} onChange={() => setForm((f) => ({ ...f, physicalCondition: toggleInList(f.physicalCondition, c) }))} />
                      {c}
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Special Notes</label>
                <textarea className="nexora-input" rows={2} value={form.specialNotes} onChange={(e) => setForm((f) => ({ ...f, specialNotes: e.target.value }))} />
              </div>

              <ServiceLineItems services={form.services} setForm={setForm} />

              {/* Service details */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Assigned Technician</label>
                  <select
                    className="nexora-input"
                    value={form.assignedTechnicianId || ""}
                    onChange={(e) => {
                      const tech = technicians.find((t) => t.uid === e.target.value);
                      setForm((f) => ({ ...f, assignedTechnicianId: tech?.uid || null, assignedTechnicianName: tech?.displayName || "" }));
                    }}
                  >
                    <option value="">Unassigned</option>
                    {technicians.map((t) => (
                      <option key={t.uid} value={t.uid}>{t.displayName}</option>
                    ))}
                  </select>
                  {technicians.length === 0 && (
                    <p className="text-xs text-zinc-400 mt-1">No technicians yet — add one under Settings → Team with the "Technician" role.</p>
                  )}
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Expected Delivery Date</label>
                  <input type="date" className="nexora-input" value={form.expectedDeliveryDate} onChange={(e) => setForm((f) => ({ ...f, expectedDeliveryDate: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Estimated Cost (Rs.)</label>
                  <div className="flex items-center gap-2">
                    <input type="number" min={0} className="nexora-input" value={form.estimatedCost || ""} placeholder="From" onChange={(e) => setForm((f) => ({ ...f, estimatedCost: Number(e.target.value) || 0 }))} />
                    <span className="text-zinc-400 text-sm">to</span>
                    <input type="number" min={0} className="nexora-input" value={form.estimatedCostMax || ""} placeholder="To (optional)" onChange={(e) => setForm((f) => ({ ...f, estimatedCostMax: Number(e.target.value) || 0 }))} />
                  </div>
                  {form.estimatedCostMax > 0 && form.estimatedCostMax <= form.estimatedCost && (
                    <p className="text-xs text-zinc-400 mt-1">"To" must be higher than "From" — it will be ignored.</p>
                  )}
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Advance Paid (Rs.)</label>
                  <input type="number" min={0} className="nexora-input" value={form.advancePaid || ""} placeholder="0" onChange={(e) => setForm((f) => ({ ...f, advancePaid: Number(e.target.value) || 0 }))} />
                </div>
              </div>

              <div className="flex justify-between text-sm border-t border-zinc-100 pt-3">
                <span className="text-zinc-500">Balance (Rs.)</span>
                <span className="font-medium">{balanceLabel(form.estimatedCost, form.estimatedCostMax, form.advancePaid)}</span>
              </div>

              {saveError && <p className="text-sm text-red-600">{saveError}</p>}

              <div className="flex gap-2 pb-2">
                <button onClick={handleCreate} disabled={saving} className="nexora-btn nexora-btn-primary text-sm disabled:opacity-50">
                  {saving ? "Saving…" : "Save Job Note"}
                </button>
                <button onClick={() => setShowCreate(false)} className="nexora-btn nexora-btn-ghost text-sm" disabled={saving}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Job detail modal */}
      {viewJob && (
        <div className="fixed inset-0 bg-black/50 flex items-end sm:items-center justify-center z-50 p-0 sm:p-4">
          <div className="bg-zinc-50 rounded-t-2xl sm:rounded-xl w-full max-w-2xl lg:max-w-5xl xl:max-w-6xl max-h-[95vh] sm:max-h-[92vh] overflow-y-auto">
            <div className="px-4 sm:px-6 py-4 border-b border-zinc-200 sticky top-0 z-20 bg-white">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="font-prata text-lg">{viewJob.jobNo}</h2>
                    <span className={`badge ${STATUS_BADGE[viewJob.status as JobStatus] ?? "badge-default"}`}>
                      {STATUS_LABEL[viewJob.status as JobStatus] ?? viewJob.status}
                    </span>
                  </div>
                  <p className="text-xs text-zinc-500 mt-0.5 truncate">
                    {viewJob.customerName}
                    {" · "}
                    {viewJob.deviceType === "Other" ? viewJob.deviceTypeOther || "Other" : viewJob.deviceType}
                    {[viewJob.brand, viewJob.model].filter(Boolean).length ? ` · ${[viewJob.brand, viewJob.model].filter(Boolean).join(" ")}` : ""}
                  </p>
                </div>
                <button onClick={closeJob} className="text-zinc-400 hover:text-ink shrink-0 p-1">
                  <X size={18} />
                </button>
              </div>
              <div className="flex flex-wrap gap-2 mt-3">
                <button onClick={handlePrint} className="nexora-btn nexora-btn-outline text-sm">
                  <Printer size={14} /> Print A4
                </button>
                <button onClick={handleDownloadJob} disabled={downloadingJob} className="nexora-btn nexora-btn-outline text-sm">
                  <Download size={14} /> {downloadingJob ? "Downloading…" : "Download Job Note"}
                </button>
                {/* Temporarily hidden — set SHOW_DETAILED_REPORT_BTN to true to restore */}
                {SHOW_DETAILED_REPORT_BTN && (
                  <button
                    onClick={() => handleDownloadReport(viewJob.id)}
                    disabled={!!downloadingReportId}
                    className="nexora-btn nexora-btn-primary text-sm disabled:opacity-50"
                  >
                    <FileText size={14} /> {downloadingReportId === viewJob.id ? "Preparing…" : "Detailed Report PDF"}
                  </button>
                )}
                {canAdminEdit && (
                  <button onClick={openEditJob} className="nexora-btn nexora-btn-outline text-sm">
                    <Pencil size={14} /> Edit Job
                  </button>
                )}
                {canDelete && (
                  <button
                    onClick={() => { setDeleteError(""); setDeleteTarget({ id: viewJob.id, jobNo: viewJob.jobNo, customerName: viewJob.customerName }); }}
                    className="nexora-btn nexora-btn-outline text-sm text-red-600 border-red-200 hover:bg-red-50"
                  >
                    <Trash2 size={14} /> Delete Job
                  </button>
                )}
              </div>
            </div>

            {reportError && (
              <div className="mx-6 mt-4 px-4 py-2.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-600">{reportError}</div>
            )}

            {emailNotice && (
              <div className="mx-6 mt-4 px-4 py-2.5 rounded-lg bg-zinc-50 border border-zinc-200 text-sm text-zinc-600 flex items-center justify-between">
                <span>{emailNotice}</span>
                <button onClick={() => setEmailNotice("")} className="text-zinc-400 hover:text-ink"><X size={14} /></button>
              </div>
            )}

            <div className="px-4 sm:px-6 py-5 grid grid-cols-1 lg:grid-cols-5 gap-4 lg:gap-5 items-start">
             {/* Left column — job intake details */}
             <div className="lg:col-span-3 space-y-4 min-w-0">
              {/* Job info */}
              <DetailSection title="Job Information">
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  <DetailField label="Received Date" value={viewJob.createdAt ? formatDate(viewJob.createdAt) : ""} />
                  <DetailField
                    label="Expected Delivery"
                    value={viewJob.expectedDeliveryDate ? formatDate(viewJob.expectedDeliveryDate, { day: "numeric", month: "short", year: "numeric" }) : ""}
                  />
                  <DetailField label="Technician" value={viewJob.assignedTechnicianName || "Unassigned"} />
                  <DetailField label="Received By" value={viewJob.receivedByName?.includes("@") ? "Staff" : viewJob.receivedByName} />
                  {viewJob.dateReturned && <DetailField label="Date Returned" value={formatDate(viewJob.dateReturned)} />}
                </div>
              </DetailSection>

              {/* Customer details */}
              <DetailSection title="Customer Details">
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  <DetailField label="Name" value={viewJob.customerName} />
                  <DetailField label="Company" value={viewJob.customerCompany} />
                  <DetailField label="Email" value={viewJob.customerEmail} />
                  <DetailField label="Phone" value={viewJob.customerPhone} />
                  <DetailField label="Phone 2" value={viewJob.customerPhone2} />
                  <DetailField label="City" value={viewJob.customerCity} />
                  <DetailField label="Address" value={viewJob.customerAddress} className="col-span-2 md:col-span-3" />
                </div>
              </DetailSection>

              {/* Device details */}
              <DetailSection title="Device Details">
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  <DetailField label="Device Type" value={viewJob.deviceType === "Other" ? viewJob.deviceTypeOther || "Other" : viewJob.deviceType} />
                  <DetailField label="Brand" value={viewJob.brand} />
                  <DetailField label="Model" value={viewJob.model} />
                  <DetailField label="Serial No" value={viewJob.serialNo} />
                  <DetailField label="Color" value={viewJob.color} />
                </div>
                {viewJob.parts && viewJob.parts.length > 0 && (
                  <div className="mt-4 pt-4 border-t border-zinc-100">
                    <p className="text-xs text-zinc-500 uppercase tracking-wider mb-2">Device Parts</p>
                    <div className="rounded-lg border border-zinc-100 divide-y divide-zinc-100">
                      {viewJob.parts.map((p: JobDevicePart) => (
                        <div key={p.id} className="flex flex-wrap items-center justify-between text-sm gap-x-3 gap-y-0.5 px-3 py-2">
                          <span className="min-w-0">
                            <span className="font-medium">{p.name}</span>
                            {p.spec ? <span className="text-zinc-500"> — {p.spec}</span> : null}
                          </span>
                          <span className="text-xs text-zinc-500 shrink-0">{p.serialNo ? `S/N: ${p.serialNo}` : "—"}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </DetailSection>

              {/* Fault, accessories, condition, notes */}
              <DetailSection title="Fault & Condition">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <DetailField label="Fault / Complaint" value={viewJob.faultDescription} className="sm:col-span-2" />
                  <div className="min-w-0">
                    <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Accessories Received</p>
                    {(viewJob.accessories?.length || viewJob.accessoriesOther) ? (
                      <div className="flex flex-wrap gap-1.5">
                        {(viewJob.accessories || []).map((a: string) => (
                          <span key={a} className="badge badge-default">{a}</span>
                        ))}
                        {viewJob.accessoriesOther ? <span className="badge badge-default">{viewJob.accessoriesOther}</span> : null}
                      </div>
                    ) : (
                      <p className="text-sm font-medium">—</p>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs text-zinc-500 uppercase tracking-wider mb-1">Physical Condition</p>
                    {viewJob.physicalCondition?.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {viewJob.physicalCondition.map((c: string) => (
                          <span key={c} className="badge badge-default">{c}</span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-sm font-medium">—</p>
                    )}
                  </div>
                  <DetailField label="Special Notes" value={viewJob.specialNotes} className="sm:col-span-2" />
                </div>
              </DetailSection>
             </div>

             {/* Right column — money, status update, history */}
             <div className="lg:col-span-2 space-y-4 min-w-0">
              <DetailSection title="Payment Summary">
                <div className="space-y-2.5 text-sm">
                  <div className="flex justify-between gap-3">
                    <span className="text-zinc-500">Estimated Cost</span>
                    <span className="font-medium">{formatJobEstimate(viewJob)}</span>
                  </div>
                  <div className="flex justify-between gap-3">
                    <span className="text-zinc-500">Advance Paid</span>
                    <span className="font-medium">Rs. {(viewJob.advancePaid ?? 0).toLocaleString()}</span>
                  </div>
                  <div className="flex justify-between gap-3 pt-2.5 border-t border-zinc-100">
                    <span className="text-zinc-500">Repair Cost</span>
                    <span className="font-semibold">{viewJob.repairCost != null ? `Rs. ${viewJob.repairCost.toLocaleString()}` : "—"}</span>
                  </div>
                  {viewJob.repairCost != null && (
                    <div className="flex justify-between gap-3">
                      <span className="text-zinc-500">Balance Due</span>
                      <span className="font-semibold text-red-600">
                        Rs. {Math.max(0, viewJob.repairCost - (viewJob.advancePaid ?? 0)).toLocaleString()}
                      </span>
                    </div>
                  )}
                </div>
              </DetailSection>

              {/* Services & Charges (read-only, edited via Edit Job) */}
              {viewJob.services && viewJob.services.length > 0 && (
                <DetailSection title="Services & Charges">
                  <div className="space-y-1.5">
                    {viewJob.services.map((s: JobServiceItem) => (
                      <div key={s.id} className="flex items-center justify-between text-sm gap-3">
                        <span className="min-w-0 truncate">
                          {s.name}
                          {s.chargeType === "free" && s.freeReason ? (
                            <span className="text-zinc-400"> — {s.freeReason}</span>
                          ) : null}
                        </span>
                        <span className={`shrink-0 font-medium ${s.chargeType === "free" ? "text-green-600" : ""}`}>
                          {s.chargeType === "free" ? "Free" : `Rs. ${Number(s.price).toLocaleString()}`}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="flex justify-between text-sm mt-2 pt-2 border-t border-zinc-100">
                    <span className="text-zinc-500">Services Total</span>
                    <span className="font-medium">Rs. {jobServicesTotal(viewJob.services).toLocaleString()}</span>
                  </div>
                </DetailSection>
              )}

              {/* Status update form */}
              <DetailSection title="Update Job Status">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-3">
                  <select
                    className="nexora-input"
                    value={newStatus}
                    onChange={(e) => setNewStatus(e.target.value as JobStatus)}
                  >
                    <option value="pending">Job Pending</option>
                    <option value="ongoing">Ongoing Job</option>
                    <option value="ready">Job Ready</option>
                    <option value="delivered">Delivered</option>
                    <option value="unrepairable">Can't Repair</option>
                  </select>
                  <input
                    type="number"
                    min={0}
                    className="nexora-input"
                    placeholder="Repair cost / price (Rs.)"
                    value={statusCost}
                    onChange={(e) => setStatusCost(e.target.value)}
                  />
                </div>
                {viewJob.services && viewJob.services.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setStatusCost(String(jobServicesTotal(viewJob.services)))}
                    className="text-xs text-zinc-500 underline mt-1"
                  >
                    Use services total (Rs. {jobServicesTotal(viewJob.services).toLocaleString()})
                  </button>
                )}
                <textarea
                  className="nexora-input mt-2"
                  rows={2}
                  placeholder="Note about this update (what was done / changed)…"
                  value={statusNote}
                  onChange={(e) => setStatusNote(e.target.value)}
                />
                {statusError && <p className="text-xs text-red-600 mt-2">{statusError}</p>}
                <button
                  onClick={handleUpdateStatus}
                  disabled={statusUpdating}
                  className="nexora-btn nexora-btn-primary text-sm mt-3 w-full sm:w-auto lg:w-full justify-center disabled:opacity-50"
                >
                  {statusUpdating ? "Updating…" : "Save Update"}
                </button>
              </DetailSection>

              {/* Status history */}
              <DetailSection title="Job History">
                <div>
                  {viewJob.statusHistory?.map((entry: any, i: number) => {
                    const isLast = i === viewJob.statusHistory.length - 1;
                    return (
                      <div key={entry.id} className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <span className={`w-2.5 h-2.5 rounded-full mt-1 shrink-0 ${STATUS_DOT[entry.status as JobStatus] ?? "bg-zinc-400"}`} />
                          {!isLast && <span className="w-px flex-1 bg-zinc-200 my-1" />}
                        </div>
                        <div className={`min-w-0 flex-1 ${isLast ? "" : "pb-4"}`}>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium text-ink">{STATUS_LABEL[entry.status as JobStatus] ?? entry.status}</span>
                            <span className="text-xs text-zinc-400">{formatDate(entry.createdAt)}</span>
                          </div>
                          {entry.note && <p className="text-sm text-zinc-600 mt-0.5">{entry.note}</p>}
                          <p className="text-xs text-zinc-400 mt-0.5">
                            {entry.updatedByName}
                            {entry.repairCost != null ? ` · Rs. ${Number(entry.repairCost).toLocaleString()}` : ""}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </DetailSection>
             </div>
            </div>
          </div>
        </div>
      )}

      {/* Edit Job modal — Admin Edit: corrects intake details, never status/repairCost */}
      {editingJob && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4">
          <div className="bg-white rounded-xl w-full max-w-3xl max-h-[90vh] overflow-y-auto">
            <div className="px-6 py-4 border-b border-zinc-100 sticky top-0 z-20 bg-white flex items-center justify-between">
              <h2 className="font-prata text-lg flex items-center gap-2"><Pencil size={16} /> Edit Job — {viewJob?.jobNo}</h2>
              <button onClick={() => setEditingJob(false)} className="text-zinc-400 hover:text-ink">
                <X size={18} />
              </button>
            </div>

            <div className="px-6 py-4 space-y-5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Customer Name *</label>
                  <input className="nexora-input" value={editJobForm.customerName} onChange={(e) => setEditJobForm((f) => ({ ...f, customerName: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Mobile No. *</label>
                  <input className="nexora-input" value={editJobForm.customerPhone} onChange={(e) => setEditJobForm((f) => ({ ...f, customerPhone: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Mobile No. 2 (Optional)</label>
                  <input className="nexora-input" value={editJobForm.customerPhone2} onChange={(e) => setEditJobForm((f) => ({ ...f, customerPhone2: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Company (Optional)</label>
                  <input className="nexora-input" value={editJobForm.customerCompany} onChange={(e) => setEditJobForm((f) => ({ ...f, customerCompany: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Email (Optional)</label>
                  <input className="nexora-input" value={editJobForm.customerEmail} onChange={(e) => setEditJobForm((f) => ({ ...f, customerEmail: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">City</label>
                  <input className="nexora-input" value={editJobForm.customerCity} onChange={(e) => setEditJobForm((f) => ({ ...f, customerCity: e.target.value }))} />
                </div>
                <div className="sm:col-span-3">
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Address</label>
                  <input className="nexora-input" value={editJobForm.customerAddress} onChange={(e) => setEditJobForm((f) => ({ ...f, customerAddress: e.target.value }))} />
                </div>
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-2 block">Device Type</label>
                <div className="flex flex-wrap gap-2">
                  {DEVICE_TYPES.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setEditJobForm((f) => ({ ...f, deviceType: t }))}
                      className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${editJobForm.deviceType === t ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-600 hover:border-zinc-400"}`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
                {editJobForm.deviceType === "Other" && (
                  <input
                    className="nexora-input mt-2"
                    placeholder="Specify device type"
                    value={editJobForm.deviceTypeOther}
                    onChange={(e) => setEditJobForm((f) => ({ ...f, deviceTypeOther: e.target.value }))}
                  />
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Brand</label>
                  <input className="nexora-input" value={editJobForm.brand} onChange={(e) => setEditJobForm((f) => ({ ...f, brand: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Model</label>
                  <input className="nexora-input" value={editJobForm.model} onChange={(e) => setEditJobForm((f) => ({ ...f, model: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Serial No.</label>
                  <input className="nexora-input" value={editJobForm.serialNo} onChange={(e) => setEditJobForm((f) => ({ ...f, serialNo: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Color</label>
                  <input className="nexora-input" value={editJobForm.color} onChange={(e) => setEditJobForm((f) => ({ ...f, color: e.target.value }))} />
                </div>
              </div>

              <DevicePartsEditor parts={editJobForm.parts} deviceType={editJobForm.deviceType} setForm={setEditJobForm} />

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Fault / Customer Complaint *</label>
                <textarea className="nexora-input" rows={2} value={editJobForm.faultDescription} onChange={(e) => setEditJobForm((f) => ({ ...f, faultDescription: e.target.value }))} />
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-2 block">Accessories Received</label>
                <div className="flex flex-wrap gap-2">
                  {ACCESSORY_OPTIONS.map((a) => (
                    <label key={a} className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition-colors ${editJobForm.accessories.includes(a) ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-600 hover:border-zinc-400"}`}>
                      <input type="checkbox" className="sr-only" checked={editJobForm.accessories.includes(a)} onChange={() => setEditJobForm((f) => ({ ...f, accessories: toggleInList(f.accessories, a) }))} />
                      {a}
                    </label>
                  ))}
                </div>
                <input
                  className="nexora-input mt-2"
                  placeholder="Other accessories"
                  value={editJobForm.accessoriesOther}
                  onChange={(e) => setEditJobForm((f) => ({ ...f, accessoriesOther: e.target.value }))}
                />
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-2 block">Physical Condition</label>
                <div className="flex flex-wrap gap-2">
                  {CONDITION_OPTIONS.map((c) => (
                    <label key={c} className={`px-3 py-1.5 rounded-full text-xs border cursor-pointer transition-colors ${editJobForm.physicalCondition.includes(c) ? "bg-black text-white border-black" : "border-zinc-200 text-zinc-600 hover:border-zinc-400"}`}>
                      <input type="checkbox" className="sr-only" checked={editJobForm.physicalCondition.includes(c)} onChange={() => setEditJobForm((f) => ({ ...f, physicalCondition: toggleInList(f.physicalCondition, c) }))} />
                      {c}
                    </label>
                  ))}
                </div>
              </div>

              <div>
                <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Special Notes</label>
                <textarea className="nexora-input" rows={2} value={editJobForm.specialNotes} onChange={(e) => setEditJobForm((f) => ({ ...f, specialNotes: e.target.value }))} />
              </div>

              <ServiceLineItems services={editJobForm.services} setForm={setEditJobForm} />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Assigned Technician</label>
                  <select
                    className="nexora-input"
                    value={editJobForm.assignedTechnicianId || ""}
                    onChange={(e) => {
                      const tech = technicians.find((t) => t.uid === e.target.value);
                      setEditJobForm((f) => ({ ...f, assignedTechnicianId: tech?.uid || null, assignedTechnicianName: tech?.displayName || "" }));
                    }}
                  >
                    <option value="">Unassigned</option>
                    {technicians.map((t) => (
                      <option key={t.uid} value={t.uid}>{t.displayName}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Expected Delivery Date</label>
                  <input type="date" className="nexora-input" value={editJobForm.expectedDeliveryDate} onChange={(e) => setEditJobForm((f) => ({ ...f, expectedDeliveryDate: e.target.value }))} />
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Estimated Cost (Rs.)</label>
                  <div className="flex items-center gap-2">
                    <input type="number" min={0} className="nexora-input" value={editJobForm.estimatedCost || ""} placeholder="From" onChange={(e) => setEditJobForm((f) => ({ ...f, estimatedCost: Number(e.target.value) || 0 }))} />
                    <span className="text-zinc-400 text-sm">to</span>
                    <input type="number" min={0} className="nexora-input" value={editJobForm.estimatedCostMax || ""} placeholder="To (optional)" onChange={(e) => setEditJobForm((f) => ({ ...f, estimatedCostMax: Number(e.target.value) || 0 }))} />
                  </div>
                  {editJobForm.estimatedCostMax > 0 && editJobForm.estimatedCostMax <= editJobForm.estimatedCost && (
                    <p className="text-xs text-zinc-400 mt-1">"To" must be higher than "From" — it will be ignored.</p>
                  )}
                </div>
                <div>
                  <label className="text-xs text-zinc-500 uppercase tracking-wider mb-1 block">Advance Paid (Rs.)</label>
                  <input type="number" min={0} className="nexora-input" value={editJobForm.advancePaid || ""} placeholder="0" onChange={(e) => setEditJobForm((f) => ({ ...f, advancePaid: Number(e.target.value) || 0 }))} />
                </div>
              </div>

              {jobEditError && <p className="text-sm text-red-600">{jobEditError}</p>}

              <div className="flex gap-2 pb-2">
                <button onClick={handleSaveJobEdit} disabled={savingJobEdit} className="nexora-btn nexora-btn-primary text-sm disabled:opacity-50">
                  {savingJobEdit ? "Saving…" : "Save Changes"}
                </button>
                <button onClick={() => setEditingJob(false)} className="nexora-btn nexora-btn-ghost text-sm" disabled={savingJobEdit}>
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Off-screen print/PDF area (kept out of view but still rendered so html2canvas can capture it) */}
      <div style={{ position: "fixed", top: 0, left: "-10000px", zIndex: -1 }}>
        <div ref={printRef}>
          {viewJob && <JobPrint job={viewJob} />}
        </div>
        <div ref={reportRef}>
          {reportJob && <JobReportPrint job={reportJob} shop={shopSettings} />}
        </div>
        <div ref={listReportRef}>
          {listReport && <JobsReportPrint {...listReport} shop={shopSettings} />}
        </div>
      </div>

      <ConfirmDialog
        open={!!emailPrompt}
        title="Email the customer?"
        message={emailPrompt ? `Send this ${emailPrompt.isNew ? "job confirmation" : "status update"} by email to ${emailPrompt.email}?` : ""}
        confirmText="Send Email"
        loadingText="Sending…"
        cancelText="Skip"
        danger={false}
        loading={sendingEmail}
        onConfirm={confirmSendEmail}
        onCancel={() => setEmailPrompt(null)}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title={`Delete ${deleteTarget?.jobNo ?? "job"}?`}
        message={
          deleteError
            ? deleteError
            : `This permanently removes ${deleteTarget?.jobNo ?? "this job"}${deleteTarget?.customerName ? ` (${deleteTarget.customerName})` : ""} and its full status history. This can't be undone.`
        }
        confirmText="Delete Job"
        loading={deletingJob}
        onConfirm={handleDeleteJob}
        onCancel={() => { setDeleteTarget(null); setDeleteError(""); }}
      />
    </div>
  );
}
