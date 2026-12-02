// Licença: ativação e verificação de comprovantes assinados pelo servidor.
// Compartilhado entre popup, background e content script (por isso só "var" e "function" no topo).
var RENEW_MS = 12 * 3600 * 1000; // renova o comprovante depois de 12h
var _licPub = null;

function licB64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function licConfigured() {
  return LICENSE_CONFIG.publicKey && !/^COLE_AQUI/.test(LICENSE_CONFIG.publicKey) && !/SEU-PROJETO/.test(LICENSE_CONFIG.supabaseUrl);
}

function licPublicKey() {
  if (!_licPub) {
    _licPub = crypto.subtle.importKey(
      "spki",
      licB64ToBytes(LICENSE_CONFIG.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
  }
  return _licPub;
}

async function getDeviceId() {
  const { deviceId } = await chrome.storage.local.get("deviceId");
  if (deviceId) return deviceId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ deviceId: id });
  return id;
}

// Confere assinatura, computador, validade, tempo offline e relógio. Não acessa a internet.
async function verifyToken(token, deviceId, now, lastSeen) {
  now = now == null ? Date.now() : now;
  try {
    if (!token || !token.payload || !token.signature) return { ok: false, reason: "no_license" };
    if (!licConfigured()) return { ok: false, reason: "not_configured" };
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await licPublicKey(),
      licB64ToBytes(token.signature),
      new TextEncoder().encode(token.payload)
    );
    if (!valid) return { ok: false, reason: "bad_signature" };
    const p = JSON.parse(token.payload);
    if (p.deviceId !== deviceId) return { ok: false, reason: "device_mismatch" };
    if (now >= p.expiresAt) return { ok: false, reason: "expired", payload: p };
    if (now < p.issuedAt - 5 * 60000 || (lastSeen && now < lastSeen - 10 * 60000)) return { ok: false, reason: "clock", payload: p };
    if (now >= p.graceUntil) return { ok: false, reason: "offline_too_long", payload: p };
    return { ok: true, payload: p };
  } catch (e) {
    return { ok: false, reason: "error" };
  }
}

async function getLicense() {
  const { license, lastSeen } = await chrome.storage.local.get(["license", "lastSeen"]);
  const now = Date.now();
  const r = await verifyToken(license, await getDeviceId(), now, lastSeen);
  if (r.ok && (!lastSeen || now - lastSeen > 60000)) await chrome.storage.local.set({ lastSeen: now });
  return r;
}

var LICENSE_FATAL = ["not_found", "revoked", "expired", "device_mismatch"];

async function callServer(action, key) {
  if (!licConfigured()) return { ok: false, error: "not_configured" };
  const deviceId = await getDeviceId();
  const headers = { "Content-Type": "application/json" };
  if (LICENSE_CONFIG.anonKey) {
    headers.apikey = LICENSE_CONFIG.anonKey;
    headers.Authorization = "Bearer " + LICENSE_CONFIG.anonKey;
  }
  let resp;
  try {
    resp = await fetch(`${LICENSE_CONFIG.supabaseUrl}/functions/v1/${LICENSE_CONFIG.functionName}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action, key, deviceId }),
    });
  } catch (e) {
    return { ok: false, error: "network" };
  }
  let data = {};
  try { data = await resp.json(); } catch (e) {}
  if (!resp.ok || !data.payload) {
    const err = data.error || "server";
    return { ok: false, error: err, fatal: LICENSE_FATAL.includes(err) };
  }
  const check = await verifyToken(data, deviceId, Date.now(), 0);
  if (!check.ok) return { ok: false, error: check.reason };
  await chrome.storage.local.set({ license: data, licenseKey: key, lastSeen: Date.now() });
  return { ok: true, payload: check.payload };
}

async function renewLicense() {
  const { licenseKey } = await chrome.storage.local.get("licenseKey");
  if (!licenseKey) return { ok: false, error: "no_license", fatal: true };
  const r = await callServer("check", licenseKey);
  if (r.fatal) await chrome.storage.local.remove("license");
  return r;
}

function licenseMessage(code) {
  const m = {
    no_license: "Digite sua key para ativar.",
    not_configured: "Extensão sem configuração de licença (edite o config.js).",
    not_found: "Key não encontrada. Confira se digitou certo.",
    revoked: "Esta key foi cancelada. Fale com o vendedor.",
    expired: "Sua licença expirou. Peça uma key nova para renovar.",
    device_mismatch: "Esta key já está ativada em outro computador.",
    network: "Não consegui falar com o servidor de licenças. Verifique a internet.",
    offline_too_long: "Ficou muito tempo sem validar a licença. Conecte à internet e abra o popup.",
    clock: "O relógio do computador parece ter sido alterado. Conecte à internet e abra o popup.",
    bad_signature: "Licença inválida. Ative novamente.",
    server: "Erro no servidor de licenças. Tente de novo em instantes.",
    bad_request: "Key em formato inválido.",
    error: "Erro ao validar a licença.",
  };
  return m[code] || "Licença inválida (" + code + ").";
}
