// DEMO: "intérprete de práctica". Reemplaza a Gemini en la demo pública (que no puede tener la clave).
// Entiende frases simples con reglas fijas y devuelve EXACTAMENTE el mismo esquema que Gemini.
// La app real usa Gemini (src/Gemini.js); esto es solo para probar la pantalla.
// Se carga después de los archivos de src/: redefine interpretarConGemini_.
(function (w) {
  'use strict';
  const DIAS_SEMANA = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'];
  const MESES_N = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const NO_SEMANAL = /cada\s+(\d+|dos|tres|cuatro|cinco|seis)\s+dias?|dia\s+por\s+medio|por\s+medio|uno\s+si\s+y\s+(otro|uno)\s+no|alternad/;
  const MOTIVOS = /\b(por|de)\s+(estres|enfermedad|salud|medica|familiar|embarazo|maternidad|paternidad|cirugia|duelo)\b|\b(estres|enfermo|enferma)\b/g;
  // "24 h", "las 24", "hago 24": es el turno. "el 24", "del 24", "al 24": es el día.
  const ES_24H = /\b24\s*(h|hs|horas)\b|\b24h\b|\blas 24\b|(?<!\b(?:el|del|al)\s)\b24\b/;
  const ES_24H_G = new RegExp(ES_24H.source, 'g');
  const limpiar = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

  function nombresDe(lista) {
    // Para cada médico: sus palabras (nombre y apellido), para reconocer "Ana", "Gomez" o "ana gomez".
    return lista.map((n) => ({ nombre: n, palabras: limpiar(n).split(/\s+/).filter((p) => p.length >= 3) }));
  }
  function medicoEn(clausula, medicos) {
    const palabras = clausula.split(/[^a-zñ]+/).filter(Boolean);
    const hallados = medicos.filter((m) => m.palabras.some((p) => palabras.includes(p)));
    if (hallados.length === 1) {
      const dicho = palabras.find((p) => hallados[0].palabras.includes(p));
      return { nombre: hallados[0].nombre, dicho: dicho };
    }
    if (hallados.length > 1) {
      const dicho = palabras.find((p) => hallados.some((m) => m.palabras.includes(p)));
      return { nombre: null, dicho: dicho };
    }
    return null;
  }
  function vacio(accion) {
    return { accion: accion, tipo: null, dias: [], dia_de_la_semana: [], excepto: [], desde: null, hasta: null, semana_del: null, turno: null, reemplaza_a: null, nombre_como_lo_dijo: null };
  }

  w.interpretarConGemini_ = function (texto, datos) {
    // Para probar el plan B en la demo: escribir "sin cupo" simula que Gemini no responde.
    if (/sin cupo/i.test(texto)) throw new ErrorSinInterprete('429 simulado');
    const salida = { mes: null, fijas_siguen_igual: null, registros: [], no_entendido: [], habla_de_otro_medico: [] };
    let t = limpiar(texto).replace(MOTIVOS, ' ').replace(/\s+/g, ' ').trim();
    const medicos = nombresDe(datos.nombres || []);
    const ultimo = datos.ultimo_dia || 31;
    MESES_N.forEach((m, i) => { if (new RegExp('\\b' + m + '\\b').test(t)) salida.mes = i + 1; });
    if (/^(si|sí)?[ ,]*(igual|siguen igual|las mismas|sigue igual|todo igual)\b/.test(t) || /^si,? igual/.test(t)) salida.fijas_siguen_igual = true;
    // "lo del 21 era el 28": mover
    const mover = t.match(/(?:lo|el|la) del (\d{1,2}) (?:era|es|pasa(?: a ser)?|va) (?:el|para el) (\d{1,2})/);
    if (mover) {
      const q = vacio('quitar'); q.dias = [Number(mover[1])];
      const a = vacio('agregar'); a.dias = [Number(mover[2])];
      salida.registros.push(q, a);
      return salida;
    }
    // Se parte en frases: comas, " y ", punto y coma. "y" dentro de "del 3 al 17" no aparece.
    const clausulas = t.split(/\s*(?:,|;|\.|\by despues\b|\by\b|\bdespues\b)\s*/).map((c) => c.trim()).filter(Boolean);
    let ultimoHasta = null;
    const quitarTodo = /\b(al final no|ya no|borra|borrame|saca|sacame|cancel|no voy a (hacer|reemplazar|cubrir))/.test(t);
    clausulas.forEach((c, idx) => {
      if (/^(si|no|ok|dale)$/.test(c) || /^(igual|siguen igual|las mismas|si igual)$/.test(c)) return;
      if (NO_SEMANAL.test(c)) { salida.no_entendido.push(c); return; }
      const r = vacio(quitarTodo ? 'quitar' : 'agregar');
      const quien = medicoEn(c, medicos);
      const otro = /(se la queda|la hace|la cubre|lo cubre|la toma|se queda)\s+[a-z]/.test(c) && !/\b(yo|cubro|reemplazo|hago)\b/.test(c);
      if (otro && quien) { salida.habla_de_otro_medico.push(c); return; }
      DIAS_SEMANA.forEach((d) => { if (new RegExp('\\b' + d + '(s)?\\b').test(c)) r.dia_de_la_semana.push(d); });
      if (/noche/.test(c)) r.turno = 'noche';
      else if (ES_24H.test(c)) r.turno = '24h';
      else if (/\b(de dia|el dia|dia de|turno dia|a la manana|de manana)\b/.test(c)) r.turno = 'dia';
      let m;
      if ((m = c.match(/semana del (\d{1,2})/))) r.semana_del = Number(m[1]);
      else if ((m = c.match(/(?:del|desde el) (\d{1,2}) (?:al|hasta el) (\d{1,2})/))) { r.desde = Number(m[1]); r.hasta = Number(m[2]); }
      else {
        if (/hasta (el )?fin de mes|hasta fin|todo el resto del mes/.test(c)) r.hasta = ultimo;
        if ((m = c.match(/hasta el (\d{1,2})/))) r.hasta = Number(m[1]);
        if ((m = c.match(/(?:desde el|a partir del) (\d{1,2})/))) r.desde = Number(m[1]);
        const exc = c.match(/(?:menos|excepto|salvo) (?:el |los )?((?:\d{1,2}(?: y | , |, )?)+)/);
        if (exc) r.excepto = exc[1].match(/\d{1,2}/g).map(Number);
        const sinExc = exc ? c.replace(exc[0], ' ') : c;
        const nums = (sinExc.replace(ES_24H_G, ' ').match(/\b\d{1,2}\b/g) || []).map(Number).filter((n) => n >= 1 && n <= 31);
        r.dias = nums.filter((n) => n !== r.hasta && n !== r.desde);
      }
      if (/despues/.test(t) && r.hasta && !r.desde && ultimoHasta && idx > 0) r.desde = ultimoHasta + 1;
      // Tipo
      if (/vacacion/.test(c)) r.tipo = 'vacaciones';
      else if (/licencia|carpeta|parte medico/.test(c)) r.tipo = 'licencia';
      else if (/no estoy|no voy a estar|me voy|ausente|falto|no vengo|me tomo/.test(c)) r.tipo = 'ausencia_sin_aclarar';
      else if (/reemplaz|cubro|cubri|cubrir|\bpor [a-z]/.test(c) || (quien && /\bhago|hice|voy\b/.test(c))) r.tipo = 'reemplazo';
      else if (quien && quitarTodo) r.tipo = 'reemplazo';
      else if (/todos los|fijas?|siempre|cada semana/.test(c) && r.dia_de_la_semana.length) r.tipo = 'fija';
      else if (/^(hago|hacia|tengo) /.test(c) && r.dia_de_la_semana.length && !quien) r.tipo = 'fija';
      else if (r.dia_de_la_semana.length && !r.dias.length && !quien && !quitarTodo) r.tipo = 'fija';
      else if (/\bhago\b|guardia/.test(c) && r.dias.length && !quien) r.tipo = 'fija';
      if (r.tipo === 'reemplazo' || (quitarTodo && quien)) {
        if (quien) { r.reemplaza_a = quien.nombre; r.nombre_como_lo_dijo = quien.dicho; }
      }
      if (r.tipo === 'vacaciones' || r.tipo === 'licencia' || r.tipo === 'ausencia_sin_aclarar') {
        if (r.hasta) ultimoHasta = r.hasta;
        else if (r.dias.length) ultimoHasta = Math.max(...r.dias);
      }
      const algo = r.tipo || r.dias.length || r.dia_de_la_semana.length || r.semana_del || r.desde || r.hasta || r.turno || r.reemplaza_a;
      if (!algo) { if (c.length > 2 && !MESES_N.includes(c)) salida.no_entendido.push(c); return; }
      if (!r.tipo && !quitarTodo && !(r.turno && !r.dias.length && !r.dia_de_la_semana.length)) {
        // Un día con turno o un nombre suelto: lo más probable es que siga la frase anterior.
        const prev = salida.registros[salida.registros.length - 1];
        if (prev && prev.tipo === 'reemplazo' && quien) { r.tipo = 'reemplazo'; r.reemplaza_a = quien.nombre; r.nombre_como_lo_dijo = quien.dicho; }
        else if (prev && r.dias.length) r.tipo = prev.tipo;
      }
      salida.registros.push(r);
    });
    return salida;
  };
})(typeof window !== 'undefined' ? window : globalThis);
