import cron from "node-cron";
import { db } from "../config/db.js";
import * as model from "../models/nobuSettlementModel.js";
import * as client from "../3rd/nobu/services/nobuSettlementClient.js";

let started = false,
  cycleRunning = false,
  inquiryRunning = false;
const enabled = () => process.env.NOBU_DISBURSEMENT_ENABLED === "true";
const cents = (n) => {
  const s = String(n ?? "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [w, f = ""] = s.split(".");
  return BigInt(w) * 100n + BigInt(f.padEnd(2, "0"));
};
const referenceMatches = (item, data) =>
  data &&
  String(data.settlementReference) === String(item.settlement_reference) &&
  String(data.providerId) === String(item.id_provider) &&
  data.amount?.currency === "IDR" &&
  cents(data.amount.value) !== null &&
  cents(data.amount.value) === cents(item.net_amount);

async function applyResult(item, response) {
  const data = response?.data;
  if (!referenceMatches(item, data)) {
    await model.markReview(item.id_provider_settlement);
    console.error("[NOBU RESPONSE MISMATCH]", item.id_provider_settlement);
    return;
  }
  const status = String(data.status || "").toLowerCase();
  if (status === "success") {
    const result = await model.finalizeSuccess(
      item.id_provider_settlement,
      data.nobuReferenceNo || null,
    );
    console.log(
      "[NOBU SETTLEMENT SUCCESS]",
      item.id_provider_settlement,
      result,
    );
  } else if (status === "failed") {
    // Status failed dicatat final; retry wajib menggunakan referensi baru setelah investigasi.
    await db.query(
      `UPDATE provider_settlements ps SET ps.status='FAILED',
      ps.payout_reference=COALESCE(?, ps.payout_reference)
      WHERE ps.id_provider_settlement=? AND ps.status IN ('PROCESSING','SUBMITTED','REVIEW')
      AND EXISTS (SELECT 1 FROM orders o WHERE o.id_provider_settlement=ps.id_provider_settlement AND o.payment_method='NOBU_QRIS')
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id_provider_settlement=ps.id_provider_settlement AND (o.payment_method IS NULL OR o.payment_method<>'NOBU_QRIS'))`,
      [data.nobuReferenceNo || null, item.id_provider_settlement],
    );
    console.warn("[NOBU SETTLEMENT FAILED]", item.id_provider_settlement);
  } else if (status === "processing" || status === "pending") {
    // PROCESSING sudah diklaim dan tidak akan dikirim otomatis dengan referensi baru.
    console.log("[NOBU AWAITING RESULT]", item.id_provider_settlement, status);
  } else {
    await model.markReview(item.id_provider_settlement);
    console.warn("[NOBU UNKNOWN STATUS]", item.id_provider_settlement, status);
  }
}

export async function generateDailyNobuSettlements() {
  const result = await model.generateAllSettlements();
  for (const x of result.created)
    console.log(
      "[NOBU SETTLEMENT CREATED]",
      x.id_provider_settlement,
      x.id_provider,
      x.net_amount,
    );
  for (const e of result.errors)
    console.error("[NOBU SETTLEMENT GENERATE ERROR]", e.id_provider, e.message);
  return result;
}

export async function processPendingNobuSettlements() {
  if (!enabled()) {
    console.log("[NOBU] Transfer disabled");
    return;
  }
  const [rows] =
    await db.query(`SELECT ps.id_provider_settlement FROM provider_settlements ps
    WHERE ps.status='PENDING'
      AND EXISTS (SELECT 1 FROM orders o WHERE o.id_provider_settlement=ps.id_provider_settlement AND o.payment_method='NOBU_QRIS')
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id_provider_settlement=ps.id_provider_settlement AND (o.payment_method IS NULL OR o.payment_method<>'NOBU_QRIS'))
    ORDER BY ps.settlement_date ASC LIMIT 100`);
  for (const r of rows) {
    const id = Number(r.id_provider_settlement);
    try {
      if (!(await model.claimSettlement(id))) continue;
      const item = await model.getPayoutData(id);
      const response = await client.sendTransfer(item);
      await applyResult(item, response);
    } catch (err) {
      await model
        .markReview(id)
        .catch((e) => console.error("[NOBU MARK REVIEW]", e.message));
      console.error("[NOBU TRANSFER UNCERTAIN]", id, err.message);
    }
  }
}

export async function reconcileNobuSettlements() {
  if (!enabled() || inquiryRunning) return;
  inquiryRunning = true;
  try {
    const ids = await model.getReconciliationQueue();
    for (const id of ids) {
      try {
        const item = await model.getReconciliationPayoutData(id);
        if (!item) continue;
        let response = await client.getTransfer(item.settlement_reference);
        if (
          ["pending", "processing"].includes(
            String(response.data?.status || "").toLowerCase(),
          )
        ) {
          response = await client.checkTransfer(item.settlement_reference);
        }
        await applyResult(item, response);
      } catch (err) {
        // 404 dari middleware setelah timeout TIDAK dianggap aman untuk transfer ulang.
        console.error("[NOBU INQUIRY ERROR]", id, err.message);
      }
    }
  } finally {
    inquiryRunning = false;
  }
}

export async function runNobuSettlementCycle() {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    console.log("[NOBU SETTLEMENT START]", new Date().toISOString());
    await generateDailyNobuSettlements();
    await processPendingNobuSettlements();
    await reconcileNobuSettlements();
    console.log("[NOBU SETTLEMENT COMPLETE]");
  } catch (err) {
    console.error("[NOBU SETTLEMENT ERROR]", err);
  } finally {
    cycleRunning = false;
  }
}

export function startNobuSettlementCron() {
  if (started || process.env.NOBU_SETTLEMENT_CRON_ENABLED !== "true") return;
  started = true;
  const timezone = "Asia/Jakarta";
  cron.schedule(
    process.env.NOBU_SETTLEMENT_MAIN_CRON || "0 8 * * *",
    runNobuSettlementCycle,
    { timezone, noOverlap: true },
  );
  cron.schedule(
    process.env.NOBU_SETTLEMENT_RETRY_CRON || "0 10 * * *",
    runNobuSettlementCycle,
    { timezone, noOverlap: true },
  );
  cron.schedule(
    process.env.NOBU_SETTLEMENT_INQUIRY_CRON || "*/15 * * * *",
    reconcileNobuSettlements,
    { timezone, noOverlap: true },
  );

  console.log("[SETTLEMENT - NOBU] H+1 cron at 08:00 & 10:00 WIB");

  console.log("[SETTLEMENT - NOBU] inquiry every 15 minutes");
}
