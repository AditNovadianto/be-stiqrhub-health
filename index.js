import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { db } from "./config/db.js";
import authUserRoute from "./routes/authUserRoute.js";
import authCustomerRoute from "./routes/authCustomerRoute.js";
import authProviderUserRoute from "./routes/authProviderUserRoute.js";
import providerRoute from "./routes/providerRoute.js";
import serviceRoute from "./routes/serviceRoute.js";
import detailServiceRoute from "./routes/detailServiceRoute.js";
import orderRoute from "./routes/orderRoute.js";
import healthPassesRoute from "./routes/healthPassesRoute.js";
import balanceRoute from "./routes/balanceRoute.js";
import providerCategoryRoute from "./routes/providerCategoryRoute.js";
import providerRoleRoute from "./routes/providerRoleRoute.js";
import locationRoute from "./routes/locationRoute.js";
import guestRoute from "./routes/guestRoute.js";
import providerGroupRoute from "./routes/providerGroupRoute.js";
import providerBankAccountRoute from "./routes/providerBankAccountRoute.js";
import providerSettlementRoute from "./routes/providerSettlementRoute.js";
import userRoleRoute from "./routes/userRoleRoute.js";
import bankCatalogRoute from "./routes/bankCatalogRoute.js";
import nobuSettlementRoute from "./routes/nobuSettlementRoute.js";

// Cron Job
import { startProviderSettlementCron } from "./jobs/providerSettlementCron.js";
import { startNobuSettlementCron } from "./jobs/nobuSettlementCron.js";

// Dana Route
import danaRoute from "./3rd/dana/routes/danaRoute.js";
import danaPaymentRoute from "./3rd/dana/routes/danaPaymentRoute.js";
import { finishNotify } from "./3rd/dana/controllers/danaPaymentController.js";
import { transferBankNotify } from "./3rd/dana/controllers/danaDisbursementNotifyController.js";

// Nobu Route
import nobuQrisRoute from "./3rd/nobu/routes/nobuQrisRoute.js";

dotenv.config();

const app = express();
app.use(cors());
app.use(
  express.json({
    verify: (req, res, buffer) => {
      req.rawBody = buffer.toString("utf8");
    },
  }),
);

const PORT = process.env.PORT || 3000;

// Test database SQL connection
async function testDBConnection() {
  try {
    await db.query("SELECT 1");
    console.log("✅ Database SQL connected successfully!");
    return true;
  } catch (error) {
    console.error("❌ Failed to connect to the database:", error.message);
    return false;
  }
}

testDBConnection();
//

app.get("/", (req, res) => {
  res.send("Welcome to the StiqrHub Health 2026 API");
});

app.use(authUserRoute);
app.use(authCustomerRoute);
app.use(authProviderUserRoute);
app.use(providerRoute);
app.use(serviceRoute);
app.use(detailServiceRoute);
app.use(orderRoute);
app.use(healthPassesRoute);
app.use(balanceRoute);
app.use(providerCategoryRoute);
app.use(providerRoleRoute);
app.use(userRoleRoute);
app.use(locationRoute);
app.use(guestRoute);
app.use(providerGroupRoute);
app.use(providerBankAccountRoute);
app.use(providerSettlementRoute);
app.use(bankCatalogRoute);
app.use(nobuSettlementRoute);

// Dana Route
app.use("/api/dana", danaRoute);
app.use("/api/dana/payment", danaPaymentRoute);

app.post("/v1.0/debit/notify", finishNotify);

app.post("/v1.0/debit/emoney/transfer-bank/notify.htm", transferBankNotify);

// Nobu Route
app.use("/api/nobu/qris", nobuQrisRoute);

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);

  startProviderSettlementCron();
  startNobuSettlementCron();
});
