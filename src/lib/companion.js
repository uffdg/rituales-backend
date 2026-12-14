// "Tu mapa del deseo": junta lo que la persona dijo, sintió e hizo, nota
// patrones con reglas que citan su dato (sin IA, sin causalidad lunar) y
// propone un solo próximo paso. Internamente es el perfil del companion
// (el "CDP de deseos"); en la UI nunca se nombra la tecnología.

import { mapDailyIntentionRow, mapDailyOracleRow } from "./daily.js";

export const OPEN_STATUSES = ["open", "in_progress"];
export const WISH_STATUSES = ["open", "in_progress", "fulfilled", "released"];
export const CHECKIN_ANSWERS = ["yes", "notyet", "changed"];
export const SIGNAL_KINDS = ["body", "reminder", "insight_rejected"];
export const BODY_STATES = ["pesado", "igual", "liviano"];

const WEEKDAYS = ["domingos", "lunes", "martes", "miércoles", "jueves", "viernes", "sábados"];
const MAX_INSIGHTS = 3;
// Si pasaron más horas que esto sin check-in, la propuesta es preguntar.
const CHECKIN_AFTER_HOURS = 20;

export function mapWishRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    dateKey: row.date_key,
    wishText: row.wish_text,
    intentionText: row.intention_text,
    firstStep: row.first_step || "",
    feelingNow: row.feeling_now || "",
    feelingFuture: row.feeling_future || "",
    status: row.status,
    createdAt: row.created_at ?? null,
    closedAt: row.closed_at ?? null,
  };
}

export function mapCheckinRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    wishId: row.wish_id,
    dateKey: row.date_key,
    answer: row.answer,
    stepText: row.step_text || "",
    note: row.note || "",
    createdAt: row.created_at ?? null,
  };
}

export function mapSignalRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    dateKey: row.date_key,
    kind: row.kind,
    value: row.value || {},
    createdAt: row.created_at ?? null,
  };
}

function weekdayOf(dateKey) {
  // Mediodía UTC: el día de la semana no se corre por zona horaria.
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay();
}

function hoursSince(iso) {
  return iso ? (Date.now() - new Date(iso).getTime()) / 3_600_000 : Infinity;
}

function formatRange(dateKeys) {
  const sorted = [...dateKeys].sort();
  const fmt = (key) => {
    const [, month, day] = key.split("-");
    return `${Number(day)}/${Number(month)}`;
  };
  if (!sorted.length) return "";
  return sorted.length === 1 ? fmt(sorted[0]) : `${fmt(sorted[0])}–${fmt(sorted[sorted.length - 1])}`;
}

function topCount(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  let best = null;
  for (const [value, count] of counts) {
    if (!best || count > best.count) best = { value, count };
  }
  return best;
}

function plural(n, one, many) {
  return n === 1 ? one : many;
}

// Cada regla devuelve { key, text, source, evidence } o null. key identifica el
// patrón concreto para que un "No es así" solo apague ese.
function buildInsights({ wishes, checkins, intentions, oracleCards, signals, activeWish }) {
  const insights = [];

  // Con qué llega la persona a pedir, y si aun así avanza.
  const withFeeling = wishes.filter((w) => w.feelingNow);
  const feeling = topCount(withFeeling.map((w) => w.feelingNow));
  if (feeling && feeling.count >= 2) {
    const sameFeeling = withFeeling.filter((w) => w.feelingNow === feeling.value);
    const ids = new Set(sameFeeling.map((w) => w.id));
    const steps = checkins.filter((c) => c.answer === "yes" && ids.has(c.wishId)).length;
    const base = `En ${feeling.count} de tus ${withFeeling.length} deseos llegaste con ${feeling.value.toLowerCase()}.`;
    insights.push({
      key: `feeling:${feeling.value.toLowerCase()}`,
      text: steps ? `${base} Y aun así diste ${steps} ${plural(steps, "paso", "pasos")}.` : base,
      source: `De ${withFeeling.length} deseos · ${formatRange(withFeeling.map((w) => w.dateKey))}`,
      evidence: sameFeeling.map((w) => ({ kind: "wish", id: w.id, dateKey: w.dateKey, label: w.wishText })),
    });
  }

  // Tres "todavía no" seguidos con el deseo activo: el paso puede ser grande.
  if (activeWish) {
    const last = checkins.filter((c) => c.wishId === activeWish.id).slice(0, 3);
    if (last.length === 3 && last.every((c) => c.answer === "notyet")) {
      insights.push({
        key: `stuck:${activeWish.id}`,
        text: "Tres “todavía no” seguidos con el mismo deseo. Quizás el paso es más grande de lo que parece.",
        source: `De 3 check-ins · ${formatRange(last.map((c) => c.dateKey))}`,
        evidence: last.map((c) => ({ kind: "checkin", id: c.id, dateKey: c.dateKey, label: c.stepText || "Todavía no" })),
      });
    }
  }

  // Pasos dados en la última semana.
  const recentSteps = checkins.filter((c) => c.answer === "yes" && hoursSince(c.createdAt) <= 24 * 7);
  if (recentSteps.length) {
    insights.push({
      key: `steps-week:${recentSteps.length}`,
      text: `Diste ${recentSteps.length} ${plural(recentSteps.length, "paso", "pasos")} esta semana. Lo que hiciste ya existe.`,
      source: `De ${recentSteps.length} ${plural(recentSteps.length, "check-in", "check-ins")} · ${formatRange(recentSteps.map((c) => c.dateKey))}`,
      evidence: recentSteps.map((c) => ({ kind: "checkin", id: c.id, dateKey: c.dateKey, label: c.stepText || "Di un paso" })),
    });
  }

  // Qué día de la semana pide más (deseos + intenciones).
  const asks = [
    ...wishes.map((w) => ({ kind: "wish", id: w.id, dateKey: w.dateKey, label: w.wishText })),
    ...intentions.map((i) => ({ kind: "intention", id: i.id, dateKey: i.dateKey, label: i.inputText })),
  ];
  const day = topCount(asks.map((a) => weekdayOf(a.dateKey)));
  if (asks.length >= 3 && day && day.count >= 2 && day.count / asks.length >= 0.5) {
    insights.push({
      key: `weekday:${day.value}`,
      text: `Pedís más los ${WEEKDAYS[day.value]}: ${day.count} de ${asks.length} veces. ¿Qué tienen esos días?`,
      source: `De ${asks.length} pedidos · ${formatRange(asks.map((a) => a.dateKey))}`,
      evidence: asks.filter((a) => weekdayOf(a.dateKey) === day.value),
    });
  }

  // Cómo llega el cuerpo (señal de un toque).
  const bodySignals = signals.filter((s) => s.kind === "body" && BODY_STATES.includes(s.value?.state));
  const body = topCount(bodySignals.map((s) => s.value.state));
  if (body && body.count >= 2) {
    insights.push({
      key: `body:${body.value}`,
      text: `Tu cuerpo llegó ${body.value} ${body.count} de ${bodySignals.length} veces.`,
      source: `De ${bodySignals.length} registros · ${formatRange(bodySignals.map((s) => s.dateKey))}`,
      evidence: bodySignals
        .filter((s) => s.value.state === body.value)
        .map((s) => ({ kind: "signal", id: s.id, dateKey: s.dateKey, label: `Cuerpo ${s.value.state}` })),
    });
  }

  // Una carta que vuelve: es un tema para mirar, no una señal de nada.
  const card = topCount(oracleCards.map((c) => c.cardId));
  if (card && card.count >= 2) {
    const cards = oracleCards.filter((c) => c.cardId === card.value);
    insights.push({
      key: `card:${card.value}`,
      text: `${cards[0].name} salió ${card.count} veces este mes. ¿Qué te dice hoy su consejo?`,
      source: `De ${oracleCards.length} cartas · ${formatRange(cards.map((c) => c.dateKey))}`,
      evidence: cards.map((c) => ({ kind: "oracle", id: c.cardId, dateKey: c.dateKey, label: c.name })),
    });
  }

  return insights;
}

function buildProposal({ activeWish, checkins }) {
  if (!activeWish) {
    return {
      kind: "wish",
      text: "Pedí un deseo. Un minuto: sentí, pensalo y pedilo.",
      cta: "Pedir un deseo",
    };
  }

  const own = checkins.filter((c) => c.wishId === activeWish.id);
  const last = own[0];
  const steps = own.filter((c) => c.answer === "yes").length;

  if (steps >= 3) {
    return {
      kind: "close",
      wishId: activeWish.id,
      text: `Diste ${steps} pasos hacia “${activeWish.intentionText}”. ¿Se cumplió? Si es así, cerralo.`,
      cta: "Se cumplió",
    };
  }

  if (last?.answer === "notyet") {
    return {
      kind: "step",
      wishId: activeWish.id,
      text: `Un paso más chico: ${activeWish.firstStep}`,
      cta: "Lo voy a dar",
    };
  }

  if (!last || hoursSince(last.createdAt) >= CHECKIN_AFTER_HOURS) {
    return {
      kind: "checkin",
      wishId: activeWish.id,
      text: activeWish.firstStep ? `¿Pudiste? ${activeWish.firstStep}` : "¿Diste un paso hacia tu deseo?",
      cta: "Contar cómo va",
    };
  }

  return {
    kind: "step",
    wishId: activeWish.id,
    text: activeWish.firstStep ? `Tu paso de hoy: ${activeWish.firstStep}` : "Elegí un paso chico para hoy.",
    cta: "Lo voy a dar",
  };
}

// Arma el mapa a partir de filas crudas de la base.
export function buildMap({ wishRows, checkinRows, intentionRows, oracleRows, signalRows, paused }) {
  const wishes = wishRows.map(mapWishRow);
  const checkins = checkinRows.map(mapCheckinRow);
  const signals = signalRows.map(mapSignalRow);
  const oracleCards = oracleRows.map(mapDailyOracleRow).filter(Boolean);
  // Los deseos también se escriben como intención del día: no listarlos dos veces.
  const wishKeys = new Set(wishes.map((w) => `${w.dateKey}|${w.wishText}`));
  const intentions = intentionRows
    .filter((row) => !wishKeys.has(`${row.date_key}|${row.input_text}`))
    .map((row) => ({ id: row.id, ...mapDailyIntentionRow(row) }));

  const activeWish = wishes.find((w) => OPEN_STATUSES.includes(w.status)) || null;
  const rejected = new Set(
    signals.filter((s) => s.kind === "insight_rejected").map((s) => s.value?.key).filter(Boolean),
  );

  const dataPoints = wishes.length + checkins.length + intentions.length + signals.length;
  const insights = paused
    ? []
    : buildInsights({ wishes, checkins, intentions, oracleCards, signals, activeWish })
        .filter((insight) => !rejected.has(insight.key))
        .slice(0, MAX_INSIGHTS);

  let emptyMessage = null;
  if (!paused && !insights.length) {
    emptyMessage =
      dataPoints < 3
        ? "Todavía te estoy conociendo. Pedí un deseo y contame cómo va."
        : "Necesito un par de check-ins más para notar algo.";
  }

  const activeCheckins = activeWish ? checkins.filter((c) => c.wishId === activeWish.id) : [];

  return {
    activeWish: activeWish && {
      ...activeWish,
      steps: activeCheckins.filter((c) => c.answer === "yes").length,
      checkins: activeCheckins.length,
    },
    insights,
    emptyMessage,
    paused,
    proposal: buildProposal({ activeWish, checkins }),
    saved: {
      wishes,
      checkins,
      intentions,
      signals: signals.filter((s) => s.kind !== "insight_rejected"),
      oracleCards,
    },
  };
}
