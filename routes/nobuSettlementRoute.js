import express from "express";
import { db } from "../config/db.js";

import { verifyToken } from "../middleware/auth.js";
import { getBankAccountByProvider } from "../models/providerBankAccountModel.js";
import { DANA_BENEFICIARY_BANKS } from "../data/danaBeneficiaryBanks.js";

import * as client from "../3rd/nobu/services/nobuSettlementClient.js";

import {
  generateDailyNobuSettlements,
  reconcileNobuSettlements,
  runNobuSettlementCycle,
} from "../jobs/nobuSettlementCron.js";

const router = express.Router();

const adminRoles = new Set(["ADMIN", "SUPER_ADMIN", "SUPERADMIN"]);

// ============================================================
// ADMIN ACCESS CHECK
// ============================================================

const checkPlatformAdmin = async (req, res, next) => {
  try {
    const idUser = Number(req.user?.id_user);

    if (!Number.isSafeInteger(idUser) || idUser <= 0) {
      return res.status(403).json({
        success: false,
        message: "Akses khusus administrator platform.",
      });
    }

    const [rows] = await db.query(
      `
        SELECT
          u.id_user,
          u.status_user,
          ur.name_user_role
        FROM users u
        INNER JOIN user_roles ur
          ON ur.id_user_role = u.id_user_role
        WHERE u.id_user = ?
        LIMIT 1
      `,
      [idUser],
    );

    const admin = rows[0];

    if (!admin) {
      return res.status(403).json({
        success: false,
        message: "Akun administrator tidak ditemukan.",
      });
    }

    if (String(admin.status_user).trim().toUpperCase() !== "ACTIVE") {
      return res.status(403).json({
        success: false,
        message: "Akun administrator tidak aktif.",
      });
    }

    const role = String(admin.name_user_role).trim().toUpperCase();

    if (!adminRoles.has(role)) {
      return res.status(403).json({
        success: false,
        message: "Anda tidak memiliki izin mengelola settlement Nobu.",
      });
    }

    return next();
  } catch (error) {
    console.error("[NOBU SETTLEMENT ADMIN CHECK]", error);

    return res.status(500).json({
      success: false,
      message: "Gagal memeriksa hak akses administrator.",
    });
  }
};

// ============================================================
// ADMIN-ONLY ROUTES
// ============================================================

router.use("/nobu-settlement", verifyToken);
// router.use(checkPlatformAdmin);

// ============================================================
// LOCAL DEVELOPMENT ACCESS GUARD
// ============================================================

router.use("/nobu-settlement", (req, res, next) => {
  if (process.env.NOBU_SETTLEMENT_DEV_API !== "true") {
    return res.status(403).json({
      success: false,
      message: "Nobu Settlement API belum diaktifkan",
    });
  }

  const allowedOrigins = new Set([
    "http://localhost:5173",
    "http://localhost:3000",
    "http://127.0.0.1:5173",
    "http://127.0.0.1:3000",
    "https://health.stiqr.id",
  ]);

  const allowedLocalIPs = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

  const requestOrigin = req.get("origin");
  const remoteAddress = req.socket.remoteAddress;

  const isLocalRequest = allowedLocalIPs.has(remoteAddress);

  const isAllowedOrigin =
    typeof requestOrigin === "string" && allowedOrigins.has(requestOrigin);

  if (!isLocalRequest && !isAllowedOrigin) {
    return res.status(403).json({
      success: false,
      message: "Akses Nobu Settlement tidak diizinkan",
    });
  }

  return next();
});

// ============================================================
// RESPONSE HANDLER
// ============================================================

const wrap = (fn) => async (req, res) => {
  try {
    const data = await fn(req);

    return res.json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("[NOBU SETTLEMENT ROUTE]", error.message);

    const status =
      Number.isInteger(error.httpStatus) &&
      error.httpStatus >= 400 &&
      error.httpStatus < 500
        ? error.httpStatus
        : 500;

    return res.status(status).json({
      success: false,
      message: error.message,
    });
  }
};

// ============================================================
// HELPER
// ============================================================

const parseId = (id) => {
  if (!/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(Number(id))) {
    throw new Error("ID provider tidak valid");
  }

  return Number(id);
};

// ============================================================
// GET ALL REGISTERED NOBU PROVIDERS
// ============================================================

router.get(
  "/nobu-settlement/providers",
  wrap(async () => {
    return client.listProviders();
  }),
);

// ============================================================
// REGISTER / SYNC PROVIDER TO NOBU MIDDLEWARE
// ============================================================

router.post(
  "/nobu-settlement/providers/:id/sync",
  wrap(async (req) => {
    const id = parseId(req.params.id);

    const account = await getBankAccountByProvider(id);

    if (
      !account ||
      account.is_active !== "TRUE" ||
      account.verification_status !== "VERIFIED"
    ) {
      throw new Error("Rekening Health belum aktif atau VERIFIED");
    }

    const method = String(req.body?.method || "").toLowerCase();

    if (!["bifast", "intrabank"].includes(method)) {
      throw new Error("method wajib bifast atau intrabank");
    }

    const payload = {
      name: account.name_provider,
      method,
      accountNo: String(account.account_number),
      accountName: String(account.account_holder_name),
    };

    if (method === "bifast") {
      const codes = DANA_BENEFICIARY_BANKS.filter(
        (bank) =>
          bank.bank_code === String(account.bank_code) && bank.swift_code,
      ).map((bank) => bank.swift_code.toUpperCase());

      const unique = [...new Set(codes)];

      if (
        unique.length !== 1 ||
        !/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(unique[0])
      ) {
        throw new Error(
          "SWIFT bank tidak tersedia atau ambigu. Konfirmasi bank ke middleware.",
        );
      }

      payload.bankCode = unique[0];
    } else {
      const codes = String(process.env.NOBU_INTRABANK_CODES || "")
        .split(",")
        .map((code) => code.trim())
        .filter(Boolean);

      if (!codes.includes(String(account.bank_code))) {
        throw new Error("Bank bukan Nobu menurut NOBU_INTRABANK_CODES");
      }
    }

    return client.putProvider(id, payload);
  }),
);

// ============================================================
// GET NOBU SETTLEMENT HISTORY
// ============================================================

router.get(
  "/nobu-settlement/history",
  wrap(async () => {
    const [rows] = await db.query(
      `
        SELECT ps.*
        FROM provider_settlements ps
        WHERE EXISTS (
          SELECT 1
          FROM orders o
          WHERE
            o.id_provider_settlement =
              ps.id_provider_settlement
            AND o.payment_method = 'NOBU_QRIS'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM orders o
          WHERE
            o.id_provider_settlement =
              ps.id_provider_settlement
            AND (
              o.payment_method IS NULL
              OR o.payment_method <> 'NOBU_QRIS'
            )
        )
        ORDER BY ps.id_provider_settlement DESC
        LIMIT 100
      `,
    );

    return rows;
  }),
);

// ============================================================
// GET NOBU TRANSFER STATUS
// ============================================================

router.get(
  "/nobu-settlement/transfer/:reference",
  wrap(async (req) => {
    const reference = String(req.params.reference);

    const [rows] = await db.query(
      `
        SELECT ps.id_provider_settlement
        FROM provider_settlements ps
        WHERE ps.settlement_reference = ?
        AND EXISTS (
          SELECT 1
          FROM orders o
          WHERE
            o.id_provider_settlement =
              ps.id_provider_settlement
            AND o.payment_method = 'NOBU_QRIS'
        )
        AND NOT EXISTS (
          SELECT 1
          FROM orders o
          WHERE
            o.id_provider_settlement =
              ps.id_provider_settlement
            AND (
              o.payment_method IS NULL
              OR o.payment_method <> 'NOBU_QRIS'
            )
        )
        LIMIT 1
      `,
      [reference],
    );

    if (!rows.length) {
      throw new Error("Referensi tidak ditemukan dalam settlement Nobu");
    }

    return client.getTransfer(reference);
  }),
);

// ============================================================
// GENERATE NOBU SETTLEMENT - NO BANK TRANSFER
// ============================================================

router.post(
  "/nobu-settlement/generate",
  wrap(async () => {
    return generateDailyNobuSettlements();
  }),
);

// ============================================================
// RUN NOBU SETTLEMENT - EXECUTE BANK TRANSFER
// ============================================================

router.post(
  "/nobu-settlement/run",
  wrap(async () => {
    if (process.env.NOBU_DISBURSEMENT_ENABLED !== "true") {
      throw new Error("Nobu transfer disabled");
    }

    await runNobuSettlementCycle();

    return {
      message: "Siklus selesai (lihat log)",
    };
  }),
);

// ============================================================
// RECONCILE NOBU SETTLEMENT
// ============================================================

router.post(
  "/nobu-settlement/reconcile",
  wrap(async () => {
    await reconcileNobuSettlements();

    return {
      message: "Reconciliation selesai (lihat log)",
    };
  }),
);

export default router;
