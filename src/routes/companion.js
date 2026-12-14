import { Router } from "express";
import { requireUser } from "../lib/auth.js";
import { shrinkStep } from "../lib/claude.js";
import {
  BODY_STATES,
  CHECKIN_ANSWERS,
  SIGNAL_KINDS,
  WISH_STATUSES,
  buildMap,
  mapCheckinRow,
  mapSignalRow,
  mapWishRow,
} from "../lib/companion.js";
import { supabase } from "../lib/supabase.js";

// Rutas del companion, montadas en /api/me junto a meRouter: el ciclo del
// deseo (check-ins, estado), las señales de un toque y "Tu mapa del deseo".
// Todo filtra por req.user.id: el backend usa la service role key.
export const companionRouter = Router();

const MAP_DAYS = 60;
const SHRINK_TIMEOUT_MS = 8000;
const NOTE_MAX_LENGTH = 500;

// Tablas que la persona puede borrar fila por fila desde "Lo que guardé de vos".
const DELETABLE = {
  wish: "wishes",
  checkin: "wish_checkins",
  signal: "user_signals",
  intention: "daily_intentions",
};

function isValidDateKey(dateKey) {
  return /^\d{4}-\d{2}-\d{2}$/.test(`${dateKey || ""}`);
}

function sinceIso(days) {
  return new Date(Date.now() - days * 24 * 3_600_000).toISOString();
}

function sinceDateKey(days) {
  return sinceIso(days).slice(0, 10);
}

async function getOwnWish(userId, wishId) {
  const { data, error } = await supabase
    .from("wishes")
    .select("*")
    .eq("id", wishId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

companionRouter.get("/wishes", requireUser, async (req, res, next) => {
  try {
    const { data, error } = await supabase
      .from("wishes")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) throw error;
    res.json({ wishes: (data || []).map(mapWishRow) });
  } catch (error) {
    next(error);
  }
});

// La persona cambia el estado: lo cierra como cumplido, lo suelta o lo reabre.
companionRouter.patch("/wishes/:id", requireUser, async (req, res, next) => {
  try {
    const status = `${req.body?.status || ""}`;
    if (!WISH_STATUSES.includes(status)) {
      return res.status(400).json({ error: "Estado inválido." });
    }

    const closed = status === "fulfilled" || status === "released";
    const { data, error } = await supabase
      .from("wishes")
      .update({ status, closed_at: closed ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .select("*")
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "No encontramos ese deseo." });

    res.json({ wish: mapWishRow(data) });
  } catch (error) {
    next(error);
  }
});

// "¿Pudiste?": di un paso / todavía no / cambió el deseo. Con "todavía no" el
// paso se achica; con "cambió" el deseo se suelta.
companionRouter.post("/wishes/:id/checkin", requireUser, async (req, res, next) => {
  try {
    const answer = `${req.body?.answer || ""}`;
    const dateKey = `${req.body?.dateKey || ""}`.trim();
    const note = `${req.body?.note || ""}`.trim().slice(0, NOTE_MAX_LENGTH);

    if (!CHECKIN_ANSWERS.includes(answer)) {
      return res.status(400).json({ error: "Respuesta inválida." });
    }
    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }

    const wish = await getOwnWish(req.user.id, req.params.id);
    if (!wish) return res.status(404).json({ error: "No encontramos ese deseo." });

    const { data: checkin, error: checkinError } = await supabase
      .from("wish_checkins")
      .insert({
        user_id: req.user.id,
        wish_id: wish.id,
        date_key: dateKey,
        answer,
        step_text: wish.first_step,
        note: note || null,
      })
      .select("*")
      .single();
    if (checkinError) throw checkinError;

    const update = { updated_at: new Date().toISOString() };
    if (answer === "yes" && wish.status === "open") update.status = "in_progress";
    if (answer === "changed") {
      update.status = "released";
      update.closed_at = new Date().toISOString();
    }

    let smallerStep = null;
    if (answer === "notyet" && wish.first_step && process.env.ANTHROPIC_API_KEY) {
      try {
        smallerStep = await Promise.race([
          shrinkStep({ intention: wish.intention_text, step: wish.first_step }),
          new Promise((_, reject) => setTimeout(() => reject(new Error("Shrink timed out")), SHRINK_TIMEOUT_MS)),
        ]);
        if (smallerStep) update.first_step = smallerStep;
      } catch (error) {
        // Sin paso nuevo el check-in igual queda guardado.
        console.error("Shrink step failed:", error.message);
      }
    }

    const { data: updated, error: updateError } = await supabase
      .from("wishes")
      .update(update)
      .eq("id", wish.id)
      .eq("user_id", req.user.id)
      .select("*")
      .single();
    if (updateError) throw updateError;

    res.status(201).json({ checkin: mapCheckinRow(checkin), wish: mapWishRow(updated), smallerStep });
  } catch (error) {
    next(error);
  }
});

companionRouter.post("/signals", requireUser, async (req, res, next) => {
  try {
    const kind = `${req.body?.kind || ""}`;
    const dateKey = `${req.body?.dateKey || ""}`.trim();
    const value = req.body?.value && typeof req.body.value === "object" ? req.body.value : {};

    if (!SIGNAL_KINDS.includes(kind)) {
      return res.status(400).json({ error: "Señal inválida." });
    }
    if (!isValidDateKey(dateKey)) {
      return res.status(400).json({ error: "Fecha inválida." });
    }
    if (kind === "body" && !BODY_STATES.includes(value.state)) {
      return res.status(400).json({ error: "Estado del cuerpo inválido." });
    }

    const { data, error } = await supabase
      .from("user_signals")
      .insert({ user_id: req.user.id, date_key: dateKey, kind, value })
      .select("*")
      .single();
    if (error) throw error;

    res.status(201).json({ signal: mapSignalRow(data) });
  } catch (error) {
    next(error);
  }
});

// "Tu mapa del deseo": lo que la persona dijo, sintió e hizo en los últimos
// 60 días, lo que el companion nota y un solo próximo paso.
companionRouter.get("/map", requireUser, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const since = sinceIso(MAP_DAYS);
    const sinceKey = sinceDateKey(MAP_DAYS);

    const [wishes, checkins, intentions, oracle, signals] = await Promise.all([
      supabase.from("wishes").select("*").eq("user_id", userId).gte("created_at", since).order("created_at", { ascending: false }),
      supabase.from("wish_checkins").select("*").eq("user_id", userId).gte("created_at", since).order("created_at", { ascending: false }),
      supabase.from("daily_intentions").select("*").eq("user_id", userId).gte("date_key", sinceKey).order("created_at", { ascending: false }),
      supabase.from("daily_oracle_cards").select("*").eq("user_id", userId).gte("date_key", sinceDateKey(30)).order("date_key", { ascending: false }),
      supabase.from("user_signals").select("*").eq("user_id", userId).gte("created_at", since).order("created_at", { ascending: false }),
    ]);

    for (const result of [wishes, checkins, intentions, oracle, signals]) {
      // PGRST205: falta una tabla (la migración del companion no se corrió).
      if (result.error?.code === "PGRST205") {
        console.error("Desire map table missing:", result.error.message);
        return res.status(503).json({ error: "Tu mapa todavía no está listo. Probá más tarde." });
      }
      if (result.error) throw result.error;
    }

    res.json(
      buildMap({
        wishRows: wishes.data || [],
        checkinRows: checkins.data || [],
        intentionRows: intentions.data || [],
        oracleRows: oracle.data || [],
        signalRows: signals.data || [],
        paused: Boolean(req.user.user_metadata?.companion_pause_insights),
      }),
    );
  } catch (error) {
    next(error);
  }
});

// "Pausar lo que noto": vive en user_metadata, sin tabla propia.
companionRouter.patch("/companion", requireUser, async (req, res, next) => {
  try {
    const pauseInsights = Boolean(req.body?.pauseInsights);
    const { error } = await supabase.auth.admin.updateUserById(req.user.id, {
      user_metadata: { ...req.user.user_metadata, companion_pause_insights: pauseInsights },
    });
    if (error) throw error;
    res.json({ pauseInsights });
  } catch (error) {
    next(error);
  }
});

// Borrado real, fila por fila, de lo que guardó el companion.
companionRouter.delete("/data/:kind/:id", requireUser, async (req, res, next) => {
  try {
    const table = DELETABLE[req.params.kind];
    if (!table) return res.status(400).json({ error: "Tipo inválido." });

    const { data, error } = await supabase
      .from(table)
      .delete()
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .select("id");
    if (error) throw error;
    if (!data?.length) return res.status(404).json({ error: "No encontramos ese dato." });

    res.json({ deleted: true });
  } catch (error) {
    next(error);
  }
});
