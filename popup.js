const $ = (id) => document.getElementById(id);
const TEXT_FIELDS = ["numbers", "versions", "partsOpen", "partsBody", "partsClose", "mainText", "mode",
  "minDelay", "maxDelay", "dailyLimit", "batchSize", "pauseMin", "pauseMax", "startHour", "endHour",
  "warmStart", "warmStep", "historyDays", "startAt"];
const CHECK_FIELDS = ["optOut", "consent", "twoStep", "warmOn", "typing"];
const num = (v, def, min) => Math.max(min, +v || def);
const setStatus = (t) => ($("status").textContent = t);

function readForm() {
  const f = {};
  for (const id of TEXT_FIELDS) f[id] = $(id).value;
  for (const id of CHECK_FIELDS) f[id] = $(id).checked;
  return f;
}

function toggleUI() {
  const partes = $("mode").value === "partes";
  $("versionsBox").style.display = partes ? "none" : "";
  $("partsBox").style.display = partes ? "" : "none";
  $("mainBox").style.display = $("twoStep").checked ? "" : "none";
  $("warmBox").style.display = $("warmOn").checked ? "" : "none";
}

function saveForm() {
  chrome.storage.local.set({ form: readForm() });
}

async function ensureWhatsAppTab() {
  const tabs = await chrome.tabs.query({ url: "https://web.whatsapp.com/*" });
  if (tabs.length) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    try {
      await chrome.scripting.executeScript({ target: { tabId: tabs[0].id }, files: ["config.js", "license.js", "content.js"] });
    } catch (e) {
      setStatus("Não consegui acessar a aba do WhatsApp. Dê F5 nela e clique em Iniciar de novo.");
    }
  } else {
    await chrome.tabs.create({ url: "https://web.whatsapp.com/" });
  }
}

async function render() {
  const { state, info, usage, report } = await chrome.storage.local.get(["state", "info", "usage", "report"]);
  if (!state) return;
  const q = state.queue || [];
  const count = (st) => q.filter((i) => i.status === st).length;
  const today = new Date().toLocaleDateString("sv-SE");
  const todayCount = (usage && usage.days && usage.days[today]) || 0;
  const limit = effectiveLimit(state, usage, today);
  const versions = {};
  for (const r of report || []) if (r.status === "enviado" && r.version) versions[r.version] = (versions[r.version] || 0) + 1;
  const vtxt = Object.keys(versions).length ? " — versões: " + Object.entries(versions).map(([k, v]) => `${k}=${v}`).join(", ") : "";
  setStatus(
    `${state.running ? "Rodando" : "Parado"}${state.stage === 2 ? " (etapa 2)" : ""} — ${count("enviado")} enviados, ${count("falhou")} falhas, ` +
    `${count("optout") + count("sem resposta")} ignorados, ${count("pendente")} pendentes — hoje: ${todayCount}/${limit === Infinity ? "∞" : limit}` +
    vtxt + (info ? ` — ${info}` : "")
  );
  $("log").innerHTML = q
    .map((i) => {
      const cls = i.status === "enviado" ? "ok" : i.status === "falhou" ? "fail" : "wait";
      return `<div class="${cls}">${i.phone} ${i.name ? "(" + i.name + ")" : ""} ${i.version ? "[" + i.version + "]" : ""} — ${i.status}</div>`;
    })
    .join("");
}

async function init() {
  const { form, optout } = await chrome.storage.local.get(["form", "optout"]);
  if (form) {
    for (const id of TEXT_FIELDS) if (form[id] !== undefined) $(id).value = form[id];
    for (const id of CHECK_FIELDS) if (form[id] !== undefined) $(id).checked = form[id];
  }
  $("blocklist").value = (optout || []).join("\n");
  toggleUI();
  render();
}

$("file").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const rows = /\.xlsx$/i.test(file.name) ? await readXlsx(await file.arrayBuffer()) : parseCsvRows(await file.text());
    if (!rows.length) { setStatus("O arquivo está vazio."); return; }
    $("numbers").value = rows.map((r) => r.map((c) => String(c == null ? "" : c).replace(/[,;\t\r\n]/g, " ").trim()).join(",")).join("\n");
    saveForm();
    setStatus(`${rows.length} linhas importadas. Confira a lista antes de iniciar.`);
  } catch (err) {
    setStatus("Não consegui ler o arquivo (" + err.message + "). Tente salvar como CSV.");
  }
  e.target.value = "";
};

$("start").onclick = async () => {
  const lic = await getLicense();
  if (!lic.ok) { await showLicense(lic); return; }
  const f = readForm();
  if (!f.consent) { setStatus("Marque a confirmação de que os contatos autorizaram o recebimento."); return; }

  const blocked = new Set($("blocklist").value.split(/\r?\n/).map(normalizePhone).filter((p) => p.length >= 12));
  const { history } = await chrome.storage.local.get("history");
  const { queue, skippedOptOut, skippedHistory } = parseContacts(f.numbers, blocked, history || {}, +f.historyDays || 0);

  const versions = splitBlocks(f.versions);
  const parts = { open: splitBlocks(f.partsOpen), body: splitBlocks(f.partsBody), close: splitBlocks(f.partsClose) };
  const ok = f.mode === "partes" ? parts.body.length > 0 : versions.length > 0;
  if (!queue.length) { setStatus("Nenhum contato válido para enviar (veja opt-out e histórico)."); return; }
  if (!ok) { setStatus(f.mode === "partes" ? "Preencha ao menos um corpo de mensagem." : "Escreva ao menos uma versão da mensagem."); return; }

  const minDelay = num(f.minDelay, 20, 5);
  const pauseMin = num(f.pauseMin, 5, 1);
  let startHour = Math.min(23, Math.max(0, +f.startHour || 0));
  let endHour = Math.min(24, Math.max(1, +f.endHour || 24));
  if (endHour <= startHour) { startHour = 8; endHour = 20; }
  const startAt = f.startAt ? new Date(f.startAt).getTime() : 0;

  await chrome.storage.local.remove("lock");
  await chrome.storage.local.set({
    form: f,
    optout: [...blocked],
    report: [],
    state: {
      running: true, stage: 1, index: 0, nextAllowedAt: 0, failStreak: 0, sentInBatch: 0, counter: 0,
      mode: f.mode, versions, parts, mainVersions: splitBlocks(f.mainText),
      twoStep: f.twoStep, optOutText: f.optOut, typing: f.typing,
      minDelay, maxDelay: Math.max(minDelay, num(f.maxDelay, 60, 5)),
      dailyLimit: num(f.dailyLimit, 50, 1),
      warm: { on: f.warmOn, start: num(f.warmStart, 10, 1), step: num(f.warmStep, 10, 1) },
      batchSize: num(f.batchSize, 10, 1), pauseMin, pauseMax: Math.max(pauseMin, num(f.pauseMax, 10, 1)),
      startHour, endHour,
      startAt: startAt > Date.now() ? startAt : 0,
      queue,
    },
  });
  const notes = [];
  if (skippedOptOut) notes.push(`${skippedOptOut} no opt-out`);
  if (skippedHistory) notes.push(`${skippedHistory} já receberam recentemente`);
  if (notes.length) setStatus("Ignorados: " + notes.join(", ") + ".");
  await ensureWhatsAppTab();
};

$("stage2").onclick = async () => {
  const lic = await getLicense();
  if (!lic.ok) { await showLicense(lic); return; }
  const { state, optout } = await chrome.storage.local.get(["state", "optout"]);
  if (!state || !state.twoStep || state.stage !== 1) { setStatus("Rode primeiro a etapa 1 (com 'Duas etapas' marcado)."); return; }
  if (state.running) { setStatus("Aguarde a etapa 1 terminar (ou clique em Parar)."); return; }
  const main = splitBlocks($("mainText").value);
  if (!main.length) { setStatus("Escreva o conteúdo principal."); return; }
  const opt = new Set(optout || []);
  const queue = state.queue
    .filter((i) => i.status === "enviado" && !opt.has(i.phone))
    .map((i) => ({ phone: i.phone, name: i.name, vars: i.vars, status: "pendente", tries: 0 }));
  if (!queue.length) { setStatus("Ninguém recebeu a abertura ainda."); return; }
  await chrome.storage.local.remove("lock");
  await chrome.storage.local.set({
    form: readForm(),
    state: { ...state, running: true, stage: 2, index: 0, nextAllowedAt: 0, failStreak: 0, sentInBatch: 0, counter: 0, startAt: 0, mainVersions: main, queue },
  });
  await ensureWhatsAppTab();
};

$("stop").onclick = async () => {
  const { state } = await chrome.storage.local.get("state");
  if (state) {
    state.running = false;
    await chrome.storage.local.set({ state });
  }
};

$("clear").onclick = async () => {
  await chrome.storage.local.remove(["state", "report", "info"]);
  $("log").innerHTML = "";
  setStatus("Parado.");
};

$("clearHistory").onclick = async () => {
  await chrome.storage.local.remove(["history", "usage"]);
  setStatus("Histórico de envios e contagem diária apagados (o aquecimento recomeça do zero).");
};

$("export").onclick = async () => {
  const { report } = await chrome.storage.local.get("report");
  if (!report || !report.length) { setStatus("Ainda não há dados para exportar."); return; }
  const blob = new Blob(["\uFEFF" + buildReportCsv(report)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `relatorio-disparos-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};

document.addEventListener("input", saveForm);
document.addEventListener("change", () => { toggleUI(); saveForm(); });
chrome.storage.onChanged.addListener((ch) => {
  render();
  if (ch.optout && document.activeElement !== $("blocklist")) $("blocklist").value = (ch.optout.newValue || []).join("\n");
});
init();

// ---------- licença ----------
const fmtDate = (ms) => new Date(ms).toLocaleDateString("pt-BR");

async function showLicense(lic, extraMsg) {
  const ok = !!(lic && lic.ok);
  $("app").style.display = ok ? "" : "none";
  $("licenseGate").style.display = ok ? "none" : "";
  $("licenseInfo").style.display = ok ? "" : "none";
  if (ok) {
    const days = Math.max(0, Math.ceil((lic.payload.expiresAt - Date.now()) / 86400000));
    $("licenseInfo").textContent = `Licença ativa até ${fmtDate(lic.payload.expiresAt)} (${days} dia${days === 1 ? "" : "s"})`;
  } else {
    $("licenseMsg").textContent = extraMsg || (lic && lic.reason !== "no_license" ? licenseMessage(lic.reason) : "");
    $("contactText").textContent = LICENSE_CONFIG.contactText;
    $("contactLink").textContent = LICENSE_CONFIG.contactWhatsapp;
    $("contactLink").href = "https://wa.me/" + LICENSE_CONFIG.contactWhatsapp;
    $("deviceId").textContent = await getDeviceId();
  }
}

async function refreshLicense() {
  let lic = await getLicense();
  let extra = "";
  const { licenseKey } = await chrome.storage.local.get("licenseKey");
  const stale = lic.ok && Date.now() > lic.payload.issuedAt + RENEW_MS;
  const broken = !lic.ok && lic.reason !== "no_license" && lic.reason !== "not_configured" && licenseKey;
  if (stale || broken) {
    const r = await renewLicense();
    if (!r.ok && r.error && (broken || r.fatal)) extra = licenseMessage(r.error);
    lic = await getLicense();
  }
  await showLicense(lic, lic.ok ? "" : extra);
  return lic;
}

$("activate").onclick = async () => {
  const key = $("keyInput").value.trim().toUpperCase();
  if (!key) { $("licenseMsg").textContent = "Cole a key que você recebeu."; return; }
  $("licenseMsg").textContent = "Ativando...";
  const r = await callServer("activate", key);
  if (!r.ok) { $("licenseMsg").textContent = licenseMessage(r.error); return; }
  await showLicense(await getLicense());
};

$("licenseInfo").onclick = async () => {
  // clique na faixa de licença: trocar de key
  if (!confirm("Trocar a key desta extensão? (a atual será removida deste computador)")) return;
  await chrome.storage.local.remove(["license", "licenseKey"]);
  await showLicense({ ok: false, reason: "no_license" });
};
$("licenseInfo").style.cursor = "pointer";
$("licenseInfo").title = "Clique para trocar a key";

refreshLicense();
