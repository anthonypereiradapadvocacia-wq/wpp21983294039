(() => {
  if (window.__disparadorLoaded) return;
  window.__disparadorLoaded = true;

  // id fixo por aba (sobrevive a recarregamentos), diferente entre abas
  let ME = sessionStorage.getItem("__dispId");
  if (!ME) {
    ME = Math.random().toString(36).slice(2);
    sessionStorage.setItem("__dispId", ME);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fmt = (ms) => {
    const t = Math.ceil(ms / 1000);
    return t >= 60 ? `${Math.floor(t / 60)}min ${t % 60}s` : `${t}s`;
  };
  const getState = async () => (await chrome.storage.local.get("state")).state;
  const setState = (state) => chrome.storage.local.set({ state });

  const buildUrl = (phone, text) =>
    `https://web.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(text)}`;

  function banner(text) {
    try {
      let b = document.getElementById("__disp");
      if (!b) {
        b = document.createElement("div");
        b.id = "__disp";
        b.style.cssText =
          "position:fixed;bottom:12px;left:12px;z-index:2147483647;background:#111b21;color:#fff;padding:8px 12px;border-radius:8px;font:12px system-ui,sans-serif;opacity:.92;max-width:320px;pointer-events:none";
        document.body.appendChild(b);
      }
      b.textContent = "Disparador: " + text;
      chrome.storage.local.set({ info: text });
    } catch (e) {}
    console.log("[Disparador]", text);
  }

  // ---------- helpers de página ----------
  function findSendButton() {
    const icon = document.querySelector('span[data-icon="send"]');
    if (icon) return icon.closest("button") || icon;
    return document.querySelector('button[aria-label="Enviar"], button[aria-label="Send"]');
  }

  function findInvalidDialog() {
    return (
      [...document.querySelectorAll('div[role="dialog"], div[data-animate-modal-popup]')].find((d) =>
        /inválid|invalid/i.test(d.innerText)
      ) || null
    );
  }

  async function waitFor(fn, timeout, step = 500) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  function openChatLink(url) {
    const a = document.createElement("a");
    a.href = url;
    a.target = "_self";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  const READY_SEL = '#pane-side, #side, [data-icon="new-chat-outline"], [data-icon="chat"]';

  const norm = (s) => String(s || "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
  const plain = (s) =>
    String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

  function composerEl() {
    return document.querySelector('footer [contenteditable="true"]');
  }

  // O texto que está na caixa de mensagem é o que esperamos? (evita enviar na conversa errada)
  function composerMatches(text) {
    const el = composerEl();
    if (!el) return true;
    const snippet = norm(text.split("\n")[0]).slice(0, 12);
    if (!snippet) return true;
    return norm(el.innerText).includes(snippet);
  }

  function clearDraft() {
    const el = composerEl();
    if (!el) return;
    el.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
  }

  const OPTOUT_RE = /^(sair|parar|stop|cancelar|remover|descadastrar|nao quero|nao quero mais|nao tenho interesse)[\s.!]*$/;

  function chatHasOptOut() {
    const incoming = [...document.querySelectorAll("div.message-in")].slice(-8);
    return incoming.some((n) =>
      (n.innerText || "").split("\n").some((line) => OPTOUT_RE.test(plain(line)))
    );
  }

  // Houve resposta do contato depois da nossa última mensagem?
  function chatHasReply() {
    const nodes = [...document.querySelectorAll("div.message-in, div.message-out")];
    let lastOut = -1;
    nodes.forEach((n, i) => {
      if (n.classList.contains("message-out")) lastOut = i;
    });
    return nodes.some((n, i) => i > lastOut && n.classList.contains("message-in"));
  }

  async function addOptOut(phone) {
    const { optout = [] } = await chrome.storage.local.get("optout");
    if (!optout.includes(phone)) {
      optout.push(phone);
      await chrome.storage.local.set({ optout });
    }
  }

  // ---------- mensagens ----------
  const keyNorm = (s) =>
    String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

  const fill = (text, vars) =>
    text.replace(/\{([^{}]+)\}/g, (_, k) => {
      const v = vars ? vars[keyNorm(k)] : undefined;
      return v != null ? v : "";
    });

  const rnd = (n) => Math.floor(Math.random() * n);

  function compose(s, item) {
    let text = "";
    let label = "";
    if (s.stage === 2) {
      const arr = s.mainVersions && s.mainVersions.length ? s.mainVersions : [""];
      const i = (s.counter || 0) % arr.length;
      text = arr[i];
      label = "P" + (i + 1);
    } else if (s.mode === "partes") {
      const o = s.parts.open || [], b = s.parts.body || [], c = s.parts.close || [];
      const io = o.length ? rnd(o.length) : -1;
      const ib = b.length ? rnd(b.length) : -1;
      const ic = c.length ? rnd(c.length) : -1;
      text = [o[io], b[ib], c[ic]].filter(Boolean).join("\n\n");
      label = `A${io + 1}-B${ib + 1}-C${ic + 1}`;
    } else {
      const arr = s.versions && s.versions.length ? s.versions : [""];
      let i;
      if (s.mode === "sorteio") {
        i = rnd(arr.length);
        if (arr.length > 1 && i === s.lastVersion) i = (i + 1 + rnd(arr.length - 1)) % arr.length;
      } else {
        i = (s.counter || 0) % arr.length;
      }
      s.lastVersion = i;
      text = arr[i];
      label = "V" + (i + 1);
    }
    s.counter = (s.counter || 0) + 1;
    text = fill(text, item.vars || { nome: item.name || "" });
    if (s.optOutText) text += "\n\nPara não receber mais mensagens, responda SAIR.";
    return { text, label };
  }

  function effectiveLimit(s, usage, today) {
    const days = (usage && usage.days) || {};
    let limit = s.dailyLimit || Infinity;
    if (s.warm && s.warm.on) {
      const prev = Object.keys(days).filter((d) => d !== today && days[d] > 0).length;
      limit = Math.min(limit, (s.warm.start || 10) + (s.warm.step || 10) * prev);
    }
    return limit;
  }

  // ---------- envio de um contato ----------
  async function sendTo(item, text, label, s) {
    if (item.tries > 3) return "falhou";
    const url = buildUrl(item.phone, text);
    let btn = null;
    if (item.tries > 1) btn = findSendButton();

    if (!btn) {
      if (item.tries <= 1) {
        banner(`${label} abrindo conversa...`);
        openChatLink(url);
      } else {
        banner(`${label} abrindo via recarregamento da página...`);
        location.href = url;
        return "recarregando";
      }
    }

    const r = await waitFor(() => btn || findSendButton() || findInvalidDialog(), item.tries <= 1 ? 15000 : 30000);
    if (!r) return item.tries <= 1 ? "retry" : "falhou";
    if (r.matches && r.matches('div[role="dialog"], div[data-animate-modal-popup]')) {
      const ok = r.querySelector("button");
      if (ok) ok.click();
      banner(`${label} número inválido`);
      return "falhou";
    }

    // trava de segurança: a caixa de texto precisa conter a mensagem deste contato
    const matched = await waitFor(() => composerMatches(text), 8000);
    if (!matched) {
      clearDraft();
      banner(`${label} o texto da conversa não confere, não enviei`);
      return item.tries <= 1 ? "retry" : "falhou";
    }

    await sleep(2000); // deixa o histórico da conversa carregar

    if (chatHasOptOut()) {
      clearDraft();
      await addOptOut(item.phone);
      banner(`${label} pediu para sair (opt-out), ignorado`);
      return "optout";
    }
    if ((s.stage || 1) === 2 && !chatHasReply()) {
      clearDraft();
      banner(`${label} ainda não respondeu, ignorado`);
      return "sem resposta";
    }

    const typing = s.typing
      ? Math.min(9000, Math.max(1500, text.length * 40)) * (0.7 + Math.random() * 0.6)
      : 800 + Math.random() * 1200;
    banner(`${label} digitando...`);
    await sleep(typing);

    const sendBtn = findSendButton();
    if (!sendBtn) return "falhou";
    sendBtn.click();
    await sleep(2500);
    return "enviado";
  }

  // ---------- licença ----------
  async function licenseGate() {
    let r = await getLicense();
    if (r.ok && Date.now() > r.payload.issuedAt + RENEW_MS) {
      try { await chrome.runtime.sendMessage({ type: "renew" }); } catch (e) {}
      r = await getLicense();
    }
    return r;
  }

  // ---------- laço principal ----------
  async function run() {
    if (window.__disparadorRodando) return;
    window.__disparadorRodando = true;
    let owned = false;
    let lost = false;
    let hb = null;
    try {
      const { lock } = await chrome.storage.local.get("lock");
      if (lock && lock.id !== ME && Date.now() - lock.ts < 60000) {
        banner("outra aba do WhatsApp já está enviando. Feche as outras abas.");
        return;
      }
      await chrome.storage.local.set({ lock: { id: ME, ts: Date.now() } });
      await sleep(700);
      const check = (await chrome.storage.local.get("lock")).lock;
      if (!check || check.id !== ME) {
        banner("outra aba do WhatsApp já está enviando. Feche as outras abas.");
        return;
      }
      owned = true;
      hb = setInterval(async () => {
        try {
          const { lock: l } = await chrome.storage.local.get("lock");
          if (!l || l.id === ME || Date.now() - l.ts > 60000) {
            await chrome.storage.local.set({ lock: { id: ME, ts: Date.now() } });
          } else {
            lost = true;
          }
        } catch (e) {}
      }, 3000);

      while (true) {
        if (lost) {
          banner("outra aba assumiu o envio");
          break;
        }
        let s = await getState();
        if (!s || !s.running) {
          banner("parado");
          break;
        }
        const lic = await licenseGate();
        if (!lic.ok) {
          s.running = false;
          await setState(s);
          banner("envio interrompido: " + licenseMessage(lic.reason));
          break;
        }
        const item = s.queue[s.index];
        if (!item) {
          s.running = false;
          await setState(s);
          banner("concluído");
          break;
        }

        // agendamento
        if (s.startAt && Date.now() < s.startAt) {
          banner(`agendado: começa em ${fmt(s.startAt - Date.now())}`);
          await sleep(1000);
          continue;
        }

        // intervalo obrigatório entre mensagens (guardado no storage)
        if (s.nextAllowedAt && Date.now() < s.nextAllowedAt) {
          banner(`aguardando ${fmt(s.nextAllowedAt - Date.now())} para o próximo...`);
          await sleep(1000);
          continue;
        }

        // limite diário (com aquecimento) e horário permitido
        const today = new Date().toLocaleDateString("sv-SE");
        let { usage } = await chrome.storage.local.get("usage");
        if (!usage || !usage.days) usage = { days: {} };
        const limit = effectiveLimit(s, usage, today);
        if ((usage.days[today] || 0) >= limit) {
          s.running = false;
          await setState(s);
          banner(`limite de hoje atingido (${limit}${s.warm && s.warm.on ? ", aquecimento" : ""}). Retome amanhã.`);
          break;
        }
        const hour = new Date().getHours();
        if (s.startHour != null && (hour < s.startHour || hour >= s.endHour)) {
          banner(`fora do horário permitido (${s.startHour}h às ${s.endHour}h). Aguardando...`);
          await sleep(3000);
          continue;
        }

        const label = `[${s.index + 1}/${s.queue.length}] ${item.phone}:`;

        const ready = await waitFor(() => document.querySelector(READY_SEL), 90000, 1000);
        if (!ready) {
          if (document.querySelector("canvas")) {
            banner("escaneie o QR Code do WhatsApp Web para continuar");
            continue;
          }
          banner("não detectei a lista de conversas, tentando mesmo assim...");
        }

        if (!item.text) {
          const c = compose(s, item);
          item.text = c.text;
          item.version = c.label;
        }
        item.tries = (item.tries || 0) + 1;
        await setState(s);
        const status = await sendTo(item, item.text, label, s);

        if (status === "recarregando") {
          await sleep(60000);
          continue;
        }
        if (status === "retry") continue;

        s = await getState();
        if (!s || !s.running) {
          banner("parado");
          break;
        }
        const cur = s.queue[s.index];
        cur.status = status;
        cur.time = new Date().toLocaleString("sv-SE");
        banner(`${label} ${status}`);

        // relatório
        const { report = [] } = await chrome.storage.local.get("report");
        report.push({ stage: s.stage || 1, phone: cur.phone, name: cur.name, version: cur.version || "", status, time: cur.time });
        await chrome.storage.local.set({ report });

        const skipped = status === "optout" || status === "sem resposta";
        let wait = (s.minDelay + Math.random() * (s.maxDelay - s.minDelay)) * 1000;
        if (status === "enviado") {
          usage.days[today] = (usage.days[today] || 0) + 1;
          await chrome.storage.local.set({ usage });
          const { history = {} } = await chrome.storage.local.get("history");
          history[cur.phone] = Date.now();
          await chrome.storage.local.set({ history });
          s.failStreak = 0;
          s.sentInBatch = (s.sentInBatch || 0) + 1;
          if (s.batchSize && s.sentInBatch >= s.batchSize) {
            wait = (s.pauseMin + Math.random() * (s.pauseMax - s.pauseMin)) * 60000;
            s.sentInBatch = 0;
          }
        } else if (status === "falhou") {
          s.failStreak = (s.failStreak || 0) + 1;
        }
        if (!skipped) s.nextAllowedAt = Date.now() + wait;

        s.index += 1;
        const finished = s.index >= s.queue.length;
        const tooManyFails = s.failStreak >= 3;
        if (finished || tooManyFails) s.running = false;
        await setState(s);
        if (tooManyFails && !finished) {
          banner("3 falhas seguidas: parei por segurança. Verifique o login, os números e se sua conta não foi restringida.");
          break;
        }
        if (finished) {
          banner(s.stage === 2 || !s.twoStep ? "concluído" : "etapa 1 concluída. Quando houver respostas, use 'Etapa 2' no popup.");
          break;
        }
      }
    } finally {
      if (hb) clearInterval(hb);
      if (owned && !lost) await chrome.storage.local.remove("lock");
      window.__disparadorRodando = false;
    }
  }

  chrome.storage.onChanged.addListener((ch) => {
    if (ch.state && ch.state.newValue && ch.state.newValue.running) run();
  });

  banner("extensão ativa (v3.0)");
  getState().then((s) => {
    if (s && s.running) run();
  });
})();
