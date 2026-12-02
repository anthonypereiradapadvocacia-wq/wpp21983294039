// Funções puras usadas pelo popup (sem acesso ao DOM, para poderem ser testadas)
const PHONE_HEADERS = ["telefone", "numero", "phone", "celular", "whatsapp", "fone", "tel", "contato"];

function normKey(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function normalizePhone(raw) {
  let phone = String(raw || "").replace(/\D/g, "");
  if (phone.length === 10 || phone.length === 11) phone = "55" + phone; // assume Brasil
  return phone;
}

function splitBlocks(text) {
  return String(text || "")
    .split(/^\s*---\s*$/m)
    .map((x) => x.trim())
    .filter(Boolean);
}

function parseCsvRows(text) {
  text = String(text).replace(/^\uFEFF/, "");
  const first = text.split(/\r?\n/)[0] || "";
  const counts = { ",": (first.match(/,/g) || []).length, ";": (first.match(/;/g) || []).length, "\t": (first.match(/\t/g) || []).length };
  const delim = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = ""; rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}

// Linhas: "numero,nome" ou, com cabeçalho na 1ª linha, "telefone,nome,empresa,cidade..."
function parseContacts(raw, blocked, history, historyDays) {
  const lines = String(raw).split(/\r?\n/).filter((l) => l.trim());
  const queue = [];
  let skippedOptOut = 0, skippedHistory = 0;
  if (!lines.length) return { queue, skippedOptOut, skippedHistory };
  const firstCells = lines[0].split(/[,;\t]/).map(normKey);
  const hasHeader = firstCells.some((c) => PHONE_HEADERS.includes(c));
  const phoneCol = hasHeader ? firstCells.findIndex((c) => PHONE_HEADERS.includes(c)) : 0;
  const seen = new Set();
  const now = Date.now();
  for (const line of hasHeader ? lines.slice(1) : lines) {
    const cells = line.split(/[,;\t]/).map((c) => c.trim());
    const phone = normalizePhone(cells[phoneCol]);
    if (!phone || phone.length < 12 || seen.has(phone)) continue;
    seen.add(phone);
    if (blocked.has(phone)) { skippedOptOut++; continue; }
    if (historyDays > 0 && history[phone] && now - history[phone] < historyDays * 86400000) { skippedHistory++; continue; }
    const vars = {};
    if (hasHeader) {
      firstCells.forEach((h, i) => { if (h && i !== phoneCol) vars[h] = cells[i] || ""; });
    } else {
      vars.nome = cells.slice(1).join(" ").trim();
    }
    if (!vars.nome && vars.name) vars.nome = vars.name;
    vars.nome = vars.nome || "";
    vars.primeiro_nome = vars.nome.split(/\s+/)[0] || "";
    queue.push({ phone, name: vars.nome, vars, status: "pendente", tries: 0 });
  }
  return { queue, skippedOptOut, skippedHistory };
}

// Limite do dia, considerando o aquecimento do número
function effectiveLimit(s, usage, today) {
  const days = (usage && usage.days) || {};
  let limit = s.dailyLimit || Infinity;
  if (s.warm && s.warm.on) {
    const prev = Object.keys(days).filter((d) => d !== today && days[d] > 0).length;
    limit = Math.min(limit, (s.warm.start || 10) + (s.warm.step || 10) * prev);
  }
  return limit;
}

function csvEscape(v) {
  const s = String(v == null ? "" : v);
  return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function buildReportCsv(rows) {
  const head = ["etapa", "telefone", "nome", "versao", "status", "horario"];
  const lines = [head.join(";")];
  for (const r of rows) lines.push([r.stage, r.phone, r.name, r.version, r.status, r.time].map(csvEscape).join(";"));
  return lines.join("\r\n");
}

// ---------- Leitura de .xlsx (primeira planilha), sem bibliotecas externas ----------
async function inflateRaw(u8) {
  const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzipEntries(buf) {
  const dv = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("arquivo zip inválido");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const entries = {};
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    entries[dec.decode(u8.subarray(p + 46, p + 46 + nl))] = { method, csize, off };
    p += 46 + nl + el + cl;
  }
  const read = async (name) => {
    const e = entries[name];
    if (!e) return null;
    const nl = dv.getUint16(e.off + 26, true), el = dv.getUint16(e.off + 28, true);
    const start = e.off + 30 + nl + el;
    const data = u8.subarray(start, start + e.csize);
    return e.method === 0 ? data : await inflateRaw(data);
  };
  return { entries, read };
}

function xmlUnescape(s) {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, "&");
}

function textsIn(xml) {
  const out = [];
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m;
  while ((m = re.exec(xml))) out.push(xmlUnescape(m[1]));
  return out.join("");
}

async function readXlsx(buf) {
  const z = await unzipEntries(buf);
  const dec = new TextDecoder();
  const text = async (name) => { const b = await z.read(name); return b ? dec.decode(b) : null; };
  const shared = [];
  const ssXml = await text("xl/sharedStrings.xml");
  if (ssXml) {
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(ssXml))) shared.push(textsIn(m[1]));
  }
  const sheetName = Object.keys(z.entries).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
  if (!sheetName) throw new Error("planilha não encontrada");
  const xml = await text(sheetName);
  const colIdx = (ref) => {
    let n = 0;
    for (const ch of ref.replace(/[0-9]/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  };
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const arr = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1], body = cm[2] || "";
      const ref = (attrs.match(/\br="([A-Z]+\d+)"/) || [])[1] || "A1";
      const t = (attrs.match(/\bt="(\w+)"/) || [])[1];
      let val = "";
      if (t === "inlineStr") val = textsIn(body);
      else {
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        val = v == null ? "" : xmlUnescape(v);
        if (t === "s") val = shared[+val] != null ? shared[+val] : "";
        else if ((!t || t === "n") && /e/i.test(val)) val = Number(val).toFixed(0);
      }
      arr[colIdx(ref)] = val;
    }
    rows.push(Array.from(arr, (x) => (x == null ? "" : x)));
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ""));
}
