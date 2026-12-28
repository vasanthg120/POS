'use strict';
const mongoose = require('mongoose');

/* ── Line Item (embedded) ── */
// Per-unit costs: unitCost, decoUnit (printing / production).
// One-time costs, charged once for this record: setup, ship.
// Price: quoteUnit (selling price per unit). All ₹, ex GST, never negative.
const LineItemSchema = new mongoose.Schema({
  item      : { type: String, default: '', maxlength: 200 },
  qty       : { type: Number, default: 0, min: 0 },
  unitCost  : { type: Number, default: 0, min: 0 },
  decoUnit  : { type: Number, default: 0, min: 0 },
  setup     : { type: Number, default: 0, min: 0 },
  ship      : { type: Number, default: 0, min: 0 },
  quoteUnit : { type: Number, default: 0, min: 0 },
}, { _id: false });

/* ── Snapshot of summary (stored so list view needs no recalc) ── */
const SummarySchema = new mongoose.Schema({
  totalQty       : { type: Number, default: 0 },
  totalCog       : { type: Number, default: 0 },
  totalDecoCost  : { type: Number, default: 0 },
  totalSetup     : { type: Number, default: 0 },
  totalShip      : { type: Number, default: 0 },
  totalCost      : { type: Number, default: 0 },
  totalQuote     : { type: Number, default: 0 },
  totalMargin    : { type: Number, default: 0 },
  totalMarginPct : { type: Number, default: 0 },
  subtotal       : { type: Number, default: 0 },
  inclDelivery   : { type: Number, default: 0 },
  setupTotal     : { type: Number, default: 0 },
  grandTotal     : { type: Number, default: 0 },
  profitSubtotal : { type: Number, default: 0 },
  incGst         : { type: Number, default: 0 },
  overallMarginPct: { type: Number, default: 0 },

  // Added with the margin engine (services/marginCalc.service.js).
  // Margins here are ON COST (profit ÷ cost). The older totalMarginPct /
  // overallMarginPct above stay profit ÷ revenue.
  // Undefined metrics (e.g. margin with no cost) are stored as null.
  lineCost        : { type: Number, default: 0 },
  lineRevenueGross: { type: Number, default: 0 },
  discountAmount  : { type: Number, default: 0 },
  lineRevenue     : { type: Number, default: 0 },
  lineProfit      : { type: Number, default: 0 },
  lineMarginPct   : { type: Number, default: null },
  setupFees       : { type: Number, default: 0 },
  shippingFee     : { type: Number, default: 0 },
  taxableValue    : { type: Number, default: 0 },
  gstAmount       : { type: Number, default: 0 },
  invoiceTotal    : { type: Number, default: 0 },
  otherCost       : { type: Number, default: 0 },
  paymentFee      : { type: Number, default: 0 },
  allInCost       : { type: Number, default: 0 },
  netProfit       : { type: Number, default: 0 },
  marginPct       : { type: Number, default: null },
  breakEvenTaxable: { type: Number, default: null },
  lossRows        : { type: Number, default: 0 },
  unpricedRows    : { type: Number, default: 0 },

  // Product-level vs order-level split. No defaults: absent on jobs not saved
  // since these were added, rather than a misleading 0.
  productCost       : Number,
  productGrossProfit: Number,
  productMarginPct  : Number,
  oneTimeCost       : Number,
  loadedCostPerUnit : Number,
  billedFees        : Number,
  oneTimeCharged    : Number,
}, { _id: false });

/* ── Main Job Schema ── */
const MarginJobSchema = new mongoose.Schema({
  // Multi-tenant: stored as Mixed to support ObjectId tenants and string roles (SUPERADMIN)
  // Mixed type: accepts ObjectId for tenants OR plain strings (e.g. 'SUPERADMIN')
  tenantId    : { type: mongoose.Schema.Types.Mixed, required: true, index: true },
  createdBy   : { type: mongoose.Schema.Types.Mixed, required: true },

  // Job meta
  jobName     : { type: String, default: '', trim: true },
  status      : { type: String, enum: ['draft', 'finalised', 'archived'], default: 'draft', index: true },
  tags        : [{ type: String, trim: true }],
  notes       : { type: String, default: '', trim: true },

  // Job config — charges BILLED TO THE CLIENT (revenue) on jobs saved by an
  // earlier version. New jobs leave them at 0: what the client pays is the
  // selling price, and setup / shipping costs are on the line items.
  setupCount  : { type: Number, default: 1, min: 0 },     // number of screens / setups billed
  setupUnit   : { type: Number, default: 0, min: 0 },     // setup fee billed per screen (₹)
  shipping    : { type: Number, default: 0, min: 0 },     // shipping / delivery billed (₹)
  gstRate     : { type: Number, default: 18, min: 0, max: 100 },
  discountPct : { type: Number, default: 0, min: 0, max: 100 },   // job discount on line items

  // Job-level costs not on any line item.
  otherCost     : { type: Number, default: 0, min: 0 },           // design, packaging, courier… (₹)
  paymentFeePct : { type: Number, default: 0, min: 0, max: 20 },  // gateway fee on the collected amount

  // Target margin on cost, in % (70 = cost + 70%).
  targetPct     : { type: Number, default: 50, min: 0, max: 1000 },
  priceRounding : { type: Number, enum: [0.01, 1, 5, 10], default: 1 },

  // Line items
  rows        : [LineItemSchema],

  // Calculated snapshot (updated on every save)
  summary     : { type: SummarySchema, default: () => ({}) },

  // Soft delete
  deletedAt   : { type: Date, default: null },

}, { timestamps: true });

/* ── Indexes ── */
MarginJobSchema.index({ tenantId: 1, createdAt: -1 });
MarginJobSchema.index({ tenantId: 1, status: 1 });
MarginJobSchema.index({ tenantId: 1, jobName: 'text' });

/* ── Virtuals ── */
MarginJobSchema.virtual('isDeleted').get(function () {
  return !!this.deletedAt;
});

/* ── Query helpers: exclude soft-deleted by default ── */
MarginJobSchema.pre(/^find/, function (next) {
  if (this.getFilter().deletedAt === undefined) {
    this.where({ deletedAt: null });
  }
  next();
});

const MarginJob = mongoose.model('MarginJob', MarginJobSchema);
module.exports = MarginJob;