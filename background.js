importScripts("config.js", "license.js");

// O content script (página do WhatsApp) não pode falar direto com o servidor; pede para cá.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "renew") {
    renewLicense().then(sendResponse).catch(() => sendResponse({ ok: false, error: "error" }));
    return true; // resposta assíncrona
  }
});
