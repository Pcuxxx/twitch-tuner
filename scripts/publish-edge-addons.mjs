#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import process from "node:process";

const API_ROOT = "https://api.addons.microsoftedge.microsoft.com/v1";
const apiKey = process.env.EDGE_ADDONS_API_KEY;
const clientId = process.env.EDGE_ADDONS_CLIENT_ID;
const productId = process.env.EDGE_ADDONS_PRODUCT_ID;
const zipPath = process.argv[2];

if (!apiKey || !clientId || !productId || !zipPath) {
  throw new Error("Missing required EDGE_ADDONS_API_KEY, EDGE_ADDONS_CLIENT_ID, EDGE_ADDONS_PRODUCT_ID or ZIP path.");
}
if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(productId)) {
  throw new Error("EDGE_ADDONS_PRODUCT_ID must be the Partner Center product GUID.");
}

const headers = {
  Authorization: `ApiKey ${apiKey}`,
  "X-ClientID": clientId
};

async function readResponse(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label} failed (HTTP ${response.status}): ${text.slice(0, 2000)}`);
  }
  try { return text ? JSON.parse(text) : {}; }
  catch { return { raw: text }; }
}

function operationIdFrom(response) {
  const location = response.headers.get("location");
  if (!location) throw new Error("Microsoft Add-ons API did not return a Location header for the accepted operation.");
  const operationId = new URL(location, API_ROOT).pathname.split("/").filter(Boolean).at(-1);
  if (!operationId) throw new Error("Could not read the Microsoft Add-ons operation ID.");
  return operationId;
}

async function waitForOperation(url, label) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const response = await fetch(url, { headers });
    const data = await readResponse(response, `${label} status check`);
    const status = String(data.status || data.operationStatus || "").toLowerCase();
    console.log(`${label}: ${status || "status not specified"} (${attempt + 1}/90)`);

    if (["succeeded", "success", "completed", "complete"].includes(status)) return data;
    if (["failed", "failure", "cancelled", "canceled"].includes(status)) {
      throw new Error(`${label} failed: ${JSON.stringify(data).slice(0, 3000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }
  throw new Error(`${label} timed out after 15 minutes. Check the submission in Partner Center.`);
}

const zip = await readFile(zipPath);
const uploadUrl = `${API_ROOT}/products/${productId}/submissions/draft/package`;
console.log(`Uploading Edge Add-ons package (${zip.length.toLocaleString()} bytes)…`);

const uploadResponse = await fetch(uploadUrl, {
  method: "POST",
  headers: { ...headers, "Content-Type": "application/zip" },
  body: zip
});
await readResponse(uploadResponse, "Package upload");
if (uploadResponse.status !== 202) {
  throw new Error(`Expected HTTP 202 from package upload, received ${uploadResponse.status}.`);
}
const uploadOperationId = operationIdFrom(uploadResponse);
await waitForOperation(
  `${uploadUrl}/operations/${encodeURIComponent(uploadOperationId)}`,
  "Package upload"
);

const submitUrl = `${API_ROOT}/products/${productId}/submissions`;
const publishResponse = await fetch(submitUrl, {
  method: "POST",
  headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify({
    notes: "Twitch Tuner update uploaded from the GitHub Actions release pipeline. Please validate player diagnostics, local chat filters, the explicit chat-disable toggle, and local JSON settings export/import. No test account is required."
  })
});
await readResponse(publishResponse, "Submission publish");
if (publishResponse.status !== 202) {
  throw new Error(`Expected HTTP 202 from submission publish, received ${publishResponse.status}.`);
}
const publishOperationId = operationIdFrom(publishResponse);
await waitForOperation(
  `${API_ROOT}/products/${productId}/submissions/operations/${encodeURIComponent(publishOperationId)}`,
  "Submission publish"
);

console.log("Microsoft Edge Add-ons accepted the submission. Certification and public rollout are controlled by Microsoft Partner Center.");
