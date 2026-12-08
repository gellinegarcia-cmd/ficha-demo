// Gemini: SOLO convierte lo que dice el médico en datos con un esquema fijo. No guarda, no calcula, no decide.
// - La clave vive únicamente en las Propiedades del script (GEMINI_KEY), nunca en el código ni en GitHub.
// - El nombre del modelo está en UNA configuración: CONFIG.gemini_modelo (Google cambia los nombres seguido).
// - Se le manda solo: los nombres de los médicos del sector, el mes y lo que escribió el médico.
//   Nunca datos de pacientes ni motivos de licencia (la pantalla le pide al médico que no los escriba).
// - Si no responde (sin cupo, caído, sin clave): ErrorSinInterprete → la pantalla pasa al plan B (tocar el día).

const GEMINI_MODELO_POR_DEFECTO = 'gemini-2.5-flash';
const GEMINI_SEGUNDOS = 20;

function modeloGemini_() { return String(cfg_('gemini_modelo') || GEMINI_MODELO_POR_DEFECTO).trim(); }

// Esquema de salida (subconjunto OpenAPI que acepta Gemini). Ningún campo admite un motivo.
function esquemaGemini_() {
  const entero = { type: 'INTEGER', nullable: true };
  return {
    type: 'OBJECT',
    properties: {
      mes: entero,
      fijas_siguen_igual: { type: 'BOOLEAN', nullable: true },
      registros: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            accion: { type: 'STRING', enum: ['agregar', 'quitar'] },
            tipo: { type: 'STRING', enum: ['fija', 'reemplazo', 'vacaciones', 'licencia', 'ausencia_sin_aclarar'], nullable: true },
            dias: { type: 'ARRAY', items: { type: 'INTEGER' } },
            dia_de_la_semana: { type: 'ARRAY', items: { type: 'STRING', enum: ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'] } },
            excepto: { type: 'ARRAY', items: { type: 'INTEGER' } },
            excepto_cambiado_con: { type: 'STRING', nullable: true },
            desde: entero,
            hasta: entero,
            semana_del: entero,
            semana_numero: entero,
            ordinal: entero,
            finde_del: entero,
            turno: { type: 'STRING', enum: ['dia', 'noche', '24h'], nullable: true },
            reemplaza_a: { type: 'STRING', nullable: true },
            nombre_como_lo_dijo: { type: 'STRING', nullable: true }
          },
          required: ['accion', 'tipo', 'dias', 'dia_de_la_semana', 'excepto', 'excepto_cambiado_con', 'desde', 'hasta', 'semana_del', 'semana_numero', 'ordinal', 'finde_del', 'turno', 'reemplaza_a', 'nombre_como_lo_dijo']
        }
      },
      no_entendido: { type: 'ARRAY', items: { type: 'STRING' } },
      habla_de_otro_medico: { type: 'ARRAY', items: { type: 'STRING' } },
      borrar_todo: { type: 'BOOLEAN' },
      pregunta_resumen: { type: 'BOOLEAN' }
    },
    required: ['mes', 'fijas_siguen_igual', 'registros', 'no_entendido', 'habla_de_otro_medico', 'borrar_todo', 'pregunta_resumen']
  };
}

function instruccionesGemini_(datos) {
  return [
    'Sos un traductor de frases de médicos de guardia de una terapia intensiva argentina a datos. No respondas al médico: solo devolvé el JSON del esquema.',
    'Mes que está cargando: ' + datos.nombre_mes + ' (mes número ' + datos.mes_numero + '). Último día del mes: ' + datos.ultimo_dia + '.',
    'Médicos del sector (nombre y apellido): ' + datos.nombres.join('; ') + '.',
    datos.pregunta ? 'Lo último que le preguntó la app: "' + datos.pregunta + '".' : '',
    'Reglas:',
    '- Tipos: "fija" (sus guardias de todas las semanas), "reemplazo" (cubre a otro médico), "vacaciones", "licencia", "ausencia_sin_aclarar" (dice que no está pero no dice si es vacaciones o licencia).',
    '- NO calcules fechas. "todos los martes" → dia_de_la_semana ["martes"] y dias []. "el jueves" sin número → dia_de_la_semana ["jueves"] y dias [].',
    '- Si dice número y día de la semana ("el sábado 10"), poné los dos: dias [10] y dia_de_la_semana ["sabado"], aunque no coincidan.',
    '- Si dice con quién cambió el día exceptuado ("menos el 19 que lo cambié con Pérez") → excepto_cambiado_con: el nombre EXACTO de la lista; si no lo dice, null.',
    '- "menos el 12" o "excepto el 12" → excepto [12]. "del 3 al 17" → desde 3, hasta 17. "la semana del 15" → semana_del 15. "hasta fin de mes" → hasta ' + datos.ultimo_dia + '. "después" → desde = el día siguiente al hasta anterior.',
    '- "la primera semana" → semana_numero 1; "la segunda" → 2; "la última semana" → -1. "el último jueves" → dia_de_la_semana ["jueves"] y ordinal -1; "el primer lunes" → ordinal 1. "el finde del 16" o "el fin de semana del 16" → finde_del 16 y dias [].',
    '- Palabras que dependen de cuándo se escribe ("mañana", "pasado mañana", "hoy", "el finde que viene", "la semana que viene") → NO pongas ningún día: dias [] y sin dia_de_la_semana.',
    '- Un día que no existe ("el 32") → ponelo igual en dias ([32]): la app pregunta.',
    '- Si el día no está claro, dejalo vacío. Nunca inventes un dato que no esté en la frase.',
    '- Turno: "dia" (12 h de día), "noche" (12 h de noche), "24h". Si no lo dice, null.',
    '- reemplaza_a: el nombre EXACTO de la lista que corresponde. Aceptá apodos comunes (Fede = Federico, Tomi = Tomás, Caro = Carolina, Nico = Nicolás), solo nombre, solo apellido, sin tildes y errores de tipeo. Si hay duda entre dos, si no está en la lista o si lo nombra por otra cosa (nacionalidad, apodo raro, "el nuevo"), null. nombre_como_lo_dijo: como lo escribió el médico.',
    '- "x", "por", "le cubro a", "le hago la guardia a" = reemplazo. "nocturna" = noche; "diurna" = día; "24hs", "las 24" = 24h.',
    '- Saludos, agradecimientos y explicaciones que no agregan datos ("que lo cambié con Pérez", "porque me lo pidió") se ignoran: no van a no_entendido.',
    '- "borrá todo" o "empezar de cero" → borrar_todo true y ningún registro. Una pregunta sobre cuántas guardias tiene ("cuántas guardias tengo") → pregunta_resumen true y ningún registro.',
    '- Corregir o borrar ("al final no reemplazo a Álvaro", "sacá lo del 21") → accion "quitar" con lo que identifique (día, tipo o reemplaza_a). "lo del 21 era el 28" → un registro quitar con dias [21] y otro agregar con dias [28] y tipo null.',
    '- Si contesta que sus fijas siguen igual ("sí", "igual", "las mismas") → fijas_siguen_igual true; si dice que cambiaron → false.',
    '- mes: solo si nombra un mes distinto o el mismo mes explícitamente; si no, null.',
    '- Lo que hace OTRO médico ("la noche se la queda Pérez") → habla_de_otro_medico, con el texto. No es un registro.',
    '- Guardias que no son semanales ("cada 4 días", "un martes sí y otro no", "día por medio") → NO las calcules: el texto va a no_entendido.',
    '- Motivos de licencia o ausencia (estrés, enfermedad, médica, familiar, embarazo, etc.): se DESCARTAN siempre. No van a ningún campo, tampoco a no_entendido.',
    '- Todo lo demás que no puedas ubicar en un campo va a no_entendido, con el texto. Nunca descartes nada en silencio (salvo los motivos).',
    '- Si escribe datos de pacientes, ignoralos: no los copies en ningún campo.'
  ].filter(Boolean).join('\n');
}

function datosParaGemini_(ctx, pregunta) {
  return {
    mes_numero: Number(ctx.mes.slice(5)),
    nombre_mes: nombreMesAnio_(ctx.mes),
    ultimo_dia: Number(ultimoDia_(ctx.mes).slice(8)),
    nombres: medicos_().map(function (o) { return o.nombre_apellido; }),
    pregunta: pregunta ? String(pregunta).slice(0, 200) : ''
  };
}

function interpretarTexto_(texto, ctx, pregunta) {
  return interpretarConGemini_(texto, datosParaGemini_(ctx, pregunta));
}

function interpretarConGemini_(texto, datos) {
  const clave = propiedad_('GEMINI_KEY');
  if (!clave) throw new ErrorSinInterprete('Sin clave de Gemini.');
  const modelo = modeloGemini_();
  const cuerpo = {
    systemInstruction: { parts: [{ text: instruccionesGemini_(datos) }] },
    contents: [{ role: 'user', parts: [{ text: String(texto).slice(0, 500) }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: esquemaGemini_() }
  };
  let r;
  try {
    r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(modelo) + ':generateContent', {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': clave },
      payload: JSON.stringify(cuerpo),
      muteHttpExceptions: true
    });
  } catch (e) {
    throw new ErrorSinInterprete('Gemini no responde: ' + e.message);
  }
  const codigo = r.getResponseCode();
  if (codigo !== 200) {
    // 429 = sin cupo; 5xx = caído. La clave nunca va al LOG.
    registrar_('sistema', 'gemini_error', 'HTTP ' + codigo + ' (' + modelo + ')');
    throw new ErrorSinInterprete('Gemini HTTP ' + codigo);
  }
  try {
    const j = JSON.parse(r.getContentText());
    const parte = j.candidates[0].content.parts.map(function (p) { return p.text || ''; }).join('');
    return JSON.parse(parte);
  } catch (e) {
    registrar_('sistema', 'gemini_error', 'respuesta ilegible (' + modelo + ')');
    throw new ErrorSinInterprete('Respuesta ilegible de Gemini.');
  }
}
