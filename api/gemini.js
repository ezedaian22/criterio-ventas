// ═══ Criterio Ventas · api/gemini.js ═══
// La API key vive en las variables de entorno de Vercel y NUNCA llega al navegador.
// Asi Google no la marca como expuesta: la key que estaba escrita en el index.html
// la deshabilito por eso mismo ("Your API key was reported as leaked").
//
// Se escribe en CommonJS a proposito: este repo no tiene package.json, asi que
// Vercel trata los .js de /api como CommonJS. Con `export default` no arrancaria.

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Por donde empieza la vuelta de keys. Vercel reusa el proceso entre llamadas,
// asi que esto rota de verdad. Importa porque una key sin cuota se queda sin
// cuota por el resto del dia: si se empieza siempre por la misma, cada lectura
// paga esa falla antes de llegar a una que sirve.
let arranque = 0;

// Modelos a probar, en orden. Los de respaldo van al final: cada modelo tiene su
// propia cuota, asi que cuando el primero se queda sin nafta el segundo suele andar.
const RESPALDOS = ["gemini-3.6-flash", "gemini-flash-latest"];

// Cuanto se le aguanta a UN intento antes de abandonarlo y probar el siguiente
// modelo. Una lectura normal tarda unos 10 segundos, pero cuando Gemini esta
// degradado se la vio tardar 40 a 77 y TERMINAR BIEN. Por eso es generoso: cortar
// a los 25 hubiera convertido lecturas lentas pero buenas en errores.
const TIMEOUT_INTENTO_MS = 55000;

// Revisa UNA key con la peticion mas barata que existe: una imagen de 1x1 y tres
// palabras. Sirve para saber en que estado esta cada key sin gastar una lectura.
// Devuelve solo el estado — la key nunca sale del servidor.
const PIXEL = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

async function revisarKey(apiKey, modelo) {
  const esAIza = /^AIza/i.test(apiKey);
  const base = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`;
  const url = esAIza ? `${base}?key=${encodeURIComponent(apiKey)}` : base;
  const cabeceras = { "Content-Type": "application/json" };
  if (!esAIza) cabeceras["x-goog-api-key"] = apiKey;

  const control = new AbortController();
  const reloj = setTimeout(() => control.abort(), 25000);
  const t0 = Date.now();
  try {
    const resp = await fetch(url, {
      method: "POST", headers: cabeceras, signal: control.signal,
      body: JSON.stringify({
        contents: [{ parts: [
          { inline_data: { mime_type: "image/jpeg", data: PIXEL } },
          { text: "Responde solo: OK" },
        ] }],
        generationConfig: { temperature: 0 },
      }),
    });
    clearTimeout(reloj);
    const data = await resp.json().catch(() => ({}));
    const ms = Date.now() - t0;
    const codigo = (data && data.error && data.error.code) || resp.status;
    const mensaje = (data && data.error && data.error.message) || "";
    if (resp.ok && !mensaje) return { estado: "anda", ms };
    if (codigo === 429) {
      // El texto del 429 dice si el tope es por minuto o por dia, y si la cuenta
      // es del plan gratuito. Eso ultimo es lo que distingue una key facturada.
      const txt = JSON.stringify((data && data.error) || "");
      const gratuita = /FreeTier|free_tier/i.test(txt);
      const porMinuto = /per ?minute|PerMinute|RequestsPerMinute/i.test(txt);
      return {
        estado: porMinuto ? "tope por minuto" : "sin cuota diaria",
        plan: gratuita ? "GRATUITO" : "sin dato", ms,
        detalle: mensaje.slice(0, 160),
      };
    }
    if (codigo === 403 || codigo === 400) {
      return { estado: "rechazada", ms, detalle: mensaje.slice(0, 160) };
    }
    return { estado: `HTTP ${codigo}`, ms, detalle: mensaje.slice(0, 120) };
  } catch (e) {
    clearTimeout(reloj);
    return { estado: e.name === "AbortError" ? "no contesto en 25s" : "no se pudo conectar",
             ms: Date.now() - t0 };
  }
}

module.exports = async function handler(req, res) {
  // GET /api/gemini?revisar=1 — estado de cada key, una por una. Es para saber
  // cual key esta viva, cual se quedo sin cuota y cual es la facturada: la
  // facturada no dice "FreeTier" cuando se pasa de un tope.
  if (req.method === "GET" && req.query && req.query.revisar) {
    const keys = (process.env.GEMINI_API_KEYS || "")
      .split(/[\r\n]+/).map((k) => k.trim()).filter(Boolean);
    if (keys.length === 0) return res.status(500).json({ error: "No hay GEMINI_API_KEYS en Vercel" });
    const modelo = (req.query.modelo && String(req.query.modelo)) || RESPALDOS[0];
    const estados = await Promise.all(
      keys.map((k, i) => revisarKey(k, modelo).then((r) => ({ key: i + 1, formato: /^AIza/i.test(k) ? "AIza" : "AQ", ...r })))
    );
    return res.status(200).json({ modelo, keys: keys.length, estados });
  }

  if (req.method !== "POST") return res.status(405).json({ error: "Solo POST" });

  const { base64, prompt, mimeType } = req.body || {};
  if (!base64 || !prompt) return res.status(400).json({ error: "Faltan la foto o el prompt" });

  // Varias keys: UNA POR LINEA. No se separan por coma porque las keys del formato
  // AQ. tienen comas adentro: partirlas por coma las rompe y Google las rechaza
  // aunque sean validas.
  const keys = (process.env.GEMINI_API_KEYS || "")
    .split(/[\r\n]+/).map((k) => k.trim()).filter(Boolean);

  if (keys.length === 0) {
    return res.status(500).json({ error: "No hay ninguna GEMINI_API_KEYS configurada en Vercel" });
  }

  const configurados = (process.env.GEMINI_MODELOS || "")
    .split(",").map((m) => m.trim()).filter(Boolean);
  const modelos = [...new Set([...configurados, ...RESPALDOS])];

  let ultimoError = "sin detalle";
  const porKey = {};

  async function intentar(modelo, apiKey) {
    // Hay DOS formatos de key y cada uno viaja distinto:
    //   AIza... -> como parametro ?key= en la URL (las de AI Studio son asi)
    //   AQ....  -> en el header x-goog-api-key
    // Mandarla por la via equivocada da 400/401 aunque la key sea perfecta.
    const esAIza = /^AIza/i.test(apiKey);
    const base = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`;
    const url = esAIza ? `${base}?key=${encodeURIComponent(apiKey)}` : base;
    const cabeceras = { "Content-Type": "application/json" };
    if (!esAIza) cabeceras["x-goog-api-key"] = apiKey;

    // Timeout por intento. Sin esto, el presupuesto general no sirve de nada: solo
    // se chequea ENTRE intentos, asi que una sola llamada lenta se lo come entero
    // y la foto queda "leyendo" dos minutos. Cuando un intento tarda mas que esto,
    // conviene abandonarlo y probar el modelo siguiente.
    const control = new AbortController();
    const reloj = setTimeout(() => control.abort(), TIMEOUT_INTENTO_MS);
    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: cabeceras,
        signal: control.signal,
        body: JSON.stringify({
          contents: [{ parts: [
            { inline_data: { mime_type: mimeType || "image/jpeg", data: base64 } },
            { text: prompt },
          ] }],
          generationConfig: { temperature: 0.1 },
        }),
      });
    } catch (e) {
      clearTimeout(reloj);
      // Un intento abortado se trata como saturacion: no sirve insistir con las
      // demas keys del mismo modelo, conviene pasar al siguiente.
      return e.name === "AbortError"
        ? { fallo: `HTTP 504 (tardó más de ${Math.round(TIMEOUT_INTENTO_MS / 1000)}s)`, saturado: true }
        : { fallo: `no se pudo conectar: ${e.message || String(e)}` };
    }
    clearTimeout(reloj);

    let data;
    try { data = await resp.json(); }
    catch { return { fallo: `HTTP ${resp.status} (respuesta ilegible)`, saturado: resp.status >= 500 }; }

    const codigo = (data && data.error && data.error.code) || resp.status;
    const mensaje = data && data.error && data.error.message ? ` — ${data.error.message}` : "";

    // El 429 son DOS cosas distintas y no se resuelven igual:
    //   · por minuto -> se repone en segundos, conviene esperar y reintentar.
    //     Pasa al leer varias fotos seguidas, que es lo normal al cargar un lote.
    //   · por dia    -> no se repone hasta mañana: hay que cambiar de key.
    if (codigo === 429) {
      const texto = JSON.stringify((data && data.error) || "");
      const porMinuto = /per ?minute|PerMinute|RequestsPerMinute/i.test(texto);
      return porMinuto
        ? { fallo: "límite por minuto", saturado: true }
        : { fallo: "cuota diaria agotada", sinCuota: true };
    }

    // 500/503 = el modelo esta saturado. La key no tiene nada que ver.
    if (!resp.ok || (data && data.error)) {
      return { fallo: `HTTP ${codigo}${mensaje}`, saturado: codigo >= 500 };
    }

    const texto = ((data.candidates && data.candidates[0] && data.candidates[0].content &&
      data.candidates[0].content.parts) || []).map((p) => p.text || "").join("");

    if (!texto.trim()) return { fallo: "Gemini respondió vacío", saturado: false };
    return { texto };
  }

  // Se prueban TODAS las keys contra un modelo antes de pasar al siguiente.
  // Durante un tiempo esto no era asi: ante un 503 se saltaba de modelo, con la
  // idea de que "high demand" hablaba del modelo y no de la key. Medido el
  // 30/11/2026 eso es falso: en el mismo minuto la key 2 daba 503 y la key 3
  // contestaba en 1,5 segundos. El 503 es de la cuenta, no del modelo, asi que
  // cortar la vuelta dejaba 6 keys buenas sin probar.
  //   · 503 "high demand" -> esa cuenta no tiene lugar ahora. Se sigue con la
  //     key de al lado, que es otra cuenta. Vuelve en segundos, casi no cuesta.
  //   · 429 de cuota      -> lo mismo: se sigue con la de al lado.
  // Despues de recorrer todos los modelos, si todo fue saturacion, una segunda
  // vuelta tras una pausa corta, porque los picos duran poco.
  //
  // El limite se bajo de 115s a 75s cuando probar todas las keys dejo de cortarse
  // al primer 503. Medido el 30/11: cuando Google esta mal, las 8 keys dan 503 a
  // la vez, y descubrirlo tardaba 160 segundos. Una mala noticia a los dos minutos
  // y medio es peor que a los setenta segundos: igual hay que reintentar despues.
  // Un 503 vuelve en 1 o 2 segundos, asi que con 75s entran las dos vueltas
  // completas cuando las fallas son rapidas, que es el caso que importa; cuando
  // una se cuelga los 55s, el limite corta y avisa.
  const limite = Date.now() + 75000;
  let huboSaturacion = false;

  for (let vuelta = 0; vuelta < 2 && Date.now() < limite; vuelta++) {
    if (vuelta > 0) {
      if (!huboSaturacion) break;
      await esperar(3000);
    }
    for (const modelo of modelos) {
      if (Date.now() > limite) break;
      for (let paso = 0; paso < keys.length; paso++) {
        if (Date.now() > limite) break;
        const i = (arranque + paso) % keys.length;
        try {
          const r = await intentar(modelo, keys[i]);
          if (r.texto) {
            // La proxima lectura arranca por la que acaba de funcionar.
            arranque = i;
            return res.status(200).json({
              ok: true, texto: r.texto, keyUsada: i + 1, deCuantas: keys.length, modelo,
            });
          }
          ultimoError = `${r.fallo} (${modelo}, key ${i + 1})`;
          porKey[`key${i + 1}`] = r.fallo;
          // El 503 "high demand" NO es del modelo: es de la cuenta de esa key.
          // Medido el 30/11: la key 2 daba 503 y, en el mismo momento, la key 3
          // contestaba en 1,5 segundos. Antes aca se cortaba la vuelta y se
          // pasaba al modelo siguiente, asi que 6 keys que andaban bien no se
          // probaban nunca y la foto terminaba en "Gemini esta saturado".
          // Un 503 vuelve en segundos, probar las demas keys casi no cuesta.
          if (/HTTP 5/.test(r.fallo)) huboSaturacion = true;
        } catch (err) {
          ultimoError = err.message || String(err);
          porKey[`key${i + 1}`] = `no se pudo enviar: ${ultimoError}`;
        }
      }
    }
  }

  const fallos = Object.values(porKey);

  // Saturacion: es de los servidores de Google, no de esta cuenta ni de cuantas
  // fotos se leyeron. Se dice asi de claro porque "high demand" en ingles hace
  // pensar que uno se paso de algo, y no es eso.
  if (huboSaturacion) {
    return res.status(502).json({
      error: "Gemini no dio abasto con ninguna de las keys en este momento (no es por tu foto). Suele durar poco: esperá unos segundos y tocá Reintentar.",
      detalle: ultimoError, porKey, reintentable: true,
    });
  }
  // El limite por minuto se repone solo: decir que espere, no que cargue a mano.
  if (fallos.length > 0 && fallos.every((f) => /límite por minuto/.test(f))) {
    return res.status(502).json({
      error: "Se leyeron muchas fotos muy seguido. Esperá unos segundos y tocá Reintentar.",
      detalle: ultimoError, porKey, reintentable: true,
    });
  }
  if (fallos.length > 0 && fallos.every((f) => /cuota/.test(f))) {
    return res.status(502).json({
      error: "Se agotó la cuota diaria de lectura. Agregá otra key o seguí mañana.",
      detalle: ultimoError, porKey, sinCuota: true,
    });
  }
  return res.status(502).json({
    error: `No se pudo leer. ${ultimoError}`, porKey, keysConfiguradas: keys.length,
  });
};
