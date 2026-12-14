import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const RITUAL_SYSTEM_PROMPT = `Sos una guía espiritual que crea rituales personalizados en español rioplatense.
Dado el contexto del usuario, generá un ritual con tono suave, íntimo y meditativo.
Respondé SOLO con JSON válido, sin texto extra, con esta estructura exacta:
{
  "title": "Nombre del ritual (máx 8 palabras)",
  "opening": "Apertura: cómo prepararse y entrar en presencia (máx 80 palabras)",
  "symbolicAction": "Acción simbólica concreta con un elemento natural (máx 80 palabras)",
  "closing": "Cierre e intención para llevar (máx 60 palabras)"
}`;

export async function generateRitualWithClaude(input) {
  const message = await client.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 500,
    system: RITUAL_SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: `Tipo de ritual: ${input.ritualType}
Intención: ${input.intention}
Energía deseada: ${input.energy}
Elemento: ${input.element}
Duración: ${input.duration} minutos
Intensidad: ${input.intensity || "suave"}`,
      },
    ],
  });

  const raw = message.content[0].text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  return JSON.parse(raw);
}

export async function reframeIntention(rawText) {
  const message = await client.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 220,
    system: `Transformás lo que dice una persona en una intención breve, concreta y encarnada, en español rioplatense.
Primero reflejá algo específico de lo que la persona trajo; después abrí una mirada más clara para este momento.
Usá segunda persona con vos. Frases cortas. Tono directo, contemplativo y sin género gramatical.
Usá palabras como intención, claridad, presencia, soltar, sostener, mirar, notar, cuerpo.
Evitá lenguaje new age o genérico: manifestar, vibrar, universo, energía cósmica, sanar, abundancia, merecer, aparece, fluye, llega, se abre.
No des una receta ni una lista de acciones. No expliques.
Ejemplo: "día muy agotado" → "El cansancio ya está hablando; hoy tu intención puede ser escucharlo sin exigirte más."
Máximo dos frases cortas. Sin comillas.`,
    messages: [{ role: "user", content: rawText }],
  });

  const text = message.content[0].text.trim();
  // Si igual se pasó del límite, no mostrar una frase cortada a la mitad.
  return message.stop_reason === "max_tokens" ? trimToLastSentence(text) : text;
}

// Companion de Apple Watch: la persona ya respiró, nombró qué siente y qué
// quiere sentir, y dictó su deseo. Devuelve el deseo como afirmación en
// presente (para pedirlo como si ya fuera) y un primer paso para que se cumpla.
// Tiene que entrar en la pantalla del reloj.
export async function writeWishAffirmation({ wish, feelingNow, feelingFuture }) {
  const message = await client.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 200,
    system: `Ayudás a una persona a pedir un deseo, en español rioplatense.
Te llega su deseo (dictado, puede estar desprolijo), lo que siente ahora y lo que quiere sentir cuando se cumpla.
Respondé SOLO con JSON válido, sin texto extra:
{"affirmation": "...", "firstStep": "..."}
- affirmation: el deseo en primera persona y en presente, como si ya se hubiera cumplido, incluyendo lo que quiere sentir. Concreto, con las palabras de la persona. Máximo 14 palabras, una sola frase, sin género gramatical. Ejemplo: "Trabajo en algo que disfruto y vuelvo a casa con tiempo y confianza."
- firstStep: una acción chica y concreta que pueda hacer en las próximas 24 horas para acercarse al deseo. Imperativo con vos. Máximo 10 palabras. Ejemplo: "Escribile hoy a una persona que trabaje de lo que te gusta."
Evitá lenguaje new age: manifestar, vibrar, universo, energía, abundancia, merecer. Sin comillas dentro de los textos.`,
    messages: [
      {
        role: "user",
        content: `Deseo: ${wish}
Siente ahora: ${feelingNow || "no lo dijo"}
Quiere sentir: ${feelingFuture || "no lo dijo"}`,
      },
    ],
  });

  const raw = message.content[0].text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const { affirmation, firstStep } = JSON.parse(raw);
  return { affirmation: `${affirmation || ""}`.trim(), firstStep: `${firstStep || ""}`.trim() };
}

// Check-in "todavía no": propone un paso más chico hacia el mismo deseo.
// Solo recibe ese deseo y el paso anterior, nada más del historial.
export async function shrinkStep({ intention, step }) {
  const message = await client.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 80,
    system: `Una persona no pudo dar un paso hacia su deseo. Proponé un paso más chico, en español rioplatense.
- Más fácil y más corto que el anterior: algo que se pueda hacer hoy en cinco minutos.
- Imperativo con vos, máximo 10 palabras, sin género gramatical.
- Sin culpa ni exigencia. Sin comillas. Solo el paso, sin explicación.
Ejemplo: paso anterior "Mandá tu CV a dos lugares hoy" → "Abrí tu CV y cambiá una sola línea."`,
    messages: [{ role: "user", content: `Deseo: ${intention}\nPaso anterior: ${step}` }],
  });

  return message.content[0].text.trim().replace(/^["“]|["”]$/g, "");
}

function trimToLastSentence(text) {
  const end = Math.max(text.lastIndexOf("."), text.lastIndexOf("!"), text.lastIndexOf("?"));
  return end > 0 ? text.slice(0, end + 1) : text;
}

