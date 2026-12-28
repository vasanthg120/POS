import { Component, OnInit, OnDestroy } from "@angular/core";
import { CommonModule } from "@angular/common";
import { FormsModule } from "@angular/forms";
import { Subject, debounceTime, takeUntil } from "rxjs";
import {
  Margin,
  MarginJobRecord,
  MarginJobPayload,
  JobStats,
} from "../services/margin";
import { Auth } from "../services/auth";
import {
  calculate, health as marginHealth, isValidTarget, roundUp,
  CalcResult, Health, JobInput, RowResult, DEFAULT_TARGET_PCT, ROUNDING_STEPS,
} from "./margin-engine";

/* ── interfaces ── */
interface LineItem {
  id: string;
  item: string;
  qty: number | null;
  unitCost: number | null;
  decoUnit: number | null;
  setup: number | null;
  ship: number | null;
  quoteUnit: number | null;
}

type JobFilter = "active" | "draft" | "finalised" | "archived";

/** Plain-language explanations shown by the (i) buttons. */
const TIPS = {
  productCost: "Cost per unit + printing cost per unit. Setup and shipping are not included.",
  setup: "Entered once for this order. The client is charged this amount, so it does not reduce your profit.",
  shipping: "Entered once for this order. The client is charged this amount, so it does not reduce your profit.",
  sellPrice: "What the client pays per unit, before GST.",
  targetMargin: "How much profit to add on top of cost. Cost ₹100 with a 70% margin sells at ₹170.",
  targetPrice: "Product cost per unit + target margin. Setup and shipping are not included.",
  totalCost: "Product cost × quantity, plus setup and shipping once. Includes other job costs and the payment fee if you entered any.",
  rowTotalCost: "Product cost per unit × quantity, plus this product’s setup and shipping once.",
  loadedCost: "Total order cost ÷ quantity. Setup and shipping are shared across the units, so this falls as quantity rises.",
  revenue: "Selling price × quantity after any discount, plus setup, shipping, other job costs and payment fee charged to the client. Before GST.",
  productProfit: "(Selling price − product cost per unit) × quantity. Does not include setup or shipping.",
  productMargin: "(Selling price − product cost per unit) ÷ product cost per unit. Stays the same at any quantity.",
  orderProfit: "Total revenue − total order cost. Setup, shipping, other job costs and the payment fee are charged to the client, so they do not reduce it.",
  paymentFee: "Gateway fee on the whole invoice, including GST. Razorpay is about 2%. It is added to the client’s invoice, so it does not reduce your profit.",
  otherCost: "Design, packaging, commission or any other cost of the whole job. It is added to the client’s invoice, so it does not reduce your profit.",
} as const;
type TipKey = keyof typeof TIPS;

/**
 * Margin calculator.
 *
 * All maths lives in margin-engine.ts (mirrored on the server, which
 * recomputes every saved job). This component holds the inputs, renders the
 * results, and handles saving/loading jobs.
 *
 * Margins are ON COST: cost ₹100 sold at ₹170 = 70%. Product
 * margin leaves out setup and shipping; they are charged to the client at cost. The form
 * edits the selected product; the results table is read-only, so each cost has
 * exactly one place to be entered.
 */
@Component({
  selector: "app-margin-calculator",
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: "./margin-calculator.html",
  styleUrls: ["./margin-calculator.css"],
})
export class MarginCalculator implements OnInit, OnDestroy {
  /* ── state ── */
  rows: LineItem[] = [];
  /** The product the form is editing. */
  selectedId = "";
  result: CalcResult = calculate({ rows: [] });
  idCounter = 0;

  /* ── job fields ── */
  jobName = "";
  // Billed to the client (revenue): only on jobs saved by an earlier version
  setupCount: number | null = 1;
  setupUnit: number | null = 0;
  shipping: number | null = 0;
  discountPct: number | null = 0;
  // Job costs not on a line item
  otherCost: number | null = 0;
  paymentFeePct: number | null = 0;
  // Tax
  gstRate: number | null = 18;
  readonly gstPresets = [5, 12, 18, 28];
  // Target margin on cost, in %
  targetPct: number | null = DEFAULT_TARGET_PCT;
  priceRounding = 1;
  readonly roundingSteps = ROUNDING_STEPS;

  /* ── display ── */
  showHelp = false;
  showAdjustments = false;
  /** The loaded job bills setup / shipping separately (earlier version). */
  hasBilledCharges = false;
  tip: { text: string; left: number; top: number } | null = null;

  /* ── DB integration ── */
  currentJobId: string | null = null;
  currentJobStatus: "draft" | "finalised" | "archived" | null = null;
  isSaving = false;
  isSaved = false;
  isLoading = false;

  /* Jobs drawer */
  drawerOpen = false;
  jobsList: MarginJobRecord[] = [];
  jobsListLoading = false;
  jobSearchQuery = "";
  jobFilter: JobFilter = "active";
  jobStats: JobStats | null = null;

  /* Autosave / search debounce */
  private autosave$ = new Subject<void>();
  private search$ = new Subject<void>();
  private destroy$ = new Subject<void>();
  /** Set while applying a loaded job, so loading doesn't trigger a save. */
  private suppressAutosave = false;

  /* ── toast ── */
  toastVisible = false;
  toastMessage = "";
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private jobSvc: Margin, public auth: Auth) {}

  /* ════════════════════════════════════════
     LIFECYCLE
     ═════════════════════════════════════════ */
  ngOnInit(): void {
    this.addRow();
    this.loadStats();

    this.autosave$
      .pipe(debounceTime(1500), takeUntil(this.destroy$))
      .subscribe(() => this.autosaveJob());
    this.search$
      .pipe(debounceTime(300), takeUntil(this.destroy$))
      .subscribe(() => this.fetchJobsList());
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    if (this.toastTimer) clearTimeout(this.toastTimer);
  }

  /* ════════════════════════════════════════
     ROW MANAGEMENT
     ═════════════════════════════════════════ */
  addRow(): void {
    this.insertRow(this.rows.length, {
      item: "", qty: null, unitCost: null, decoUnit: null, setup: null, ship: null, quoteUnit: null,
    });
  }

  private insertRow(index: number, values: Omit<LineItem, "id">): void {
    const row: LineItem = { ...values, id: `r${++this.idCounter}` };
    this.rows.splice(index, 0, row);
    this.selectedId = row.id;
    this.recalc();
  }

  /** Copies the product but not its one-time costs, so they aren't counted twice. */
  duplicateRow(index: number): void {
    const { id, ...src } = this.rows[index];
    const hadOneTime = !!(src.setup || src.ship);
    this.insertRow(index + 1, { ...src, item: src.item ? `${src.item} (copy)`.slice(0, 200) : "", setup: null, ship: null });
    if (hadOneTime) this.showToast("Product copied without setup and shipping costs");
  }

  deleteRow(id: string): void {
    const index = this.rows.findIndex((r) => r.id === id);
    this.rows = this.rows.filter((r) => r.id !== id);
    if (!this.rows.length) { this.addRow(); return; }
    if (this.selectedId === id) this.selectedId = this.rows[Math.min(index, this.rows.length - 1)].id;
    this.recalc();
  }

  clearRows(): void {
    if (this.rows.some(r => r.item || r.qty || r.unitCost || r.quoteUnit || r.setup || r.ship)
      && !confirm("Remove all products from this job?")) return;
    this.rows = [];
    this.addRow();
    this.showToast("All products cleared");
  }

  select(id: string): void { this.selectedId = id; }

  /** Selects a product from the table and brings its form into view. */
  editRow(id: string, form: HTMLElement): void {
    this.select(id);
    form.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  get selectedIndex(): number { return Math.max(this.rows.findIndex(r => r.id === this.selectedId), 0); }
  get selected(): LineItem { return this.rows[this.selectedIndex]; }
  get selectedResult(): RowResult { return this.result.rows[this.selectedIndex]; }
  rowName(i: number): string { return this.rows[i]?.item.trim() || `Product ${i + 1}`; }

  trackById(_: number, row: LineItem): string { return row.id; }

  /* ════════════════════════════════════════
     CALC
     ═════════════════════════════════════════ */
  recalc(): void {
    this.result = calculate(this.engineInput());
    if (this.suppressAutosave) return;
    this.isSaved = false;
    this.autosave$.next();
  }

  private engineInput(): JobInput {
    return {
      rows: this.rows,
      setupCount: this.setupCount, setupUnit: this.setupUnit, shipping: this.shipping,
      gstRate: this.gstRate, discountPct: this.discountPct, otherCost: this.otherCost,
      paymentFeePct: this.paymentFeePct, targetPct: this.targetPct,
    };
  }

  get summary() { return this.result.summary; }
  get target() { return this.result.target; }
  calcRow(i: number): RowResult { return this.result.rows[i]; }

  /** Anything beyond the products changes the job totals. */
  get hasAdjustments(): boolean {
    const s = this.summary;
    return !!(s.otherCost || s.paymentFee || s.billedFees);
  }

  setGst(rate: number): void { this.gstRate = rate; this.recalc(); }

  /** GST is compulsory: a job can't be saved without a rate. */
  get gstError(): string {
    const g = this.gstRate;
    return g !== null && g > 0 && g <= 100 ? "" : "GST is required. Choose or enter a rate.";
  }

  /* ── Target pricing ── */
  get targetError(): string {
    if (isValidTarget(this.targetPct)) return "";
    return this.targetPct === null ? "Enter a target margin" : "Enter a target from 0% to 1000%";
  }

  /** A target price as it would be applied: rounded up to the chosen step. */
  applied(price: number | null): number | null {
    return price === null ? null : roundUp(price, this.priceRounding);
  }

  usePrice(price: number | null): void {
    const p = this.applied(price);
    if (p === null) return;
    this.selected.quoteUnit = p;
    this.recalc();
  }

  /** Sets every product to its target price. */
  applyTargetToAll(): void {
    let changed = 0;
    this.result.rows.forEach((r, i) => {
      const p = this.applied(r.targetPrice);
      if (p !== null) { this.rows[i].quoteUnit = p; changed++; }
    });
    this.recalc();
    this.showToast(changed ? "Target prices applied" : "Add costs first");
  }

  /** Shown under a number field; the engine counts a negative as 0. */
  isNegative(v: number | null): boolean { return v !== null && v < 0; }

  /* ════════════════════════════════════════
     DISPLAY HELPERS
     ═════════════════════════════════════════ */
  health(marginPct: number | null | undefined): Health { return marginHealth(marginPct); }

  healthLabel(marginPct: number | null | undefined): string {
    return {
      loss: "Loss", poor: "Low", fair: "Fair", good: "Good", excellent: "Excellent", none: "Add a selling price",
    }[this.health(marginPct)];
  }

  /** Colour of a profit figure; neutral until there is a price to judge. */
  tone(value: number, revenue: number): "pos" | "neg" | "flat" {
    if (!revenue || !value) return "flat";
    return value > 0 ? "pos" : "neg";
  }

  rowStateHint(i: number): string {
    switch (this.result.rows[i]?.state) {
      case "below-cost": return "Price is below the product cost";
      case "loss": return "Price doesn’t cover setup and shipping at this quantity";
      case "no-price": return "Add a selling price";
      case "no-qty": return "Add a quantity";
      default: return "";
    }
  }

  isLoss(i: number): boolean {
    const state = this.result.rows[i]?.state;
    return state === "loss" || state === "below-cost";
  }

  showTip(event: Event, key: TipKey): void {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const width = 260;
    const left = Math.min(Math.max(box.left + box.width / 2 - width / 2, 8), Math.max(window.innerWidth - width - 8, 8));
    this.tip = { text: TIPS[key], left, top: box.bottom + 8 };
  }

  hideTip(): void { this.tip = null; }
  tipText(key: TipKey): string { return TIPS[key]; }

  fmtQty(n: number): string {
    return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(n);
  }

  fmt(n: number | null | undefined): string {
    if (n === null || n === undefined || !isFinite(n)) return "—";
    const abs = Math.abs(n);
    const formatted = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(abs);
    return n < 0 ? `-₹${formatted}` : `₹${formatted}`;
  }

  fmtPct(n: number | null | undefined, digits = 1): string {
    if (n === null || n === undefined || !isFinite(n)) return "—";
    return `${(n * 100).toFixed(digits)}%`;
  }

  fmtCurrency(n: number | null | undefined): string {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(n || 0);
  }

  statusBadgeClass(status: string): string {
    return ({ draft: "badge--draft", finalised: "badge--finalised", archived: "badge--archived" } as Record<string, string>)[status] || "";
  }

  formatDate(iso: string): string {
    return new Date(iso).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  }

  /**
   * A saved job's product margin, without setup and shipping, from stored
   * totals every job has whichever version saved it.
   */
  jobMargin(job: MarginJobRecord): number | null {
    const v = (key: string) => Number(job.summary?.[key] ?? 0);
    const cost = v("totalCog") + v("totalDecoCost");
    const profit = v("totalMargin") + v("totalSetup") + v("totalShip");
    return v("totalQuote") > 0 && cost > 0 ? profit / cost : null;
  }

  get jobDisplay(): string { return this.jobName.trim() || "Untitled job"; }
  get hasJobName(): boolean { return this.jobName.trim().length > 0; }
  get canSave(): boolean { return this.auth.canAccess("margin-calculator", "create"); }

  get saveLabel(): string {
    if (this.isSaving) return "Saving…";
    if (this.isSaved) return "Saved ✓";
    return this.currentJobId ? "Save changes" : "Save Job";
  }

  /* ════════════════════════════════════════
     DB OPERATIONS
     ═════════════════════════════════════════ */
  private buildPayload(): MarginJobPayload {
    const n = (v: number | null) => (typeof v === "number" && isFinite(v) && v > 0 ? v : 0);
    return {
      jobName: this.jobName.trim(),
      setupCount: n(this.setupCount),
      setupUnit: n(this.setupUnit),
      shipping: n(this.shipping),
      gstRate: n(this.gstRate),
      discountPct: n(this.discountPct),
      otherCost: n(this.otherCost),
      paymentFeePct: n(this.paymentFeePct),
      // An unfinished or invalid target is left out; the server keeps the last good one.
      ...(isValidTarget(this.targetPct) ? { targetPct: this.targetPct as number } : {}),
      priceRounding: this.priceRounding,
      rows: this.rows.map(({ id, ...r }) => ({
        item: r.item ?? "", qty: n(r.qty), unitCost: n(r.unitCost), decoUnit: n(r.decoUnit),
        setup: n(r.setup), ship: n(r.ship), quoteUnit: n(r.quoteUnit),
      })),
    };
  }

  saveJob(): void {
    if (this.isSaving) return;
    if (this.gstError) { this.showToast(this.gstError); return; }
    this.isSaving = true;
    const isNew = !this.currentJobId;
    const req$ = isNew
      ? this.jobSvc.createJob(this.buildPayload())
      : this.jobSvc.updateJob(this.currentJobId as string, this.buildPayload());

    req$.subscribe({
      next: (res) => {
        this.currentJobId = res.data._id;
        this.currentJobStatus = res.data.status;
        this.isSaving = false;
        this.isSaved = true;
        this.showToast(isNew ? "Job created ✓" : "Job saved ✓");
        this.loadStats();
      },
      error: (err) => {
        this.isSaving = false;
        this.showToast(err?.error?.message || "Save failed — check your connection");
      },
    });
  }

  private autosaveJob(): void {
    if (!this.currentJobId || !this.canSave || this.isSaving || this.gstError) return;
    this.jobSvc.updateJob(this.currentJobId, this.buildPayload()).subscribe({
      next: () => { this.isSaved = true; },
      error: () => { this.isSaved = false; },
    });
  }

  private applyJob(d: MarginJobRecord): void {
    this.suppressAutosave = true;
    this.currentJobId = d._id;
    this.currentJobStatus = d.status;
    this.jobName = d.jobName ?? "";
    this.setupCount = d.setupCount ?? 1;
    this.setupUnit = d.setupUnit ?? 0;
    this.shipping = d.shipping ?? 0;
    this.gstRate = d.gstRate ?? 18;
    this.discountPct = d.discountPct ?? 0;
    this.otherCost = d.otherCost ?? 0;
    this.paymentFeePct = d.paymentFeePct ?? 0;
    this.targetPct = d.targetPct ?? DEFAULT_TARGET_PCT;
    this.priceRounding = d.priceRounding ?? 1;
    this.idCounter = 0;
    this.rows = (d.rows || []).map((r) => ({
      id: `r${++this.idCounter}`,
      item: r.item ?? "", qty: r.qty ?? null, unitCost: r.unitCost ?? null, decoUnit: r.decoUnit ?? null,
      setup: r.setup ?? null, ship: r.ship ?? null, quoteUnit: r.quoteUnit ?? null,
    }));
    if (!this.rows.length) this.addRow();
    this.selectedId = this.rows[0].id;
    this.recalc();
    this.hasBilledCharges = this.summary.billedFees > 0;
    this.showAdjustments = this.hasAdjustments || this.summary.discountAmount > 0;
    this.suppressAutosave = false;
    this.isSaved = true;
  }

  loadJobFromDrawer(job: MarginJobRecord): void {
    this.isLoading = true;
    this.jobSvc.getJob(job._id).subscribe({
      next: (res) => {
        this.applyJob(res.data);
        this.drawerOpen = false;
        this.isLoading = false;
        this.showToast(`Loaded: ${res.data.jobName || "Untitled job"}`);
      },
      error: () => {
        this.isLoading = false;
        this.showToast("Failed to load job");
      },
    });
  }

  duplicateJob(job: MarginJobRecord, event: Event): void {
    event.stopPropagation();
    this.jobSvc.duplicateJob(job._id).subscribe({
      next: (res) => {
        this.applyJob(res.data);
        this.drawerOpen = false;
        this.showToast(`Duplicated as “${res.data.jobName}”`);
        this.loadStats();
      },
      error: () => this.showToast("Duplicate failed"),
    });
  }

  setJobStatus(job: MarginJobRecord, status: "draft" | "archived", event: Event): void {
    event.stopPropagation();
    this.jobSvc.setStatus(job._id, status).subscribe({
      next: () => {
        this.jobsList = this.jobsList.filter(j => j._id !== job._id);
        if (this.currentJobId === job._id) this.currentJobStatus = status;
        this.showToast(status === "archived" ? "Job archived" : "Job restored to drafts");
        this.loadStats();
      },
      error: () => this.showToast("Couldn’t change the job status"),
    });
  }

  toggleFinalised(): void {
    if (!this.currentJobId) return;
    const next = this.currentJobStatus === "finalised" ? "draft" : "finalised";
    this.jobSvc.setStatus(this.currentJobId, next).subscribe({
      next: () => {
        this.currentJobStatus = next;
        this.showToast(next === "finalised" ? "Job finalised ✓" : "Job moved back to draft");
        this.loadStats();
      },
      error: () => this.showToast("Couldn’t change the job status"),
    });
  }

  /* ════════════════════════════════════════
     DRAWER
     ═════════════════════════════════════════ */
  openDrawer(): void {
    this.drawerOpen = true;
    this.fetchJobsList();
  }

  closeDrawer(): void { this.drawerOpen = false; }

  setJobFilter(f: JobFilter): void {
    this.jobFilter = f;
    this.fetchJobsList();
  }

  fetchJobsList(): void {
    this.jobsListLoading = true;
    this.jobSvc.fetchJobs({
      q: this.jobSearchQuery.trim() || undefined,
      status: this.jobFilter === "active" ? undefined : this.jobFilter,
      limit: 50,
    }).subscribe({
      next: (res) => { this.jobsList = res.data; this.jobsListLoading = false; },
      error: () => { this.jobsListLoading = false; this.showToast("Couldn’t load saved jobs"); },
    });
  }

  onJobSearch(): void { this.search$.next(); }

  loadStats(): void {
    this.jobSvc.getStats().subscribe({
      next: (res) => { this.jobStats = res.data; },
      error: () => {},
    });
  }

  /** Product margin across the active saved jobs, without setup and shipping. */
  get statsPct(): number | null {
    const s = this.jobStats;
    return s && s.totalRevenue ? s.avgMarginPct : null;
  }

  /* ════════════════════════════════════════
     NEW / RESET
     ═════════════════════════════════════════ */
  private resetFields(): void {
    this.currentJobId = null;
    this.currentJobStatus = null;
    this.isSaved = false;
    this.rows = [];
    this.jobName = "";
    this.setupCount = 1;
    this.setupUnit = 0;
    this.shipping = 0;
    this.discountPct = 0;
    this.otherCost = 0;
    this.paymentFeePct = 0;
    this.gstRate = 18;
    this.targetPct = DEFAULT_TARGET_PCT;
    this.priceRounding = 1;
    this.hasBilledCharges = false;
    this.showAdjustments = false;
    this.addRow();
  }

  newJob(): void {
    this.resetFields();
    this.drawerOpen = false;
    this.showToast("New job started");
  }

  resetAll(): void {
    if (!confirm("Clear the calculator? Unsaved changes will be lost.")) return;
    this.resetFields();
    this.showToast("Calculator reset");
  }

  /* ════════════════════════════════════════
     CSV EXPORT
     ═════════════════════════════════════════ */
  exportCsv(): void {
    const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const m = (v: number | null) => (v === null ? "" : v.toFixed(2));
    const p = (v: number | null) => (v === null ? "" : `${(v * 100).toFixed(1)}%`);
    const s = this.summary;

    const headers = [
      "Product / Service", "Qty", "Unit Cost", "Print / Unit", "Product Cost / Unit", "Setup Cost", "Shipping Cost",
      "Total Order Cost", "Fully Loaded Cost / Unit", "Sell Price / Unit", "Revenue", "Product Gross Profit",
      "Product Gross Margin", "Order Profit", "Target Price",
    ];
    const lines = this.rows.map((r, i) => {
      const c = this.result.rows[i];
      return [
        q(r.item), c.qty, m(r.unitCost ?? 0), m(r.decoUnit ?? 0), m(c.productCostPerUnit), m(c.setup), m(c.ship),
        m(c.totalCost), m(c.costPerUnit), m(r.quoteUnit ?? 0), m(c.revenue), m(c.productProfit),
        p(c.productMarginPct), m(c.profit), m(c.targetPrice),
      ].join(",");
    });

    const name = this.jobName.trim() || "Untitled job";
    const line = (label: string, value: string) => [q(label), value].join(",");
    const summary = [
      "",
      line("Client / Job", q(name)),
      line(`Discount (${this.discountPct ?? 0}%)`, m(-s.discountAmount)),
      ...(s.billedFees ? [line("Setup and shipping billed to client", m(s.billedFees))] : []),
      ...(s.oneTimeCharged ? [line("Setup and shipping charged to client", m(s.oneTimeCharged))] : []),
      ...(s.otherCost ? [line("Other job costs charged to client", m(s.otherCost))] : []),
      ...(s.paymentFee ? [line("Payment fee charged to client", m(s.paymentFee))] : []),
      line("Total revenue (ex GST)", m(s.taxableValue)),
      line(`GST on products (${this.gstRate ?? 0}%)`, m(s.gstAmount)),
      line("Invoice total (incl. GST)", m(s.invoiceTotal)),
      line("Total product cost", m(s.productCost)),
      line("Setup cost", m(s.totalSetup)),
      line("Shipping cost", m(s.totalShip)),
      line("Other job costs", m(s.otherCost)),
      line(`Payment fee (${this.paymentFeePct ?? 0}%)`, m(s.paymentFee)),
      line("Total order cost", m(s.allInCost)),
      line("Fully loaded cost per unit", m(s.loadedCostPerUnit)),
      line("Product gross profit", m(s.productGrossProfit)),
      line("Product gross margin", p(s.productMarginPct)),
      line("Overall order profit", m(s.netProfit)),
      line("Target margin", p(this.target.marginPct)),
    ];

    // BOM so Excel opens ₹ and other UTF-8 text correctly.
    const csv = "﻿" + [headers.map(q).join(","), ...lines, ...summary].join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8;" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `margin-${name.replace(/[^\w-]+/g, "-").replace(/-+/g, "-")}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    this.showToast("CSV exported");
  }

  private showToast(msg: string, ms = 2500): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastMessage = msg;
    this.toastVisible = true;
    this.toastTimer = setTimeout(() => { this.toastVisible = false; }, ms);
  }
}
