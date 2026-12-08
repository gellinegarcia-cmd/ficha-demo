// Charla del mes: el médico cuenta sus guardias hablando o escribiendo y Fichá completa el calendario.
//
// Reparto del trabajo:
// - Gemini (Gemini.js) SOLO convierte la frase en datos con un esquema fijo. No calcula fechas ni guarda nada.
// - Este archivo decide: valida contra el mes real y los compañeros, arma el borrador y pregunta lo que falta,
//   de a UNA pregunta por vez, con frases fijas (sin palabras técnicas, máximo 2 botones; 4 para elegir días).
// - Nada se guarda hasta "Confirmar": el borrador vive en el celular y viaja en cada mensaje (charla).
//   Al confirmar se vuelve a validar todo con las mismas reglas de siempre (cargarGuardia_, agregarVacaciones_...).

class ErrorSinInterprete extends Error {}

const DIAS_CORTOS = { lunes: 'Lun', martes: 'Mar', miercoles: 'Mié', jueves: 'Jue', viernes: 'Vie', sabado: 'Sáb', domingo: 'Dom' };
const TURNO_CHARLA = { '24H': '24 h', '12H_DIA': 'de día', '12H_NOCHE': 'de noche' };
const MAX_BOTONES_DIAS = 4;
// Guardias que rotan: no se calculan, se piden día por día.
const PATRON_NO_SEMANAL = /cada\s+\d+|cada\s+(dos|tres|cuatro|cinco|seis)\b|por\s+medio|uno\s+s[ií]\s+y\s+(otro|uno)\s+no|semana\s+(de\s+)?por\s+medio|alternad/i;

// ---------- Ayudas de texto ----------
function diaTexto_(fecha) { return (DIAS_CON_TILDE[DIAS[diaSemana_(fecha)]] || DIAS[diaSemana_(fecha)]) + ' ' + Number(fecha.slice(8)); }
function diaBoton_(fecha) { return DIAS_CORTOS[DIAS[diaSemana_(fecha)]] + ' ' + Number(fecha.slice(8)); }
function rangoTexto_(desde, hasta) { return desde === hasta ? 'el ' + diaTexto_(desde) : 'del ' + Number(desde.slice(8)) + ' al ' + Number(hasta.slice(8)); }
function primerNombre_(nombre) {
  const p = String(nombre || '').trim().split(/\s+/);
  return capital_((p.length > 1 ? p[0] : p[0] || '').toLowerCase());
}
function fechaDelMes_(mes, n) {
  const d = Number(n);
  if (!(d >= 1 && d <= 31)) return '';
  const f = mes + '-' + (d < 10 ? '0' : '') + d;
  return esFechaValida_(f) && mesDe_(f) === mes ? f : '';
}
function fijasTexto_(fijas) {
  const partes = fijas.map(function (f) { return (DIAS_CON_TILDE[f.dia_semana] || f.dia_semana) + ' ' + TURNO_CHARLA[f.turno]; });
  return partes.length > 1 ? partes.slice(0, -1).join(', ') + ' y ' + partes[partes.length - 1] : partes[0] || '';
}
function sinTildes_(t) { return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); }

// ---------- Contexto: lo que el código sabe del mes (no se le manda a Gemini salvo los nombres) ----------
function contextoCharla_(m, mes) {
  const misFijas = fijasVigentes_().filter(function (f) { return f.medico_id === m.id; })
    .map(function (f) { return { dia_semana: normalizarDia_(f.dia_semana), turno: f.turno, tipo: f.tipo }; });
  const delMes = filas_('GUARDIAS').filter(function (g) { return g.estado !== ESTADO.ANULADA && mesDe_(g.fecha) === mes; });
  const companeros = medicos_().filter(function (o) { return o.id !== m.id && !esSoloReemplazo_(o); });
  const ausencias = filas_('VACACIONES').filter(function (v) {
    return v.medico_id === m.id && v.estado !== 'cancelada' && v.hasta >= mes + '-01' && v.desde <= ultimoDia_(mes);
  });
  return { m: m, mes: mes, hoy: hoy_(), fijas: misFijas, delMes: delMes, companeros: companeros, ausencias: ausencias };
}
function misGuardias_(ctx) {
  return ctx.delMes.filter(function (g) { return g.medico_que_hizo_id === ctx.m.id || g.medico_titular_id === ctx.m.id; });
}

// El médico al que se refiere: nombre exacto de la lista, o un nombre/apellido que sea de uno solo.
function buscarCompanero_(ctx, nombre) {
  const t = normalizarNombre_(nombre);
  if (!t) return { medico: null, varios: [] };
  const exacto = ctx.companeros.find(function (o) { return normalizarNombre_(o.nombre_apellido) === t; });
  if (exacto) return { medico: exacto, varios: [] };
  const partes = t.split(' ').filter(function (p) { return p.length >= 3; });
  const coinciden = ctx.companeros.filter(function (o) {
    const palabras = normalizarNombre_(o.nombre_apellido).split(' ');
    return partes.length > 0 && partes.every(function (p) { return palabras.some(function (w) { return w === p || (p.length >= 4 && seParece_(w, p)); }); });
  });
  return coinciden.length === 1 ? { medico: coinciden[0], varios: [] } : { medico: null, varios: coinciden };
}

// ---------- Estado de la charla ----------
function charlaNueva_(mes) {
  return { mes: mes, pasos: { fijas: false, reemplazos: false, ausencias: false }, cambios: [], cola: [], pendiente: null, sig: 1 };
}
function limpiarCharla_(c, mes) {
  const base = charlaNueva_(mes);
  if (!c || typeof c !== 'object' || c.mes !== mes) return base;
  return {
    mes: mes,
    pasos: { fijas: !!(c.pasos && c.pasos.fijas), reemplazos: !!(c.pasos && c.pasos.reemplazos), ausencias: !!(c.pasos && c.pasos.ausencias) },
    cambios: Array.isArray(c.cambios) ? c.cambios.slice(0, 60) : [],
    cola: Array.isArray(c.cola) ? c.cola.slice(0, 30) : [],
    pendiente: c.pendiente && typeof c.pendiente === 'object' ? c.pendiente : null,
    sig: Number(c.sig) || 1
  };
}

// ---------- Entrada: un mensaje escrito o un botón ----------
// entrada = { texto } o { boton }. Devuelve la charla nueva, los mensajes de Fichá y los botones.
function charlar_(m, charlaIn, entrada, mes) {
  const c = limpiarCharla_(charlaIn, mes);
  const ctx = contextoCharla_(m, mes);
  const sal = { mensajes: [], botones: [], planB: false };
  const e = entrada || {};
  if (e.inicio) {
    // Al abrir: si quedó una pregunta sin contestar, se repite; si no, la siguiente del orden.
    if (c.pendiente) { repetirPendiente_(c, sal); return respuestaCharla_(c, sal); }
  } else if (e.boton !== undefined && e.boton !== null) {
    resolverPendiente_(c, ctx, sal, String(e.boton));
  } else {
    const texto = String(e.texto || '').trim().slice(0, 500);
    if (!texto) return respuestaCharla_(c, sal);
    if (!responderConTexto_(c, ctx, sal, texto)) {
      let datos;
      try {
        datos = interpretarTexto_(texto, ctx, c.pendiente ? c.pendiente.pregunta : '');
      } catch (err) {
        if (!(err instanceof ErrorSinInterprete)) throw err;
        sal.planB = true;
        sal.mensajes.push('Ahora no te entiendo. Tocá el día en el calendario.');
        return respuestaCharla_(c, sal);
      }
      // Si había una pregunta sin contestar y dijo otra cosa, esa pregunta vuelve después.
      if (c.pendiente && c.pendiente.item) c.cola.push(c.pendiente.item);
      c.pendiente = null;
      encolar_(c, ctx, sal, limpiarInterpretacion_(datos, ctx));
    }
  }
  avanzar_(c, ctx, sal);
  return respuestaCharla_(c, sal);
}

function respuestaCharla_(c, sal) {
  return { charla: c, mensajes: sal.mensajes, botones: sal.botones, plan_b: sal.planB };
}

// Respuestas cortas que no necesitan a Gemini: sí/no, turno, número de día, tipo de ausencia.
function responderConTexto_(c, ctx, sal, texto) {
  const p = c.pendiente;
  if (!p) return false;
  const t = sinTildes_(texto).replace(/[.!¡¿?,]/g, ' ').trim();
  const opciones = p.botones || [];
  const elegir = function (valor) { resolverPendiente_(c, ctx, sal, valor); return true; };
  const palabras = t.split(/\s+/).filter(Boolean).length;
  if (palabras <= 3 && /^(si|sii+|dale|ok|okey|listo|correcto|confirmo|de una|exacto|igual|si igual|las mismas)(\s|$)/.test(t)) {
    if (opciones.some(function (b) { return b.valor === 'si'; })) return elegir('si');
  }
  // Guardias que rotan, dichas una por una: "2, 6, 10, 14".
  if (p.pregunta === 'dias_texto' && /^[\d\s,y]+$/.test(t)) {
    const dias = (t.match(/\d{1,2}/g) || []).map(Number);
    if (dias.length) {
      c.pendiente = null;
      c.cola.unshift({ k: 'fija', r: { accion: 'agregar', tipo: 'fija', dias: dias, dia_de_la_semana: [], excepto: [], desde: null, hasta: null, semana_del: null, turno: null, reemplaza_a: null, nombre_como_lo_dijo: null } });
      return true;
    }
  }
  if (/^(no|nop|nada|ninguno|ninguna|tampoco)(\s|$)/.test(t) && palabras <= 3) {
    if (opciones.some(function (b) { return b.valor === 'no'; })) return elegir('no');
  }
  if (p.pregunta === 'turno' || p.pregunta === 'turno12') {
    if (/noche/.test(t)) return elegir('12H_NOCHE');
    if (/dia|manana|tarde/.test(t)) return elegir('12H_DIA');
    if (/24/.test(t) && p.pregunta === 'turno') return elegir('24H');
  }
  if (p.pregunta === 'tipo_aus') {
    if (/vacac/.test(t)) return elegir('vacaciones');
    if (/licen|enferm|estres|medic|famil|maternidad|paternidad/.test(t)) return elegir('licencia');
  }
  if (p.pregunta === 'dia' && /^\d{1,2}$/.test(t)) {
    const f = fechaDelMes_(ctx.mes, t);
    if (f) return elegir(f);
  }
  return false;
}

// ---------- Lo que devuelve Gemini: se revisa campo por campo (el código no confía en el modelo) ----------
const TIPOS_CHARLA = ['fija', 'reemplazo', 'vacaciones', 'licencia', 'ausencia_sin_aclarar'];
function limpiarInterpretacion_(d, ctx) {
  const x = d && typeof d === 'object' ? d : {};
  const lista = function (v) { return Array.isArray(v) ? v : []; };
  const numeros = function (v) { return lista(v).map(Number).filter(function (n) { return Number.isInteger(n) && n >= 1 && n <= 31; }); };
  const textos = function (v) { return lista(v).map(function (s) { return String(s || '').trim().slice(0, 200); }).filter(Boolean); };
  const num = function (v) { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= 31 ? n : null; };
  return {
    mes: Number.isInteger(Number(x.mes)) && Number(x.mes) >= 1 && Number(x.mes) <= 12 && x.mes !== null ? Number(x.mes) : null,
    fijas_siguen_igual: x.fijas_siguen_igual === true ? true : x.fijas_siguen_igual === false ? false : null,
    registros: lista(x.registros).slice(0, 20).map(function (r) {
      r = r && typeof r === 'object' ? r : {};
      return {
        accion: r.accion === 'quitar' ? 'quitar' : 'agregar',
        tipo: TIPOS_CHARLA.indexOf(r.tipo) >= 0 ? r.tipo : null,
        dias: numeros(r.dias),
        // "el 32": se guarda aparte para preguntar, nunca se adivina.
        dias_inexistentes: lista(r.dias).map(Number).filter(function (n) { return Number.isFinite(n) && !(n >= 1 && n <= 31); }).concat(
          lista(r.dias).map(Number).filter(function (n) { return n >= 29 && n <= 31 && !fechaDelMes_(ctx.mes, n); })),
        dia_de_la_semana: lista(r.dia_de_la_semana).map(normalizarDia_).filter(function (dd) { return DIAS.indexOf(dd) >= 0; }),
        excepto: numeros(r.excepto),
        excepto_cambiado_con: r.excepto_cambiado_con ? String(r.excepto_cambiado_con).slice(0, 80) : null,
        desde: num(r.desde),
        hasta: num(r.hasta),
        semana_del: num(r.semana_del),
        semana_numero: [1, 2, 3, 4, 5, -1].indexOf(Number(r.semana_numero)) >= 0 && r.semana_numero !== null ? Number(r.semana_numero) : null,
        ordinal: [1, 2, 3, 4, 5, -1].indexOf(Number(r.ordinal)) >= 0 && r.ordinal !== null ? Number(r.ordinal) : null,
        finde_del: num(r.finde_del),
        turno: TURNOS[r.turno] ? r.turno : r.turno === 'dia' ? '12H_DIA' : r.turno === 'noche' ? '12H_NOCHE' : r.turno === '24h' ? '24H' : null,
        reemplaza_a: r.reemplaza_a ? String(r.reemplaza_a).slice(0, 80) : null,
        nombre_como_lo_dijo: r.nombre_como_lo_dijo ? String(r.nombre_como_lo_dijo).slice(0, 80) : null
      };
    }),
    no_entendido: textos(x.no_entendido),
    habla_de_otro_medico: textos(x.habla_de_otro_medico),
    borrar_todo: x.borrar_todo === true,
    pregunta_resumen: x.pregunta_resumen === true
  };
}

// Pasa lo interpretado a la cola de cosas por resolver, en orden.
function encolar_(c, ctx, sal, d) {
  const mesNum = Number(ctx.mes.slice(5));
  const items = [];
  if (d.fijas_siguen_igual === true) items.push({ k: 'fijas_igual' });
  if (d.fijas_siguen_igual === false && !d.registros.some(function (r) { return r.tipo === 'fija'; })) items.push({ k: 'fijas_no' });
  if (d.borrar_todo) items.push({ k: 'borrar_todo' });
  if (d.pregunta_resumen) items.push({ k: 'resumen' });
  // "no, lo del 21 era el 28": quitar un día y agregar otro sin decir qué es → mover.
  const quitar = d.registros.filter(function (r) { return r.accion === 'quitar'; });
  const agregarSinTipo = d.registros.filter(function (r) { return r.accion === 'agregar' && !r.tipo && r.dias.length === 1; });
  let mover = null;
  if (quitar.length === 1 && quitar[0].dias.length === 1 && agregarSinTipo.length === 1) {
    mover = { k: 'mover', de: quitar[0].dias[0], a: agregarSinTipo[0].dias[0], tipo: quitar[0].tipo, turno: agregarSinTipo[0].turno, reemplaza_a: quitar[0].reemplaza_a };
    items.push(mover);
  }
  d.registros.forEach(function (r) {
    if (mover && (r === quitar[0] || r === agregarSinTipo[0])) return;
    if (r.accion === 'quitar') return items.push({ k: 'quitar', r: r });
    if (r.dias_inexistentes.length && !r.dias.length && !r.desde && !r.hasta && !r.semana_del && !r.finde_del) {
      return items.push({ k: 'dia_inexistente', n: r.dias_inexistentes[0], r: r });
    }
    if (!r.tipo) {
      if (r.turno && !r.dias.length && !r.dia_de_la_semana.length) return; // solo un turno suelto: lo usa la pregunta pendiente
      return items.push({ k: 'no_entendido', texto: textoDeRegistro_(r) });
    }
    items.push({ k: r.tipo === 'fija' ? 'fija' : r.tipo === 'reemplazo' ? 'reemplazo' : 'ausencia', r: r });
  });
  d.habla_de_otro_medico.forEach(function (t) { items.push({ k: 'otro_medico', texto: t }); });
  d.no_entendido.forEach(function (t) { items.push({ k: 'no_entendido', texto: t }); });
  if (!items.length && d.fijas_siguen_igual === null) items.push({ k: 'no_entendido', texto: '' });
  if (d.mes && d.mes !== mesNum) {
    const unDia = d.registros.length === 1 && d.registros[0].dias.length === 1 ? d.registros[0].dias[0] : null;
    c.cola.unshift({ k: 'otro_mes', mes: d.mes, items: items, dia: unDia });
  } else {
    c.cola = items.concat(c.cola);
  }
}
function textoDeRegistro_(r) {
  return [r.dias.join(', '), r.dia_de_la_semana.join(', '), r.nombre_como_lo_dijo || ''].filter(Boolean).join(' ');
}

// ---------- El motor: resuelve la cola de a una cosa; si falta un dato, pregunta y se detiene ----------
function avanzar_(c, ctx, sal) {
  let vueltas = 0;
  while (!c.pendiente && c.cola.length && vueltas++ < 40) {
    procesarItem_(c, ctx, sal, c.cola.shift());
  }
  if (!c.pendiente) siguientePregunta_(c, ctx, sal);
}

function preguntar_(c, sal, pregunta, texto, botones, item, extra) {
  c.pendiente = Object.assign({ pregunta: pregunta, texto: texto, botones: botones || [], item: item || null }, extra || {});
  sal.mensajes.push(texto);
  sal.botones = botones || [];
}
function repetirPendiente_(c, sal) {
  sal.mensajes.push(c.pendiente.texto);
  sal.botones = c.pendiente.botones || [];
}

function procesarItem_(c, ctx, sal, it) {
  if (!it || !it.k) return;
  if (it.k === 'fijas_igual') { c.pasos.fijas = true; return; }
  if (it.k === 'fijas_no') return preguntarFijas_(c, sal);
  if (it.k === 'no_entendido') {
    if (PATRON_NO_SEMANAL.test(it.texto)) {
      return preguntar_(c, sal, 'dias_texto', 'Las guardias que rotan no las calculo. Decime los días uno por uno, ej: 3, 7, 11.', [], null);
    }
    const cita = it.texto ? '"' + (it.texto.length > 40 ? it.texto.slice(0, 40) + '…' : it.texto) + '"' : 'eso';
    return preguntar_(c, sal, 'reformular', 'Esto no lo entendí: ' + cita + '. ¿Me lo decís de otra forma?', [], null);
  }
  if (it.k === 'otro_medico') {
    const quien = ctx.companeros.find(function (o) {
      return normalizarNombre_(it.texto).split(' ').some(function (p) { return p.length >= 3 && normalizarNombre_(o.nombre_apellido).split(' ').indexOf(p) >= 0; });
    });
    sal.mensajes.push(quien ? 'Eso lo carga ' + comoLoDijo_(it.texto, quien) + ' en su Fichá.' : 'Lo de otro médico lo carga cada uno en su Fichá.');
    return;
  }
  if (it.k === 'otro_mes') {
    if (it.dia) {
      return preguntar_(c, sal, 'otro_mes', 'Estás cargando ' + nombreMes_(ctx.mes) + '. ¿Era el ' + it.dia + ' de ' + nombreMes_(ctx.mes) + '?',
        [{ texto: 'Sí, de ' + nombreMes_(ctx.mes), valor: 'este' }, { texto: 'No, era de ' + MESES[it.mes - 1], valor: 'otro' }], it);
    }
    return preguntar_(c, sal, 'otro_mes', 'Estás cargando ' + nombreMes_(ctx.mes) + '. ¿Eso es de ' + MESES[it.mes - 1] + '?',
      [{ texto: 'Es de ' + nombreMes_(ctx.mes), valor: 'este' }, { texto: 'Es de ' + MESES[it.mes - 1], valor: 'otro' }], it);
  }
  if (it.k === 'borrar_todo') {
    return preguntar_(c, sal, 'borrar_todo', '¿Borro todo lo que cargaste de ' + nombreMes_(ctx.mes) + '?', [{ texto: 'Sí', valor: 'si' }, { texto: 'No', valor: 'no' }], it);
  }
  if (it.k === 'resumen') { sal.mensajes.push(capital_(resumenCharla_(c, ctx)) + '.'); return; }
  if (it.k === 'dia_inexistente') {
    const texto = 'El ' + it.n + ' no existe en ' + nombreMes_(ctx.mes) + '. ¿Qué día era?';
    const conTipo = it.r.tipo === 'reemplazo' ? { k: 'reemplazo', r: it.r } : it.r.tipo && it.r.tipo !== 'fija' ? { k: 'ausencia', r: it.r } : null;
    return preguntar_(c, sal, conTipo ? 'dia' : 'reformular', texto, [], conTipo);
  }
  if (it.k === 'fija') return procesarFija_(c, ctx, sal, it);
  if (it.k === 'reemplazo') return procesarReemplazo_(c, ctx, sal, it);
  if (it.k === 'ausencia') return procesarAusencia_(c, ctx, sal, it);
  if (it.k === 'quitar') return procesarQuitar_(c, ctx, sal, it);
  if (it.k === 'mover') return procesarMover_(c, ctx, sal, it);
  if (it.k === 'libre') return dejarLibre_(c, ctx, sal, it.fecha);
  if (it.k === 'cambiado') return dejarCambiado_(c, ctx, sal, it);
  if (it.k === 'libre_ok') {
    return preguntar_(c, sal, 'libre_ok', 'El ' + diaTexto_(it.fecha) + ' no hacés tu fija. ¿La dejo libre para que alguien la cubra?',
      [{ texto: 'Sí', valor: 'si' }, { texto: 'No, me equivoqué', valor: 'no' }], it);
  }
}

function preguntarFijas_(c, sal) {
  return preguntar_(c, sal, 'fijas_texto', '¿Qué días hacés y en qué turno? Ej: martes 24 h.', [], null);
}

// --- Fijas ---
function procesarFija_(c, ctx, sal, it) {
  const r = it.r;
  if (r.dias.length && !r.dia_de_la_semana.length) {
    // Días sueltos (guardias que rotan, dichas una por una): se anotan para este mes.
    if (!r.turno) {
      return preguntar_(c, sal, 'turno', '¿De día, de noche o las 24 h?', botonesTurno_(), it);
    }
    const fechas = r.dias.map(function (n) { return fechaDelMes_(ctx.mes, n); }).filter(Boolean);
    if (!fechas.length) { sal.mensajes.push('Esos días no son de ' + nombreMes_(ctx.mes) + '.'); return; }
    agregarCambio_(c, { tipo: 'fijas_fechas', fechas: fechas, turno: r.turno });
    c.pasos.fijas = true;
    sal.mensajes.push('Anoté tus guardias ' + TURNO_CHARLA[r.turno] + ': ' + fechas.map(function (f) { return Number(f.slice(8)); }).join(', ') + '.');
    return;
  }
  if (!r.dia_de_la_semana.length) return preguntarFijas_(c, sal);
  const actuales = ctx.fijas.filter(function (f) { return f.tipo === TIPO.CONTRATO; });
  const mismosDias = actuales.length && actuales.length === r.dia_de_la_semana.length &&
    r.dia_de_la_semana.every(function (dd) { return actuales.some(function (f) { return f.dia_semana === dd; }); }) &&
    (!r.turno || actuales.every(function (f) { return f.turno === r.turno; }));
  if (mismosDias) {
    c.pasos.fijas = true;
    // "todos los martes menos el 12": ese día queda a cubrir (sin preguntar: lo dijo él).
    r.excepto.map(function (n) { return fechaDelMes_(ctx.mes, n); }).filter(Boolean).reverse()
      .forEach(function (fecha) { c.cola.unshift(itemExcepcion_(ctx, r, fecha)); });
    return;
  }
  // Cambian las fijas: desde este mes en adelante.
  let turno = r.turno;
  if (!turno && actuales.length && actuales.every(function (f) { return f.turno === actuales[0].turno; })) turno = actuales[0].turno;
  if (!turno) return preguntar_(c, sal, 'turno', '¿De día, de noche o las 24 h?', botonesTurno_(), it);
  const filas = r.dia_de_la_semana.map(function (dd) { return { dia_semana: dd, turno: turno, tipo: TIPO.CONTRATO }; });
  try { validarFija_(filas, esSoloReemplazo_(ctx.m)); } catch (err) {
    if (!(err instanceof ErrorUsuario)) throw err;
    return preguntar_(c, sal, 'fijas_texto', err.message.replace('El contrato tiene que', 'Tus fijas tienen que') + ' ¿Qué días hacés?', [], null);
  }
  c.cambios = c.cambios.filter(function (x) { return x.tipo !== 'fijas'; });
  agregarCambio_(c, { tipo: 'fijas', filas: filas });
  c.pasos.fijas = true;
  sal.mensajes.push('Cambio tus fijas a ' + fijasTexto_(filas) + ', desde este mes.');
  r.excepto.map(function (n) { return fechaDelMes_(ctx.mes, n); }).filter(Boolean).reverse()
    .forEach(function (fecha) { c.cola.unshift(itemExcepcion_(ctx, r, fecha)); });
}

// "menos el 19": con un compañero nombrado queda cambiado con él (sin aviso al sector);
// sin explicación, se pregunta si queda libre para que alguien la cubra.
function itemExcepcion_(ctx, r, fecha) {
  const con = r.excepto_cambiado_con ? buscarCompanero_(ctx, r.excepto_cambiado_con).medico : null;
  return con ? { k: 'cambiado', fecha: fecha, con_id: con.id } : { k: 'libre_ok', fecha: fecha };
}
function dejarCambiado_(c, ctx, sal, it) {
  const g = misGuardias_(ctx).find(function (x) { return x.fecha === it.fecha && x.medico_titular_id === ctx.m.id && x.medico_que_hizo_id === ctx.m.id; });
  if (!g) { sal.mensajes.push('El ' + diaTexto_(it.fecha) + ' no tenés fija.'); return; }
  if (c.cambios.some(function (x) { return x.guardia_id === g.id; })) return;
  const con = buscarPorId_('MEDICOS', it.con_id);
  const nombre = primerNombre_(con.nombre_apellido);
  agregarCambio_(c, { tipo: 'cambiado', fecha: it.fecha, guardia_id: g.id, con_id: it.con_id, nombre: nombre });
  sal.mensajes.push('Listo: el ' + diaTexto_(it.fecha) + ' queda cambiado con ' + nombre + '. Lo carga ' + nombre + '.');
}
// Una fija suya que no hace: queda a cubrir.
function dejarLibre_(c, ctx, sal, fecha) {
  const g = misGuardias_(ctx).find(function (x) { return x.fecha === fecha && x.medico_titular_id === ctx.m.id && x.medico_que_hizo_id === ctx.m.id; });
  if (!g) { sal.mensajes.push('El ' + diaTexto_(fecha) + ' no tenés fija.'); return; }
  if (c.cambios.some(function (x) { return x.tipo === 'libre' && x.guardia_id === g.id; })) return;
  agregarCambio_(c, { tipo: 'libre', fecha: fecha, guardia_id: g.id });
  sal.mensajes.push('Listo: el ' + diaTexto_(fecha) + ' queda a cubrir.');
}

function botonesTurno_() {
  return [{ texto: 'Día', valor: '12H_DIA' }, { texto: 'Noche', valor: '12H_NOCHE' }, { texto: '24 h', valor: '24H' }];
}

// --- Reemplazos ---
function procesarReemplazo_(c, ctx, sal, it) {
  const r = it.r;
  c.pasos.reemplazos = true;
  // Varios días en una frase: uno por uno.
  if (r.dias.length > 1) {
    r.dias.slice(1).reverse().forEach(function (n) { c.cola.unshift({ k: 'reemplazo', r: Object.assign({}, r, { dias: [n] }) }); });
    r.dias = [r.dias[0]];
  }
  // A quién
  if (!it.titular_id) {
    const nombre = r.reemplaza_a || r.nombre_como_lo_dijo;
    if (!nombre) return preguntar_(c, sal, 'cual_medico', '¿A quién reemplazás?', botonesCompaneros_(ctx), it);
    const b = buscarCompanero_(ctx, nombre);
    if (!b.medico) {
      if (b.varios.length >= 2 && b.varios.length <= MAX_BOTONES_DIAS) {
        return preguntar_(c, sal, 'cual_medico', '¿A cuál ' + (r.nombre_como_lo_dijo || nombre) + '?',
          b.varios.map(function (o) { return { texto: o.nombre_apellido, valor: o.id }; }), it);
      }
      // Un nombre ("perez"): "No tengo a Perez en Terapia". Otra cosa ("el venezolano"): no se adivina.
      const dicho = String(r.nombre_como_lo_dijo || nombre).trim();
      const esNombre = /^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ']+$/.test(dicho);
      return preguntar_(c, sal, 'cual_medico', esNombre ? 'No tengo a ' + capital_(dicho.toLowerCase()) + ' en Terapia. ¿A quién reemplazás?' : '¿A quién reemplazás?',
        botonesCompaneros_(ctx), it);
    }
    it.titular_id = b.medico.id;
  }
  const titular = buscarPorId_('MEDICOS', it.titular_id);
  const corto = primerNombre_(titular.nombre_apellido);
  // Qué día
  if (!it.fecha && r.finde_del && !r.dias.length) {
    const f = fechaDelMes_(ctx.mes, r.finde_del);
    const sab = f && DIAS[diaSemana_(f)] === 'sabado' ? f : f && DIAS[diaSemana_(f)] === 'domingo' ? sumarDias_(f, -1) : '';
    if (sab) {
      const dom = sumarDias_(sab, 1);
      const opciones = [sab, dom].filter(function (x) { return mesDe_(x) === ctx.mes; });
      if (opciones.length === 1) { r.dias = [Number(opciones[0].slice(8))]; }
      else {
        return preguntar_(c, sal, 'finde', '¿' + capital_(diaTexto_(sab)) + ', ' + diaTexto_(dom) + ' o los dos?',
          [{ texto: diaBoton_(sab), valor: sab }, { texto: diaBoton_(dom), valor: dom }, { texto: 'Los dos', valor: 'los_dos' }], it, { opciones: [sab, dom] });
      }
    }
  }
  if (!it.fecha && r.ordinal && r.dia_de_la_semana.length === 1 && !r.dias.length) {
    const todas = diasDeLaSemanaEnMes_(ctx.mes, r.dia_de_la_semana);
    const elegida = r.ordinal === -1 ? todas[todas.length - 1] : todas[r.ordinal - 1];
    if (elegida) it.fecha = elegida;
  }
  if (!it.fecha) {
    if (!r.dias.length) {
      const opciones = diasDeLaSemanaEnMes_(ctx.mes, r.dia_de_la_semana);
      if (r.dia_de_la_semana.length && opciones.length) {
        if (opciones.length <= MAX_BOTONES_DIAS) {
          return preguntar_(c, sal, 'dia', '¿Qué ' + (DIAS_CON_TILDE[r.dia_de_la_semana[0]] || r.dia_de_la_semana[0]) + '?',
            opciones.map(function (f) { return { texto: String(Number(f.slice(8))), valor: f }; }), it);
        }
        return preguntar_(c, sal, 'dia', '¿Qué día? Decime el número.', [], it);
      }
      return preguntar_(c, sal, 'dia', '¿Qué día lo reemplazás?', [], it);
    }
    const fecha = fechaDelMes_(ctx.mes, r.dias[0]);
    if (!fecha) { sal.mensajes.push('El ' + r.dias[0] + ' no existe en ' + nombreMes_(ctx.mes) + '.'); return; }
    // "el sábado 10" cuando el 10 es domingo: se pregunta.
    if (r.dia_de_la_semana.length === 1 && DIAS[diaSemana_(fecha)] !== r.dia_de_la_semana[0]) {
      const otra = fechaCercanaConDia_(fecha, r.dia_de_la_semana[0], ctx.mes);
      const botones = [otra, fecha].filter(Boolean).sort().map(function (f) { return { texto: diaBoton_(f), valor: f }; });
      return preguntar_(c, sal, 'dia', 'El ' + Number(fecha.slice(8)) + ' es ' + DIAS_CON_TILDE[DIAS[diaSemana_(fecha)]] + '. ¿Cuál era?', botones, it);
    }
    it.fecha = fecha;
  }
  // Qué turno. Si el titular tiene guardia ese día, se asume ese turno y se muestra claro.
  const suya = ctx.delMes.filter(function (g) { return g.medico_titular_id === titular.id && g.fecha === it.fecha; });
  if (!it.turno) {
    if (r.turno) it.turno = r.turno;
    else if (suya.length === 1 && !it.turno_preguntado) {
      it.turno_preguntado = true;
      const t = suya[0].turno;
      const botones = t === '24H' ? [{ texto: 'Sí, 24 h', valor: 'si' }, { texto: 'Solo 12 h', valor: '12' }] : [{ texto: 'Sí', valor: 'si' }, { texto: 'No', valor: 'no' }];
      return preguntar_(c, sal, 'turno_asumido', 'Reemplazás a ' + corto + ' el ' + diaTexto_(it.fecha) + ', ' + TURNO_CHARLA[t] + '. ¿Confirmo?', botones, it, { turno: t });
    } else {
      return preguntar_(c, sal, 'turno', '¿De día, de noche o las 24 h?', botonesTurno_(), it);
    }
  }
  // Sin superponerse con lo suyo (lo guardado y lo del borrador).
  const choque = choqueConLoMio_(c, ctx, it.fecha, it.turno);
  if (choque) { sal.mensajes.push(choque); return; }
  // Sin duplicar.
  if (c.cambios.some(function (x) { return x.tipo === 'reemplazo' && x.fecha === it.fecha && turnosSePisan_(x.turno, it.turno); })) {
    sal.mensajes.push('Eso ya estaba anotado.');
    return;
  }
  // ¿El titular tenía libre ese turno? Si no, se pregunta (no es obligatorio que lo tenga libre).
  const delTitular = suya.filter(function (g) { return turnosSePisan_(g.turno, it.turno); });
  const libreParaCubrir = delTitular.some(function (g) { return esLibre_(g) || estaDeVacaciones_(titular.id, g.fecha, g.turno); });
  // "¿Seguro?" solo si el titular NO tiene guardia ese día (suele ser un error de fecha) o si ya la cubre otro.
  // Si la tiene y no la liberó, es un arreglo entre ellos: no se pregunta (al titular le llega el aviso para confirmarlo).
  const yaLaHaceOtro = delTitular.some(function (g) { return g.medico_que_hizo_id && g.medico_que_hizo_id !== titular.id && g.medico_que_hizo_id !== ctx.m.id; });
  if (!it.seguro && !libreParaCubrir && (yaLaHaceOtro || !delTitular.length)) {
    const texto = yaLaHaceOtro ? 'Esa guardia de ' + corto + ' ya la cubre otro médico. ¿Seguro?'
      : corto + ' no tiene guardia el ' + Number(it.fecha.slice(8)) + '. ¿Seguro?';
    return preguntar_(c, sal, 'seguro', texto, [{ texto: 'Sí, lo reemplazo', valor: 'si' }, { texto: 'No', valor: 'no' }], it);
  }
  agregarCambio_(c, { tipo: 'reemplazo', fecha: it.fecha, turno: it.turno, titular_id: titular.id, nombre: corto });
  sal.mensajes.push('Anoté: reemplazo a ' + corto + ', ' + diaTexto_(it.fecha) + ', ' + TURNO_CHARLA[it.turno] + '.');
}

function botonesCompaneros_(ctx) {
  return ctx.companeros.map(function (o) { return { texto: nombreCorto_(o.nombre_apellido), valor: o.id }; });
}
// "ANA GOMEZ" -> "Ana Gomez" (como está en la lista, con mayúscula inicial).
function nombreCorto_(nombre) {
  return String(nombre || '').toLowerCase().split(/\s+/).filter(Boolean).map(capital_).join(' ');
}
// Cómo lo nombró el médico ("Gomez", "Ana"): para contestarle con sus palabras.
function comoLoDijo_(texto, medico) {
  const palabras = normalizarNombre_(medico.nombre_apellido).split(' ');
  const dicha = String(texto || '').split(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+/).find(function (w) { return w.length >= 3 && palabras.indexOf(normalizarNombre_(w)) >= 0; });
  return capital_((dicha || palabras[palabras.length - 1]).toLowerCase());
}
// Semanas de lunes a domingo, cortadas al mes: [[desde, hasta], ...]
function semanasDelMes_(mes) {
  const salida = [];
  let actual = null;
  diasDelMes_(mes).forEach(function (f) {
    if (!actual || DIAS[diaSemana_(f)] === 'lunes') { actual = [f, f]; salida.push(actual); }
    actual[1] = f;
  });
  return salida;
}
// Resumen que arma el código (lo guardado + el borrador): "4 fijas y 2 reemplazos".
function resumenCharla_(c, ctx) {
  const mias = misGuardias_(ctx).filter(function (g) { return g.medico_que_hizo_id === ctx.m.id && !quitadaEnBorrador_(c, 'guardia', g.fecha, g.id); });
  const libres = c.cambios.filter(function (x) { return x.tipo === 'libre'; }).map(function (x) { return x.guardia_id; });
  const fijas = mias.filter(function (g) { return g.medico_titular_id === ctx.m.id && g.tipo === TIPO.CONTRATO && libres.indexOf(g.id) < 0 && !ausenteEnBorrador_(c, g.fecha); }).length;
  const reemplazos = mias.filter(function (g) { return g.medico_titular_id !== ctx.m.id; }).length + c.cambios.filter(function (x) { return x.tipo === 'reemplazo'; }).length;
  const partes = [fijas + (fijas === 1 ? ' fija' : ' fijas'), reemplazos + (reemplazos === 1 ? ' reemplazo' : ' reemplazos')];
  const aus = ctx.ausencias.length + c.cambios.filter(function (x) { return x.tipo === 'vacaciones' || x.tipo === 'licencia'; }).length;
  return partes.join(' y ') + (aus ? ', con ' + (aus === 1 ? 'una ausencia' : aus + ' ausencias') : '') + ' en ' + nombreMes_(ctx.mes);
}
function diasDeLaSemanaEnMes_(mes, dias) {
  if (!dias.length) return [];
  return diasDelMes_(mes).filter(function (f) { return dias.indexOf(DIAS[diaSemana_(f)]) >= 0; });
}
function fechaCercanaConDia_(fecha, dia, mes) {
  for (let i = 1; i <= 3; i++) {
    const antes = sumarDias_(fecha, -i), despues = sumarDias_(fecha, i);
    if (mesDe_(antes) === mes && DIAS[diaSemana_(antes)] === dia) return antes;
    if (mesDe_(despues) === mes && DIAS[diaSemana_(despues)] === dia) return despues;
  }
  return '';
}

// Qué tiene ya ese día (guardado + borrador). Devuelve el texto del choque o ''.
function choqueConLoMio_(c, ctx, fecha, turno) {
  if (ausenteEnBorrador_(c, fecha) || (estaDeVacaciones_(ctx.m.id, fecha, turno) && !quitadaEnBorrador_(c, 'ausencia', fecha))) return 'Ese día estás de ' + (tipoAusenciaEn_(c, ctx, fecha) || 'vacaciones') + '.';
  const g = misGuardias_(ctx).find(function (x) {
    return x.medico_que_hizo_id === ctx.m.id && x.fecha === fecha && turnosSePisan_(x.turno, turno) && !quitadaEnBorrador_(c, 'guardia', fecha, x.id) &&
      !c.cambios.some(function (y) { return y.tipo === 'libre' && y.guardia_id === x.id; });
  });
  if (g) return 'El ' + diaTexto_(fecha) + ' ya tenés ' + (g.medico_titular_id === ctx.m.id && g.tipo === TIPO.CONTRATO ? 'tu fija' : 'un reemplazo') + ' de ' + TURNOS[g.turno].nombre + '.';
  return '';
}
function ausenteEnBorrador_(c, fecha) {
  return c.cambios.some(function (x) { return (x.tipo === 'vacaciones' || x.tipo === 'licencia') && x.desde <= fecha && fecha <= x.hasta; });
}
function tipoAusenciaEn_(c, ctx, fecha) {
  const b = c.cambios.find(function (x) { return (x.tipo === 'vacaciones' || x.tipo === 'licencia') && x.desde <= fecha && fecha <= x.hasta; });
  return b ? b.tipo : tipoAusenciaDelDia_(ctx.m.id, fecha);
}
function quitadaEnBorrador_(c, clase, fecha, id) {
  return c.cambios.some(function (x) { return x.tipo === 'quitar' && x.clase === clase && (id ? x.ref === id : x.desde <= fecha && fecha <= x.hasta); });
}

// --- Vacaciones y licencias ---
function procesarAusencia_(c, ctx, sal, it) {
  const r = it.r;
  c.pasos.ausencias = true;
  if (!it.desde && it.fecha) { it.desde = it.fecha; it.hasta = it.fecha; }
  if (!it.desde) {
    let desde = null, hasta = null;
    if (r.semana_numero && !r.semana_del) {
      const semanas = semanasDelMes_(ctx.mes);
      const i = r.semana_numero === -1 ? semanas.length - 1 : r.semana_numero - 1;
      const s0 = semanas[i];
      // Semana cortada (el mes no empieza en lunes o no termina en domingo): se pregunta.
      const cortada = s0 && ((i === 0 && DIAS[diaSemana_(s0[0])] !== 'lunes') || (i === semanas.length - 1 && DIAS[diaSemana_(s0[1])] !== 'domingo'));
      if (s0 && cortada && !it.semana_elegida) {
        const otra = i === 0 ? semanas[1] : semanas[i - 1];
        const op = i === 0 ? [s0, otra] : [otra, s0];
        const t = function (x) { return 'del ' + Number(x[0].slice(8)) + ' al ' + Number(x[1].slice(8)); };
        return preguntar_(c, sal, 'semana', '¿' + capital_(t(op[0])) + ' o ' + t(op[1]) + '?',
          op.map(function (x) { return { texto: capital_(t(x)), valor: x[0] + '|' + x[1] }; }), it);
      }
      if (s0) { desde = s0[0]; hasta = s0[1]; }
    } else if (r.semana_del) {
      const f = fechaDelMes_(ctx.mes, r.semana_del);
      if (f) {
        const lunes = sumarDias_(f, -((diaSemana_(f) + 6) % 7));
        desde = lunes < ctx.mes + '-01' ? ctx.mes + '-01' : lunes;
        const domingo = sumarDias_(lunes, 6);
        hasta = domingo > ultimoDia_(ctx.mes) ? ultimoDia_(ctx.mes) : domingo;
      }
    } else if (r.desde || r.hasta) {
      const ultimo = Number(ultimoDia_(ctx.mes).slice(8));
      desde = fechaDelMes_(ctx.mes, Math.min(r.desde || 1, ultimo));
      hasta = fechaDelMes_(ctx.mes, Math.min(r.hasta || ultimo, ultimo));
    } else if (r.dias.length) {
      const ds = r.dias.slice().sort(function (a, b) { return a - b; });
      const seguidos = ds.every(function (n, i) { return i === 0 || n === ds[i - 1] + 1; });
      if (!seguidos) {
        // Días sueltos: una ausencia por día.
        ds.slice(1).reverse().forEach(function (n) { c.cola.unshift({ k: 'ausencia', r: Object.assign({}, r, { dias: [n] }) }); });
      }
      desde = fechaDelMes_(ctx.mes, ds[0]);
      hasta = fechaDelMes_(ctx.mes, seguidos ? ds[ds.length - 1] : ds[0]);
    }
    if (!desde || !hasta) return preguntar_(c, sal, 'aus_fechas', '¿De qué día a qué día?', [], it);
    if (desde > hasta) { const t = desde; desde = hasta; hasta = t; }
    it.desde = desde; it.hasta = hasta;
  }
  if (!it.tipo) it.tipo = r.tipo === 'vacaciones' || r.tipo === 'licencia' ? r.tipo : null;
  if (!it.tipo) {
    const cuando = it.desde === it.hasta ? 'El ' + Number(it.desde.slice(8)) : 'Del ' + Number(it.desde.slice(8)) + ' al ' + Number(it.hasta.slice(8));
    return preguntar_(c, sal, 'tipo_aus', cuando + ': ¿vacaciones o licencia?', [{ texto: 'Vacaciones', valor: 'vacaciones' }, { texto: 'Licencia', valor: 'licencia' }], it);
  }
  const pisa = c.cambios.some(function (x) { return (x.tipo === 'vacaciones' || x.tipo === 'licencia') && x.desde <= it.hasta && it.desde <= x.hasta; }) ||
    ctx.ausencias.some(function (v) { return v.desde <= it.hasta && it.desde <= v.hasta && !quitadaEnBorrador_(c, 'ausencia', v.desde, v.id); });
  if (pisa) { sal.mensajes.push('Esos días ya tenés una ausencia anotada.'); return; }
  agregarCambio_(c, { tipo: it.tipo, desde: it.desde, hasta: it.hasta });
  // Qué fijas suyas quedan a cubrir (para avisarle en una línea).
  const fijas = misGuardias_(ctx).filter(function (g) {
    return g.medico_titular_id === ctx.m.id && g.medico_que_hizo_id === ctx.m.id && g.fecha >= it.desde && g.fecha <= it.hasta && g.fecha >= ctx.hoy;
  });
  const quedan = fijas.length === 1 ? ' Tu ' + diaTexto_(fijas[0].fecha) + ' queda a cubrir.'
    : fijas.length > 1 ? ' ' + fijas.length + ' guardias tuyas quedan a cubrir.' : '';
  sal.mensajes.push('Anoté ' + it.tipo + ' ' + rangoTexto_(it.desde, it.hasta) + '.' + quedan);
}

// --- Quitar y mover ---
// Lo que se puede quitar: lo del borrador y lo ya guardado del mes (sus reemplazos y ausencias).
function candidatosQuitar_(c, ctx) {
  const lista = [];
  c.cambios.forEach(function (x) {
    if (x.tipo === 'reemplazo') lista.push({ de: 'borrador', id: x.id, tipo: 'reemplazo', fecha: x.fecha, turno: x.turno, titular_id: x.titular_id, texto: 'reemplazo a ' + x.nombre + ' del ' + diaTexto_(x.fecha) });
    if (x.tipo === 'vacaciones' || x.tipo === 'licencia') lista.push({ de: 'borrador', id: x.id, tipo: x.tipo, desde: x.desde, hasta: x.hasta, texto: x.tipo + ' ' + rangoTexto_(x.desde, x.hasta) });
    if (x.tipo === 'libre') lista.push({ de: 'borrador', id: x.id, tipo: 'libre', fecha: x.fecha, texto: 'guardia libre del ' + diaTexto_(x.fecha) });
  });
  misGuardias_(ctx).forEach(function (g) {
    if (g.medico_que_hizo_id !== ctx.m.id || g.medico_titular_id === ctx.m.id || quitadaEnBorrador_(c, 'guardia', g.fecha, g.id)) return;
    lista.push({ de: 'guardado', clase: 'guardia', id: g.id, tipo: 'reemplazo', fecha: g.fecha, turno: g.turno, titular_id: g.medico_titular_id,
      texto: 'reemplazo a ' + primerNombre_(nombreDe_(g.medico_titular_id) || 'puesto vacante') + ' del ' + diaTexto_(g.fecha) });
  });
  ctx.ausencias.forEach(function (v) {
    if (quitadaEnBorrador_(c, 'ausencia', v.desde, v.id)) return;
    const tipo = tipoAusencia_(v.tipo);
    lista.push({ de: 'guardado', clase: 'ausencia', id: v.id, tipo: tipo, desde: v.desde, hasta: v.hasta, texto: tipo + ' ' + rangoTexto_(v.desde, v.hasta) });
  });
  return lista;
}
function coincideQuitar_(x, r, ctx) {
  if (r.tipo === 'reemplazo' && x.tipo !== 'reemplazo') return false;
  if ((r.tipo === 'vacaciones' || r.tipo === 'licencia') && x.tipo !== r.tipo) return false;
  if (r.tipo === 'ausencia_sin_aclarar' && x.tipo !== 'vacaciones' && x.tipo !== 'licencia') return false;
  if (r.reemplaza_a) {
    const b = buscarCompanero_(ctx, r.reemplaza_a);
    if (!b.medico || x.titular_id !== b.medico.id) return false;
  }
  if (r.dias.length) {
    const fechas = r.dias.map(function (n) { return fechaDelMes_(ctx.mes, n); });
    const ok = fechas.some(function (f) { return x.fecha ? x.fecha === f : x.desde <= f && f <= x.hasta; });
    if (!ok) return false;
  }
  return true;
}
function procesarQuitar_(c, ctx, sal, it) {
  const candidatos = candidatosQuitar_(c, ctx).filter(function (x) { return coincideQuitar_(x, it.r, ctx); });
  if (!candidatos.length) { sal.mensajes.push('No encontré eso en tu mes.'); return; }
  if (candidatos.length > 1) {
    const botones = candidatos.slice(0, candidatos.length === 2 ? 2 : MAX_BOTONES_DIAS).map(function (x) {
      return { texto: x.fecha ? diaBoton_(x.fecha) : rangoTexto_(x.desde, x.hasta), valor: x.id };
    });
    if (candidatos.length === 2) botones.push({ texto: 'Los dos', valor: 'todos' });
    return preguntar_(c, sal, 'cual_quitar', candidatos.length === 2 ? 'Hay dos. ¿Cuál saco?' : '¿Cuál saco?', botones, it, { candidatos: candidatos.slice(0, MAX_BOTONES_DIAS) });
  }
  quitarYPreguntar_(c, sal, candidatos);
}
function quitarUno_(c, x) {
  if (x.de === 'borrador') c.cambios = c.cambios.filter(function (y) { return y.id !== x.id; });
  else agregarCambio_(c, { tipo: 'quitar', clase: x.clase, ref: x.id, fecha: x.fecha || '', desde: x.desde || x.fecha, hasta: x.hasta || x.fecha, texto: x.texto });
}
function quitarYPreguntar_(c, sal, lista) {
  const antes = JSON.parse(JSON.stringify(c.cambios));
  lista.forEach(function (x) { quitarUno_(c, x); });
  const texto = lista.length === 1 ? 'Saco tu ' + lista[0].texto + '. ¿Está bien?' : 'Saco los dos. ¿Está bien?';
  preguntar_(c, sal, 'revisar', texto, [{ texto: 'Sí', valor: 'si' }, { texto: 'Deshacer', valor: 'deshacer' }], null, { antes: antes });
}
function procesarMover_(c, ctx, sal, it) {
  const de = fechaDelMes_(ctx.mes, it.de), a = fechaDelMes_(ctx.mes, it.a);
  if (!de || !a) { sal.mensajes.push('Esos días no son de ' + nombreMes_(ctx.mes) + '.'); return; }
  const persona = it.reemplaza_a ? buscarCompanero_(ctx, it.reemplaza_a).medico : null;
  const candidatos = candidatosQuitar_(c, ctx).filter(function (x) { return x.tipo === 'reemplazo' && x.fecha === de && (!persona || x.titular_id === persona.id); });
  if (candidatos.length !== 1) { sal.mensajes.push(candidatos.length ? 'El ' + it.de + ' tenés más de una cosa: decime cuál.' : 'El ' + it.de + ' no tenés nada anotado.'); return; }
  const x = candidatos[0];
  const turno = it.turno || x.turno;
  const antes = JSON.parse(JSON.stringify(c.cambios));
  quitarUno_(c, x);
  const choque = choqueConLoMio_(c, ctx, a, turno);
  if (choque) { c.cambios = antes; sal.mensajes.push(choque); return; }
  const titular = buscarPorId_('MEDICOS', x.titular_id);
  const corto = titular ? primerNombre_(titular.nombre_apellido) : '';
  agregarCambio_(c, { tipo: 'reemplazo', fecha: a, turno: turno, titular_id: x.titular_id, nombre: corto });
  preguntar_(c, sal, 'revisar', 'Muevo tu reemplazo a ' + corto + ' (' + TURNO_CHARLA[turno] + ') del ' + diaTexto_(de) + ' al ' + diaTexto_(a) + '. ¿Está bien?',
    [{ texto: 'Sí', valor: 'si' }, { texto: 'Deshacer', valor: 'deshacer' }], null, { antes: antes });
}

function agregarCambio_(c, cambio) {
  cambio.id = 'b' + (c.sig++);
  c.cambios.push(cambio);
}

// ---------- Botones ----------
function resolverPendiente_(c, ctx, sal, valor) {
  const p = c.pendiente;
  if (!p) return;
  const vale = (p.botones || []).some(function (b) { return b.valor === valor; }) || p.pregunta === 'dia';
  if (!vale) { repetirPendiente_(c, sal); return; }
  c.pendiente = null;
  const it = p.item;
  switch (p.pregunta) {
    case 'fijas':
      if (valor === 'si') c.pasos.fijas = true; else preguntarFijas_(c, sal);
      return;
    case 'no_hay':
      c.pasos[p.paso] = true;
      return;
    case 'borrar_todo':
      if (valor === 'si') {
        const lista = candidatosQuitar_(c, ctx);
        c.cambios = c.cambios.filter(function (x) { return x.tipo === 'quitar'; });
        lista.filter(function (x) { return x.de === 'guardado'; }).forEach(function (x) { quitarUno_(c, x); });
        sal.mensajes.push('Listo, borré todo lo de ' + nombreMes_(ctx.mes) + '. Se guarda al confirmar.');
      } else sal.mensajes.push('Listo, no borré nada.');
      return;
    case 'finde':
      if (valor === 'los_dos') {
        c.cola.unshift({ k: 'reemplazo', r: Object.assign({}, it.r, { finde_del: null, dias: [Number(p.opciones[1].slice(8))] }), titular_id: it.titular_id });
        it.fecha = p.opciones[0];
      } else it.fecha = valor;
      c.cola.unshift(it);
      return;
    case 'semana': {
      const partes = valor.split('|');
      it.desde = partes[0]; it.hasta = partes[1];
      c.cola.unshift(it);
      return;
    }
    case 'libre_ok':
      if (valor === 'si') dejarLibre_(c, ctx, sal, it.fecha);
      else sal.mensajes.push('Listo, el ' + diaTexto_(it.fecha) + ' lo hacés vos.');
      return;
    case 'turno':
    case 'turno12':
      it.turno = valor;
      if (it.r && !it.r.turno) it.r.turno = valor;
      c.cola.unshift(it);
      return;
    case 'turno_asumido':
      if (valor === 'si') { it.turno = p.turno; c.cola.unshift(it); return; }
      if (valor === '12') return preguntar_(c, sal, 'turno12', '¿De día o de noche?', [{ texto: 'Día', valor: '12H_DIA' }, { texto: 'Noche', valor: '12H_NOCHE' }], it);
      return preguntar_(c, sal, 'turno', '¿De día, de noche o las 24 h?', botonesTurno_(), it);
    case 'dia':
      if (!esFechaValida_(valor) || mesDe_(valor) !== ctx.mes) { c.pendiente = p; repetirPendiente_(c, sal); return; }
      it.fecha = valor;
      c.cola.unshift(it);
      return;
    case 'cual_medico':
      if (!ctx.companeros.some(function (o) { return o.id === valor; })) { c.pendiente = p; repetirPendiente_(c, sal); return; }
      it.titular_id = valor;
      c.cola.unshift(it);
      return;
    case 'tipo_aus':
      it.tipo = valor;
      c.cola.unshift(it);
      return;
    case 'seguro':
      if (valor === 'si') { it.seguro = true; c.cola.unshift(it); }
      return;
    case 'cual_quitar':
      quitarYPreguntar_(c, sal, valor === 'todos' ? p.candidatos : p.candidatos.filter(function (x) { return x.id === valor; }));
      return;
    case 'revisar':
      if (valor === 'deshacer') { c.cambios = p.antes; sal.mensajes.push('Listo, quedó como estaba.'); }
      return;
    case 'otro_mes':
      if (valor === 'este') c.cola = p.item.items.concat(c.cola);
      else sal.mensajes.push('Eso cargalo cuando abras ' + MESES[p.item.mes - 1] + '.');
      return;
  }
}

// ---------- El orden de la charla: fijas → reemplazos → vacaciones o licencia → confirmar ----------
function siguientePregunta_(c, ctx, sal) {
  const contrato = ctx.fijas.filter(function (f) { return f.tipo === TIPO.CONTRATO || f.tipo === TIPO.HOSPITAL; });
  if (!c.pasos.fijas) {
    if (!contrato.length) { c.pasos.fijas = true; }
    else {
      return preguntar_(c, sal, 'fijas', '¿Tus fijas siguen siendo ' + fijasTexto_(contrato) + '?',
        [{ texto: 'Sí, igual', valor: 'si' }, { texto: 'No', valor: 'no' }], null);
    }
  }
  if (!c.pasos.reemplazos) {
    return preguntar_(c, sal, 'no_hay', '¿Hiciste o vas a hacer algún reemplazo? Contame cuál.', [{ texto: 'No', valor: 'no' }], null, { paso: 'reemplazos' });
  }
  if (!c.pasos.ausencias) {
    return preguntar_(c, sal, 'no_hay', '¿Tenés vacaciones o alguna licencia este mes?', [{ texto: 'No', valor: 'no' }], null, { paso: 'ausencias' });
  }
  const confirmado = !!cargaDelMes_(ctx.m.id, ctx.mes);
  if (confirmado && !c.cambios.length) {
    sal.mensajes.push('Tu ' + nombreMes_(ctx.mes) + ' está confirmado. Si algo cambia, contame.');
    return;
  }
  preguntar_(c, sal, 'confirmar', confirmado ? '¿Guardo estos cambios?' : 'Listo. ¿Confirmo ' + nombreMes_(ctx.mes) + '?',
    [{ texto: confirmado ? 'Confirmar cambios' : 'Confirmar ' + nombreMes_(ctx.mes), valor: '__confirmar' }], null);
}

// ---------- Confirmar: recién acá se guarda, con las reglas de siempre ----------
function cargaDelMes_(medicoId, mes) {
  return filas_('CARGAS').find(function (x) { return x.medico_id === String(medicoId) && x.mes === mes; }) || null;
}
function confirmarMes_(m, charlaIn, mes) {
  exigirMesDeLaApp_(mes + '-01');
  if (mesCerrado_(mes)) throw new ErrorUsuario(MENSAJE_MES_CERRADO);
  const c = limpiarCharla_(charlaIn, mes);
  const fallas = [];
  const quedan = [];
  const hacer = function (x, fn) {
    try { fn(); } catch (err) {
      if (!(err instanceof ErrorUsuario)) throw err;
      fallas.push(err.message);
      quedan.push(x);
    }
  };
  const orden = ['quitar', 'fijas', 'fijas_fechas', 'cambiado', 'libre', 'vacaciones', 'licencia', 'reemplazo'];
  c.cambios.slice().sort(function (a, b) { return orden.indexOf(a.tipo) - orden.indexOf(b.tipo); }).forEach(function (x) {
    reiniciarCacheDeCharla_();
    if (x.tipo === 'quitar') {
      hacer(x, function () { x.clase === 'ausencia' ? cancelarVacaciones_(m, x.ref) : anularGuardia_(m, x.ref); });
    } else if (x.tipo === 'fijas') {
      hacer(x, function () { guardarFija_(m.id, x.filas); registrar_(m.nombre_apellido, 'guardar_fija', 'desde la charla'); });
    } else if (x.tipo === 'fijas_fechas') {
      hacer(x, function () {
        x.fechas.forEach(function (f) {
          exigirSinSuperponer_(m.id, f, x.turno);
          crearGuardia_({ fecha: f, turno: x.turno, hizo: m.id, titular: m.id, tipo: TIPO.CONTRATO });
        });
        registrar_(m.nombre_apellido, 'fijas_por_fecha', x.fechas.join(' '));
      });
    } else if (x.tipo === 'cambiado') {
      hacer(x, function () { marcarCambiada_(m, x.guardia_id, x.con_id); });
    } else if (x.tipo === 'libre') {
      // Sin ausencia: si alguien la cubre es un arreglo entre compañeros (no va al Excel de RRHH).
      hacer(x, function () { liberarGuardia_(m, x.guardia_id, TIPO.COMPANERO); });
    } else if (x.tipo === 'vacaciones' || x.tipo === 'licencia') {
      hacer(x, function () { agregarVacaciones_(m, { desde: x.desde, hasta: x.hasta, tipo: x.tipo }); });
    } else if (x.tipo === 'reemplazo') {
      // La regla decide quién paga: si el titular está ausente, el hospital (va al Excel); si no, es un arreglo entre ellos.
      hacer(x, function () { cargarGuardia_(m, { fecha: x.fecha, turno: x.turno, titular_id: x.titular_id }); });
    }
  });
  reiniciarCacheDeCharla_();
  const fila = cargaDelMes_(m.id, mes);
  if (fila) { fila.confirmado_en = marcaTiempo_(); guardar_('CARGAS', fila); }
  else insertar_('CARGAS', { medico_id: m.id, mes: mes, confirmado_en: marcaTiempo_() });
  registrar_(m.nombre_apellido, 'confirmo_mes', mes + ' (' + (c.cambios.length - quedan.length) + ' cambios)');
  const nueva = charlaNueva_(mes);
  nueva.pasos = { fijas: true, reemplazos: true, ausencias: true };
  nueva.cambios = quedan;
  const mensajes = fallas.length
    ? ['Guardé ' + nombreMes_(mes) + ', menos esto: ' + fallas[0]]
    : ['¡Listo! ' + capital_(nombreMes_(mes)) + ' confirmado.'];
  return { charla: nueva, mensajes: mensajes, botones: [], fallas: fallas };
}
// Guardia cambiada con un compañero: queda sin hacer, esperando que ese compañero la cargue.
// No va a la bolsa ni se avisa al sector (no es una guardia libre de verdad). Al cierre, si no la cargó, se avisa al jefe.
const ORIGEN_CAMBIO = 'cambio';
function marcarCambiada_(m, gId, conId) {
  const g = guardiaDe_(gId);
  exigirMesAbierto_(g);
  if (g.medico_titular_id !== m.id || g.medico_que_hizo_id !== m.id) throw new ErrorUsuario('Esa guardia no la hacés vos.');
  if (g.estado !== ESTADO.PREVISTA) throw new ErrorUsuario('Esa guardia ya está confirmada.');
  if (!buscarPorId_('MEDICOS', conId)) throw new ErrorUsuario('No encontré a ese compañero.');
  g.medico_que_hizo_id = '';
  g.origen = ORIGEN_CAMBIO;
  g.observacion = 'cambio con ' + conId;
  g.tipo = TIPO.COMPANERO;
  guardar_('GUARDIAS', g);
  marcarMesSucio_(g.mes_facturacion);
  registrar_(m.nombre_apellido, 'cambio_con_companero', 'guardia ' + g.id + ' con ' + nombreDe_(conId));
  return g;
}
// El día de cierre: cambios que el compañero nunca cargó → aviso solo al jefe (una vez por guardia).
function tareaCambiosSinCargar_(mes) {
  filas_('GUARDIAS').forEach(function (g) {
    if (g.origen !== ORIGEN_CAMBIO || g.medico_que_hizo_id || g.estado === ESTADO.ANULADA || mesDe_(g.fecha) !== mes) return;
    if (yaHecho_('cambio_sin_cargar', g.id)) return;
    const con = String(g.observacion || '').replace('cambio con ', '');
    const texto = 'El ' + diaTexto_(g.fecha) + ' ' + nombreDe_(g.medico_titular_id) + ' lo cambió con ' + nombreDe_(con) + ', pero ' + nombreDe_(con) + ' no lo cargó. Revisalo.';
    jefes_().forEach(function (j) { avisar_(j, texto, null, { asunto: 'Cambio sin cargar' }); });
    marcarHecho_('cambio_sin_cargar', g.id);
  });
}
// Cada escritura cambia las hojas: lo leído antes ya no sirve.
function reiniciarCacheDeCharla_() { if (typeof olvidarCache_ === 'function') ['GUARDIAS', 'VACACIONES', 'GUARDIA_FIJA'].forEach(olvidarCache_); }

// ---------- Plan B: tocar un día y elegir con botones (sin Gemini) ----------
// tipo: 'reemplazo' | 'vacaciones' | 'licencia' | 'libre'
function charlaDia_(m, charlaIn, fecha, tipo, mes) {
  const c = limpiarCharla_(charlaIn, mes);
  const ctx = contextoCharla_(m, mes);
  const sal = { mensajes: [], botones: [], planB: false };
  if (!esFechaValida_(fecha) || mesDe_(fecha) !== mes) throw new ErrorUsuario('Elegí un día del mes.');
  const n = Number(fecha.slice(8));
  const base = { accion: 'agregar', tipo: tipo, dias: [n], dia_de_la_semana: [], excepto: [], desde: null, hasta: null, semana_del: null, turno: null, reemplaza_a: null, nombre_como_lo_dijo: null };
  if (tipo === 'reemplazo') c.cola.unshift({ k: 'reemplazo', r: base });
  else if (tipo === 'vacaciones' || tipo === 'licencia') c.cola.unshift({ k: 'ausencia', r: base });
  else if (tipo === 'libre') c.cola.unshift({ k: 'libre', fecha: fecha });
  c.pendiente = null;
  avanzar_(c, ctx, sal);
  return respuestaCharla_(c, sal);
}
