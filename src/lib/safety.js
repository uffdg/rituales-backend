// Filtro básico de crisis para lo que la persona escribe o dicta antes de
// mandarlo a la IA. No diagnostica: si aparece alguna de estas expresiones, el
// companion no reescribe el texto como deseo y deriva a ayuda humana.
// Es una primera capa por palabras; no detecta metáforas ni ambigüedad.

const CRISIS_PATTERNS = [
  /\bsuicid/i,
  /\bmatarme\b/i,
  /\bquiero morir/i,
  /\bme quiero morir/i,
  /\bno quiero (seguir )?vivir/i,
  /\bquitarme la vida/i,
  /\bterminar con (todo|mi vida)/i,
  /\bquiero desaparecer/i,
  /\b(lastimarme|hacerme da[ñn]o|cortarme)\b/i,
  /\bno vale la pena vivir/i,
];

// Líneas de Argentina. Verificar antes de publicar fuera de prototipo.
export const CRISIS_RESOURCES = [
  { label: "Centro de Asistencia al Suicida", phone: "135", detail: "Gratis desde CABA y Gran Buenos Aires" },
  { label: "Centro de Asistencia al Suicida", phone: "(011) 5275-1135", detail: "Desde todo el país" },
  { label: "Emergencias", phone: "911", detail: "Si estás en peligro ahora" },
];

export const CRISIS_MESSAGE =
  "Lo que contás es importante y merece a alguien que te escuche ahora. Rituales no puede acompañarte en esto, pero hay personas que sí, a cualquier hora.";

export function detectCrisis(text) {
  const value = `${text || ""}`;
  return CRISIS_PATTERNS.some((pattern) => pattern.test(value));
}

export function crisisResponse() {
  return { crisis: true, message: CRISIS_MESSAGE, resources: CRISIS_RESOURCES };
}
