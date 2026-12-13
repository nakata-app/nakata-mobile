// Post-upload TestFlight gate: wait for the uploaded build to leave PROCESSING,
// set the en-US "What to Test", and submit it to Beta App Review so the Public
// Beta external group actually receives it. Without this step every CI build
// stayed stuck in externalBuildState=READY_FOR_BETA_SUBMISSION and no tester
// ever saw it. usage: node tf-submit.js
// env: ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (full .p8 contents), GH_RUN_NUMBER
import { readFileSync, writeFileSync } from "node:fs";

const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 } = process.env;
if (!ASC_KEY_ID || !ASC_ISSUER_ID || !ASC_KEY_P8) {
  console.error("tf-submit: ASC_KEY_ID / ASC_ISSUER_ID / ASC_KEY_P8 missing, skipping submit");
  process.exit(1);
}
const APP_ID = "6828769384";
const WHATS_NEW = `Nakata build ${process.env.GH_RUN_NUMBER || ""}: chat, voice and bot improvements; same TestFlight beta as previous builds.`;
const pem = ASC_KEY_P8.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");

const key = await crypto.subtle.importKey("pkcs8", Buffer.from(pem, "base64"), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

async function token() {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "ES256", kid: ASC_KEY_ID, typ: "JWT" })}.${b64({ iss: ASC_ISSUER_ID, iat: now, exp: now + 900, aud: "appstoreconnect-v1" })}`;
  const sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(unsigned))).toString("base64url");
  return `${unsigned}.${sig}`;
}

async function api(method, path, body) {
  const res = await fetch(`https://api.appstoreconnect.apple.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json.errors?.map((e) => e.detail) ?? json).slice(0, 400)}`);
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Find this run's build: newest build of the app whose version == run number.
let build = null;
for (let i = 0; i < 40; i++) {
  const builds = await api("GET", `/v1/builds?filter%5Bapp%5D=${APP_ID}&sort=-uploadedDate&fields%5Bbuilds%5D=version,processingState,uploadedDate&limit=10`);
  build = builds.data.find((b) => String(b.attributes.version) === String(process.env.GH_RUN_NUMBER));
  if (build && build.attributes.processingState === "VALID") break;
  console.log(`waiting for build ${process.env.GH_RUN_NUMBER} (state: ${build?.attributes.processingState ?? "not uploaded yet"})...`);
  await sleep(30_000);
}
if (!build) throw new Error(`build ${process.env.GH_RUN_NUMBER} never appeared / never finished processing`);
console.log(`build ${build.attributes.version} VALID: ${build.id}`);

// 2. What to Test (en-US), required context for Beta App Review and testers.
const locs = await api("GET", `/v1/builds/${build.id}/betaBuildLocalizations`);
const loc = locs.data.find((d) => d.attributes.locale === "en-US");
if (loc) {
  await api("PATCH", `/v1/betaBuildLocalizations/${loc.id}`, { data: { type: "betaBuildLocalizations", id: loc.id, attributes: { whatsNew: WHATS_NEW } } });
} else {
  await api("POST", "/v1/betaBuildLocalizations", { data: { type: "betaBuildLocalizations", attributes: { locale: "en-US", whatsNew: WHATS_NEW }, relationships: { build: { data: { type: "builds", id: build.id } } } } });
}
console.log("whatsNew set");

// 3. Submit to Beta App Review. 409 with ENTITY_ALREADY_SUBMITTED or state
// READY_FOR_BETA_REVIEW means a submission already exists — recover it instead of failing.
const stateRes = await api("GET", `/v1/buildBetaDetails?filter%5Bbuild%5D=${build.id}&fields%5BbuildBetaDetails%5D=externalBuildState`);
const externalState = stateRes.data[0].attributes.externalBuildState;
console.log(`externalBuildState: ${externalState}`);
if (externalState !== "READY_FOR_BETA_SUBMISSION") {
  console.log(`nothing to submit (state ${externalState})`);
  process.exit(0);
}
try {
  await api("POST", "/v1/betaAppReviewSubmissions", { data: { type: "betaAppReviewSubmissions", relationships: { build: { data: { type: "builds", id: build.id } } } } });
  console.log("submitted to Beta App Review");
} catch (e) {
  if (/ENTITY_ALREADY_SUBMITTED|already/i.test(String(e.message))) {
    console.log("submission already exists, continuing");
  } else {
    throw e;
  }
}

// 4. Membership in the external "Public Beta" group is a separate act: Beta
// App Review approval alone left builds 62–66 outside the group (external
// testers stayed on build 25). Add the build to every external beta group
// (public-link / non-all-builds group) that does not already hold it.
const groups = await api("GET", `/v1/apps/${APP_ID}/betaGroups?fields%5BbetaGroups%5D=name,hasAccessToAllBuilds,publicLinkEnabled`);
const external = groups.data.filter((g) => g.attributes && g.attributes.hasAccessToAllBuilds !== true);
for (const g of external) {
  // Build-side relationship GET is not permitted for this key; check from the group side.
  let holds = [];
  try {
    holds = (await api("GET", `/v1/betaGroups/${g.id}/relationships/builds`)).data;
  } catch { /* treat as unknown; POST below is idempotent */ }
  if (holds.some((m) => m.id === build.id)) {
    console.log(`${g.attributes.name}: already has this build`);
    continue;
  }
  const res = await fetch(`https://api.appstoreconnect.apple.com/v1/betaGroups/${g.id}/relationships/builds`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ data: [{ type: "builds", id: build.id }] }),
  });
  console.log(`${g.attributes.name}: build ${build.attributes.version} add → HTTP ${res.status}`);
  if (!res.ok && res.status !== 409) console.log(JSON.stringify(await res.json()).slice(0, 300));
}
writeFileSync(`${process.env.RUNNER_TEMP || "/tmp"}/tf-submitted.txt`, build.id);
