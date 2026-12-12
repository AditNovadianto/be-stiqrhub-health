import "dotenv/config";

const base = () => {
  const url = new URL(
    process.env.NOBU_SETTLEMENT_BASE_URL ||
      `${String(process.env.MIDDLEWARE_API_URL_DEV || "").replace(/\/+$/, "")}/settlement`,
  );
  if (url.protocol !== "https:")
    throw new Error("Middleware Settlement wajib HTTPS");
  return url.href.replace(/\/+$/, "");
};

export class NobuSettlementHttpError extends Error {
  constructor(message, httpStatus = null, response = null) {
    super(message);
    this.httpStatus = httpStatus;
    this.response = response;
  }
}

async function call(method, path, payload) {
  const apiKey = process.env.NOBU_SETTLEMENT_API_KEY;
  if (!apiKey) throw new Error("NOBU_SETTLEMENT_API_KEY belum diisi");
  const timeout = Number(process.env.NOBU_SETTLEMENT_TIMEOUT_MS || 30000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: {
        "X-API-Key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: controller.signal,
    });
    const raw = await res.text();
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new NobuSettlementHttpError(
        "Response middleware bukan JSON",
        res.status,
      );
    }
    if (!res.ok)
      throw new NobuSettlementHttpError(
        body?.message ||
          body?.responseMessage ||
          `Middleware HTTP ${res.status}`,
        res.status,
        body,
      );
    return { httpStatus: res.status, body, data: body.data };
  } catch (err) {
    if (err.name === "AbortError")
      throw new NobuSettlementHttpError(
        "Timeout middleware: hasil transfer belum pasti",
      );
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const listProviders = () => call("GET", "/providers");
export const putProvider = (id, payload) =>
  call("PUT", `/providers/${encodeURIComponent(id)}`, payload);
export const getTransfer = (ref) =>
  call("GET", `/provider-transfer/${encodeURIComponent(ref)}`);
export const checkTransfer = (ref) =>
  call("POST", `/provider-transfer/${encodeURIComponent(ref)}/check-status`);
export const sendTransfer = (settlement) => {
  const amount = String(settlement.net_amount);
  if (!/^\d+(?:\.\d{1,2})?$/.test(amount) || Number(amount) <= 0)
    throw new Error("Nominal tidak valid");
  return call("POST", "/provider-transfer", {
    settlementReference: settlement.settlement_reference,
    providerId: settlement.id_provider,
    amount: { value: Number(amount).toFixed(2), currency: "IDR" },
  });
};
