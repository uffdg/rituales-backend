import { Router } from "express";
import { requireUser } from "../lib/auth.js";
import { reframeIntention, writeWishAffirmation } from "../lib/claude.js";
import { mapWishRow } from "../lib/companion.js";
import { mapDailyIntentionRow, mapDailyOracleRow } from "../lib/daily.js";
import { drawOracleCard } from "../lib/oracle-deck.js";
import { mapRitualRow } from "../lib/rituals.js";
import { crisisResponse, detectCrisis } from "../lib/safety.js";
import { supabase } from "../lib/supabase.js";

export const meRouter = Router();

async function getLikesCountMap(ritualIds) {
  if (!ritualIds.length) {
    return new Map();
  }

  const { data, error } = await supabase
    .from("ritual_likes")
    .select("ritual_id")
    .in("ritual_id", ritualIds);

  if (error) throw error;

  const counts = new Map();
  for (const row of data || []) {
    counts.set(row.ritual_id, (counts.get(row.ritual_id) || 0) + 1);
  }
  return counts;
}

function isMissingTableError(error) {
  return error?.code === "PGRST205";
}

function isValidDateKey(dateKey) {
  return /^\d{4}-\d{2}-\d{2}$/.test(`${dateKey || ""}`);
}

const REFRAME_TIMEOUT_MS = 12000;
const MAX_INPUT_LENGTH = 1000;
const RECENT_CARDS_TO_AVOID = 7;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
  ]);
}

async function getDailyRow(table, userId, dateKey) {
  const { data, error } = await supabase
    .from(table)
    .select("*")
    .eq("user_id", userId)
    .eq("date_key", dateKey)
    .maybeSingle();

  if (error) throw error;
  return data || null;
}

// Inserta la fila del día. Si otra pestaña la creó mientras tanto (unique
// user_id + date_key), devuelve esa en vez de fallar.
async function insertDailyRow(table, row) {
  const { data, error } = await supabase.from(table).insert(row).select("*").single();
  if (!error) return { row: data, created: true };
  if (error.code !== "23505") throw error;
  return { row: await getDailyRow(table, row.user_id, row.date_key), created: false };
}

// Leer o guardar la fila del día es secundario: si la base falla (por ejemplo,
// falta la tabla), se registra y la persona igual recibe su resultado, sin
// guardar.
async function tryDb(label, fn, fallback) {
  try {
    return await fn();
  } catch (error) {
    console.error(`${label} failed:`, error.message);
    return fallback;
  }
}

// ── Intención del día: la persona cuenta qué desea y recibe una intención ──

async function getDailyIntentions(userId, dateKey) {
  const { data, error } = await supabase
    .from("daily_intentions")
    .select("*")
    .eq("user_id", userId)
    .eq("date_key", dateKey)
    .order("created_at", { ascending: false });

  if (error) throw error;
  return data || [];
}

// Devuelve la última intención del día (la que se muestra) y cuántas pidió.
meRouter.get("/daily-intention", requireUser, async (req, res, next) => {
  try {
    const dateKey = `${req.query.date || ""}`.trim();
    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }

    const rows = await getDailyIntentions(req.user.id, dateKey);
    res.json({ intention: mapDailyIntentionRow(rows[0] ?? null), count: rows.length });
  } catch (error) {
    next(error);
  }
});

// A diferencia de la carta, la intención se puede volver a pedir: cada pedido
// guarda una nueva y todas quedan en el registro del día.
meRouter.post("/daily-intention", requireUser, async (req, res, next) => {
  try {
    const dateKey = `${req.body?.dateKey || ""}`.trim();
    const inputText = `${req.body?.inputText || ""}`.trim().slice(0, MAX_INPUT_LENGTH);

    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }

    if (!inputText) {
      return res.status(400).json({ error: "Contanos qué deseás hoy para escribir tu intención." });
    }

    // Sin API key se usa el texto tal cual.
    let intentionText = inputText;
    if (process.env.ANTHROPIC_API_KEY) {
      try {
        intentionText =
          (await withTimeout(reframeIntention(inputText), REFRAME_TIMEOUT_MS, "Reframe")) || inputText;
      } catch (error) {
        console.error("Daily intention reframe failed:", error.message);
        return res.status(502).json({ error: "No pudimos escribir tu intención. Probá de nuevo." });
      }
    }

    const newRow = {
      user_id: req.user.id,
      date_key: dateKey,
      input_text: inputText,
      intention_text: intentionText,
    };
    const saved = await tryDb(
      "Daily intention save",
      async () => {
        const { data, error } = await supabase.from("daily_intentions").insert(newRow).select("*").single();
        if (error) throw error;
        return data;
      },
      null,
    );
    res.status(201).json({ intention: mapDailyIntentionRow(saved ?? newRow), persisted: Boolean(saved) });
  } catch (error) {
    next(error);
  }
});

// ── Deseo desde el companion de Apple Watch ──
// Como la Intención del día, pero el deseo llega con lo que la persona siente
// y vuelve como afirmación en presente + un primer paso. Se guarda completo en
// wishes (el ciclo que siguen los check-ins y "Tu mapa del deseo") y también en
// daily_intentions, para que aparezca en el registro del perfil.
// Si el texto muestra una crisis, no se reescribe: se deriva a ayuda humana.

const FEELING_MAX_LENGTH = 40;

meRouter.post("/wish", requireUser, async (req, res, next) => {
  try {
    const dateKey = `${req.body?.dateKey || ""}`.trim();
    const wish = `${req.body?.wish || ""}`.trim().slice(0, MAX_INPUT_LENGTH);
    const feelingNow = `${req.body?.feelingNow || ""}`.trim().slice(0, FEELING_MAX_LENGTH);
    const feelingFuture = `${req.body?.feelingFuture || ""}`.trim().slice(0, FEELING_MAX_LENGTH);

    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }

    if (!wish) {
      return res.status(400).json({ error: "Contanos qué deseás." });
    }

    if (detectCrisis(wish)) {
      return res.json(crisisResponse());
    }

    // Sin API key se usa el deseo tal cual y sin primer paso.
    let result = { affirmation: wish, firstStep: "" };
    if (process.env.ANTHROPIC_API_KEY) {
      try {
        result = await withTimeout(
          writeWishAffirmation({ wish, feelingNow, feelingFuture }),
          REFRAME_TIMEOUT_MS,
          "Wish",
        );
      } catch (error) {
        console.error("Wish affirmation failed:", error.message);
        return res.status(502).json({ error: "No pudimos escribir tu deseo. Probá de nuevo." });
      }
    }

    const newRow = {
      user_id: req.user.id,
      date_key: dateKey,
      input_text: wish,
      intention_text: result.affirmation || wish,
    };
    const wishRow = {
      user_id: req.user.id,
      date_key: dateKey,
      wish_text: wish,
      intention_text: newRow.intention_text,
      first_step: result.firstStep || null,
      feeling_now: feelingNow || null,
      feeling_future: feelingFuture || null,
    };
    const [saved, savedWish] = await Promise.all([
      tryDb(
        "Wish intention save",
        async () => {
          const { data, error } = await supabase.from("daily_intentions").insert(newRow).select("*").single();
          if (error) throw error;
          return data;
        },
        null,
      ),
      tryDb(
        "Wish save",
        async () => {
          const { data, error } = await supabase.from("wishes").insert(wishRow).select("*").single();
          if (error) throw error;
          return data;
        },
        null,
      ),
    ]);
    res.status(201).json({
      intention: mapDailyIntentionRow(saved ?? newRow),
      wish: savedWish ? mapWishRow(savedWish) : null,
      firstStep: result.firstStep,
      feelingNow,
      feelingFuture,
      persisted: Boolean(saved && savedWish),
    });
  } catch (error) {
    next(error);
  }
});

// ── Oráculo del día: la persona saca una carta del mazo curado ──

async function getRecentCardIds(userId) {
  const { data, error } = await supabase
    .from("daily_oracle_cards")
    .select("card_id")
    .eq("user_id", userId)
    .order("date_key", { ascending: false })
    .limit(RECENT_CARDS_TO_AVOID);

  if (error) throw error;
  return (data || []).map((row) => row.card_id);
}

meRouter.get("/daily-oracle", requireUser, async (req, res, next) => {
  try {
    const dateKey = `${req.query.date || ""}`.trim();
    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }

    const row = await getDailyRow("daily_oracle_cards", req.user.id, dateKey);
    res.json({ card: mapDailyOracleRow(row) });
  } catch (error) {
    next(error);
  }
});

// Idempotente: si ya sacó carta ese día, devuelve la misma con `created: false`.
meRouter.post("/daily-oracle", requireUser, async (req, res, next) => {
  try {
    const dateKey = `${req.body?.dateKey || ""}`.trim();

    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }

    const [existing, recentCardIds] = await Promise.all([
      tryDb("Daily oracle read", () => getDailyRow("daily_oracle_cards", req.user.id, dateKey), null),
      tryDb("Recent oracle cards read", () => getRecentCardIds(req.user.id), []),
    ]);
    if (existing && mapDailyOracleRow(existing)) {
      return res.json({ card: mapDailyOracleRow(existing), created: false });
    }

    const card = drawOracleCard({ excludeIds: recentCardIds });

    const newRow = { user_id: req.user.id, date_key: dateKey, card_id: card.id };
    const saved = await tryDb("Daily oracle save", () => insertDailyRow("daily_oracle_cards", newRow), null);
    if (!saved) {
      return res.status(201).json({ card: mapDailyOracleRow(newRow), created: true, persisted: false });
    }
    res.status(saved.created ? 201 : 200).json({
      card: mapDailyOracleRow(saved.row),
      created: saved.created,
      persisted: true,
    });
  } catch (error) {
    next(error);
  }
});

// ── Registro diario: intenciones y carta de cada día, para el calendario ──

const MAX_RECORD_RANGE_DAYS = 62;

meRouter.get("/daily-records", requireUser, async (req, res, next) => {
  try {
    const from = `${req.query.from || ""}`.trim();
    const to = `${req.query.to || ""}`.trim();
    const rangeDays = (Date.parse(to) - Date.parse(from)) / 86_400_000;

    if (!isValidDateKey(from) || !isValidDateKey(to) || !(rangeDays >= 0 && rangeDays <= MAX_RECORD_RANGE_DAYS)) {
      return res.status(400).json({ error: "Rango de fechas inválido." });
    }

    const inRange = (table) =>
      supabase
        .from(table)
        .select("*")
        .eq("user_id", req.user.id)
        .gte("date_key", from)
        .lte("date_key", to)
        .order("created_at", { ascending: true })
        .then(({ data, error }) => {
          if (error) throw error;
          return data || [];
        });

    const [intentionRows, cardRows] = await Promise.all([
      tryDb("Daily intentions range read", () => inRange("daily_intentions"), []),
      tryDb("Daily oracle range read", () => inRange("daily_oracle_cards"), []),
    ]);

    const days = new Map();
    const dayFor = (dateKey) => {
      if (!days.has(dateKey)) days.set(dateKey, { dateKey, intentions: [], card: null });
      return days.get(dateKey);
    };
    for (const row of intentionRows) dayFor(row.date_key).intentions.push(mapDailyIntentionRow(row));
    for (const row of cardRows) dayFor(row.date_key).card = mapDailyOracleRow(row);

    res.json({ days: [...days.values()].sort((a, b) => a.dateKey.localeCompare(b.dateKey)) });
  } catch (error) {
    next(error);
  }
});

meRouter.get("/dashboard", requireUser, async (req, res, next) => {
  try {
    const user = req.user;

    const [
      { data: ownRows, error: ownError },
      { data: favoriteRows, error: favoriteError },
    ] = await Promise.all([
      supabase
        .from("rituals")
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false }),
      supabase
        .from("ritual_favorites")
        .select("ritual_id, created_at, rituals(*)")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false }),
    ]);

    if (ownError) throw ownError;

    const safeFavoriteRows = isMissingTableError(favoriteError) ? [] : favoriteRows || [];
    if (favoriteError && !isMissingTableError(favoriteError)) throw favoriteError;

    const ownIds = (ownRows || []).map((row) => row.id);
    const favoriteRituals = safeFavoriteRows
      .map((row) => row.rituals)
      .filter(Boolean);
    const favoriteIds = favoriteRituals.map((row) => row.id);
    const likesMap = await getLikesCountMap([...new Set([...ownIds, ...favoriteIds])]);

    const ownRituals = (ownRows || []).map((row) =>
      mapRitualRow(row, {
        likesCount: likesMap.get(row.id) || 0,
        author:
          user.user_metadata?.full_name ||
          user.email ||
          "Tú",
      }),
    );

    const favorites = (favoriteRows || [])
      .filter((row) => row.rituals)
      .map((row) =>
        mapRitualRow(row.rituals, {
          likesCount: likesMap.get(row.rituals.id) || 0,
          favoritedByViewer: true,
          author: row.rituals.user_id === user.id
            ? user.user_metadata?.full_name || user.email || "Tú"
            : null,
        }),
      );

    const likesReceived = ownRituals.reduce(
      (total, ritual) => total + (ritual.likesCount || 0),
      0,
    );

    res.json({
      profile: {
        id: user.id,
        email: user.email,
        fullName: user.user_metadata?.full_name || "",
        likesReceived,
      },
      rituals: {
        own: ownRituals,
        favorites,
      },
    });
  } catch (error) {
    next(error);
  }
});

meRouter.patch("/profile", requireUser, async (req, res, next) => {
  try {
    const fullName = `${req.body?.fullName || ""}`.trim();

    const { data, error } = await supabase.auth.admin.updateUserById(req.user.id, {
      user_metadata: {
        ...req.user.user_metadata,
        full_name: fullName,
      },
    });

    if (error) throw error;

    res.json({
      profile: {
        id: data.user.id,
        email: data.user.email,
        fullName: data.user.user_metadata?.full_name || "",
      },
    });
  } catch (error) {
    next(error);
  }
});
