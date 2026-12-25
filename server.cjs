
"use strict";

require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const { Chess } = require("chess.js");
const { Worker } = require("worker_threads");
const { createClient } = require("@supabase/supabase-js");

// =====================================
// CONFIGURARE
// =====================================

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Lipsesc variabilele Supabase din Render.");
}

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

// =====================================
// MOTOR
// =====================================

const ENGINE_SETTINGS = {
  god: {
    timeMs: 10000,
    maxNodes: 1500000,
    maxDepth: 10
  }
};

const VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

// =====================================
// MOTOR WORKER
// =====================================

const WORKER_CODE = String.raw`
"use strict";

const { parentPort, workerData } = require("worker_threads");
const { Chess } = require("chess.js");

const VALUES = {
  p: 100, n: 320, b: 330,
  r: 500, q: 900, k: 20000
};

const started = Date.now();
const deadline = started + workerData.settings.timeMs;
const maxNodes = workerData.settings.maxNodes;
const maxDepth = workerData.settings.maxDepth;

let nodes = 0;
let stopped = false;

function shouldStop() {
  if (stopped) return true;

  if (nodes >= maxNodes || Date.now() >= deadline) {
    stopped = true;
    return true;
  }

  return false;
}

function evaluate(game) {
  if (game.isCheckmate()) {
    return game.turn() === "w" ? -100000 : 100000;
  }

  if (game.isDraw()) return 0;

  const board = game.board();
  let score = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];
      if (!piece) continue;

      const sign = piece.color === "w" ? 1 : -1;
      const center =
        7 - Math.abs(3.5 - r) - Math.abs(3.5 - c);

      let positional = 0;

      if (piece.type === "p") positional = (piece.color === "w" ? 7-r : r) * 7 + center * 2;
      if (piece.type === "n") positional = center * 11;
      if (piece.type === "b") positional = center * 7;
      if (piece.type === "r") positional = center * 2;
      if (piece.type === "q") positional = center * 2;
      if (piece.type === "k") positional = -center * 5;

      score += sign * (VALUES[piece.type] + positional);
    }
  }

  return score;
}

function priority(move) {
  let score = 0;

  if (move.captured) {
    score += 10000 + VALUES[move.captured] * 10 - VALUES[move.piece];
  }

  if (move.promotion) score += 15000 + VALUES[move.promotion];
  if (move.san && move.san.includes("+")) score += 500;
  if (move.san && move.san.includes("#")) score += 30000;

  return score;
}

function terminal(game, ply) {
  if (game.isCheckmate()) {
    return game.turn() === "w" ? -100000 + ply : 100000 - ply;
  }

  if (game.isDraw()) return 0;
  return null;
}

function orderedMoves(moves) {
  return moves.sort((a,b) => priority(b) - priority(a));
}

function quiescence(game, alpha, beta, ply) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) return evaluate(game);

  const end = terminal(game, ply);
  if (end !== null) return end;

  const inCheck = game.isCheck();

  if (ply >= 12 && !inCheck) return evaluate(game);

  const stand = evaluate(game);

  if (!inCheck) {
    if (game.turn() === "w") {
      if (stand >= beta) return beta;
      alpha = Math.max(alpha, stand);
    } else {
      if (stand <= alpha) return alpha;
      beta = Math.min(beta, stand);
    }
  }

  let moves = game.moves({ verbose: true });

  if (!inCheck) {
    moves = moves.filter(m =>
      m.captured ||
      m.promotion ||
      (m.san && (m.san.includes("+") || m.san.includes("#")))
    );
  }

  orderedMoves(moves);

  if (inCheck && !moves.length) {
    return game.turn() === "w" ? -100000 + ply : 100000 - ply;
  }

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const value = quiescence(game, alpha, beta, ply + 1);
    game.undo();

    if (game.turn() === "w") alpha = Math.max(alpha, value);
    else beta = Math.min(beta, value);

    if (alpha >= beta) break;
  }

  return game.turn() === "w" ? alpha : beta;
}

function search(game, depth, alpha, beta, ply) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) return evaluate(game);

  const end = terminal(game, ply);
  if (end !== null) return end;

  if (depth <= 0) return quiescence(game, alpha, beta, 0);

  const maximizing = game.turn() === "w";
  let best = maximizing ? -Infinity : Infinity;

  const moves = orderedMoves(game.moves({ verbose: true }));

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const value = search(game, depth - 1, alpha, beta, ply + 1);
    game.undo();

    if (maximizing) {
      best = Math.max(best, value);
      alpha = Math.max(alpha, best);
    } else {
      best = Math.min(best, value);
      beta = Math.min(beta, best);
    }

    if (alpha >= beta) break;
  }

  return Number.isFinite(best) ? best : evaluate(game);
}

function run() {
  const game = new Chess(workerData.fen);
  const moves = orderedMoves(game.moves({ verbose: true }));

  if (!moves.length) {
    parentPort.postMessage({ done: true, result: null, nodes });
    return;
  }

  const remembered = new Map(
    (workerData.memoryMoves || []).map(x => [x.move, x])
  );

  moves.sort((a,b) => {
    function bonus(m) {
      const item = remembered.get(m.from + m.to + (m.promotion || ""));
      if (!item) return 0;

      const rate = item.visits ? item.wins / item.visits : 0;
      return Math.min(250, Math.log2(item.visits + 1) * 20 + rate * 60);
    }

    return (priority(b) + bonus(b)) - (priority(a) + bonus(a));
  });

  let bestMove = moves[0];
  let bestScore = evaluate(game);
  let completedDepth = 0;

  for (let depth = 1; depth <= maxDepth; depth++) {
    if (shouldStop()) break;

    let iterationMove = null;
    let iterationScore = game.turn() === "w" ? -Infinity : Infinity;

    let alpha = -Infinity;
    let beta = Infinity;

    for (const move of moves) {
      if (shouldStop()) break;

      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      const score = search(game, depth - 1, alpha, beta, 1);
      game.undo();

      if (game.turn() === "w") {
        if (score > iterationScore) {
          iterationScore = score;
          iterationMove = move;
        }
        alpha = Math.max(alpha, iterationScore);
      } else {
        if (score < iterationScore) {
          iterationScore = score;
          iterationMove = move;
        }
        beta = Math.min(beta, iterationScore);
      }
    }

    if (iterationMove && !stopped) {
      bestMove = iterationMove;
      bestScore = iterationScore;
      completedDepth = depth;
    }

    if (stopped) break;
  }

  parentPort.postMessage({
    done: true,
    result: {
      move: bestMove.from + bestMove.to + (bestMove.promotion || ""),
      score: bestScore,
      depth: completedDepth
    },
    nodes,
    elapsed: Date.now() - started
  });
}

try {
  run();
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
`;

// =====================================
// ANALIZĂ MOTOR
// =====================================

function analyzeBestMove(fen, memoryMoves = []) {
  const settings = ENGINE_SETTINGS.god;

  return new Promise((resolve, reject) => {
    let finished = false;

    const worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: { fen, settings, memoryMoves }
    });

    const timeout = setTimeout(() => {
      if (finished) return;
      finished = true;
      worker.terminate();
      reject(new Error("Motorul a depășit timpul de calcul."));
    }, settings.timeMs + 1500);

    function finish(callback, value) {
      if (finished) return;

      finished = true;
      clearTimeout(timeout);
      worker.terminate().finally(() => callback(value));
    }

    worker.on("message", message => {
      if (message.error) {
        finish(reject, new Error(message.error));
      } else if (message.done) {
        finish(resolve, {
          ...(message.result || {}),
          nodes: message.nodes || 0,
          elapsed: message.elapsed || 0
        });
      }
    });

    worker.on("error", error => finish(reject, error));
  });
}

// =====================================
// SUPABASE: FUNCȚII DE BAZĂ
// =====================================

async function getPlayer(fullName) {
  const name = String(fullName || "").trim();

  if (!name || name.length > 120) {
    throw new Error("Numele jucătorului este invalid.");
  }

  const { data: existing, error: findError } = await supabase
    .from("players")
    .select("id,full_name")
    .eq("full_name", name)
    .maybeSingle();

  if (findError) throw findError;
  if (existing) return existing;

  const { data, error } = await supabase
    .from("players")
    .insert({ full_name: name })
    .select("id,full_name")
    .single();

  if (error) {
    // Dacă numele a fost creat simultan de altă cerere, îl recitim.
    if (error.code === "23505") {
      const retry = await supabase
        .from("players")
        .select("id,full_name")
        .eq("full_name", name)
        .single();

      if (!retry.error) return retry.data;
    }

    throw error;
  }

  return data;
}

async function getMemoryMoves(fen) {
  const { data, error } = await supabase
    .from("ai_learning")
    .select("move,evaluation")
    .eq("position", fen)
    .limit(100);

  if (error) throw error;

  return (data || []).map(item => {
    let stats = {};

    try {
      stats = JSON.parse(item.evaluation || "{}");
    } catch {}

    return {
      move: item.move,
      visits: Number(stats.visits || 0),
      wins: Number(stats.wins || 0)
    };
  });
}

async function saveLearning(playerId, fen, move, outcome) {
  const { data: oldRows, error: readError } = await supabase
    .from("ai_learning")
    .select("id,evaluation")
    .eq("player_id", playerId)
    .eq("position", fen)
    .eq("move", move)
    .limit(1);

  if (readError) throw readError;

  let stats = { visits: 0, wins: 0, draws: 0, losses: 0 };

  if (oldRows && oldRows.length) {
    try {
      stats = {
        ...stats,
        ...JSON.parse(oldRows[0].evaluation || "{}")
      };
    } catch {}
  }

  stats.visits++;
  stats[outcome]++;

  const payload = {
    player_id: playerId,
    position: fen,
    move,
    evaluation: JSON.stringify(stats)
  };

  let response;

  if (oldRows && oldRows.length) {
    response = await supabase
      .from("ai_learning")
      .update(payload)
      .eq("id", oldRows[0].id);
  } else {
    response = await supabase
      .from("ai_learning")
      .insert(payload);
  }

  if (response.error) throw response.error;
}

async function saveGame(playerId, moves, result) {
  const { data, error } = await supabase
    .from("games")
    .insert({
      player_id: playerId,
      moves,
      result
    })
    .select("id")
    .single();

  if (error) throw error;
  return data;
}

// =====================================
// HEALTH
// =====================================

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    message: "Serverul funcționează.",
    engine: "GOD ENGINE — alpha-beta + quiescence + memory"
  });
});

// =====================================
// ÎNREGISTRARE JUCĂTOR
// =====================================

app.post("/api/player", async (req, res) => {
  try {
    const player = await getPlayer(req.body?.fullName);

    res.json({
      success: true,
      player
    });
  } catch (error) {
    console.error("PLAYER ERROR:", error);
    res.status(400).json({ error: error.message });
  }
});

// =====================================
// MUTAREA AI
// =====================================

app.post("/api/move", async (req, res) => {
  try {
    const fen = req.body?.fen;

    if (typeof fen !== "string" || !fen.trim()) {
      return res.status(400).json({ error: "Poziția FEN lipsește." });
    }

    const game = new Chess(fen);

    if (game.isGameOver()) {
      return res.status(400).json({ error: "Partida s-a terminat." });
    }

    const memoryMoves = await getMemoryMoves(fen);
    const result = await analyzeBestMove(fen, memoryMoves);

    if (!result?.move) {
      return res.status(500).json({ error: "Motorul nu a găsit o mutare." });
    }

    const legal = game.moves({ verbose: true })
      .some(move =>
        move.from + move.to + (move.promotion || "") === result.move
      );

    if (!legal) {
      throw new Error("Motorul a returnat o mutare ilegală.");
    }

    res.json({
      move: result.move,
      difficulty: "god",
      variantsChecked: result.nodes,
      thinkingTime: result.elapsed,
      depth: result.depth,
      score: result.score
    });
  } catch (error) {
    console.error("EROARE MOTOR:", error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================
// SALVARE PARTIDĂ ȘI ÎNVĂȚARE
// =====================================

app.post("/api/learn", async (req, res) => {
  try {
    const { fullName, moves, result } = req.body || {};

    if (!Array.isArray(moves) || moves.length === 0) {
      return res.status(400).json({ error: "Lista mutărilor lipsește." });
    }

    if (!["1-0", "0-1", "1/2-1/2"].includes(result)) {
      return res.status(400).json({ error: "Rezultatul nu este valid." });
    }

    const player = await getPlayer(fullName);
    const game = new Chess();
    const learning = [];

    for (const item of moves) {
      const fen = game.fen();
      const color = game.turn();

      let played = null;

      if (typeof item === "string" &&
          /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(item)) {
        played = game.move({
          from: item.slice(0, 2),
          to: item.slice(2, 4),
          ...(item.length === 5 ? { promotion: item[4] } : {})
        });
      } else if (typeof item === "string") {
        played = game.move(item);
      } else if (item && typeof item === "object") {
        played = game.move(item);
      }

      if (!played) {
        throw new Error("Partida conține o mutare invalidă.");
      }

      let outcome;

      if (result === "1/2-1/2") {
        outcome = "draws";
      } else if (
        (result === "1-0" && color === "w") ||
        (result === "0-1" && color === "b")
      ) {
        outcome = "wins";
      } else {
        outcome = "losses";
      }

      learning.push(
        saveLearning(player.id, fen,
          played.from + played.to + (played.promotion || ""),
          outcome)
      );
    }

    await Promise.all(learning);
    const savedGame = await saveGame(player.id, moves, result);

    res.json({
      success: true,
      gameId: savedGame.id,
      message: "Partida a fost salvată."
    });
  } catch (error) {
    console.error("EROARE ÎNVĂȚARE:", error);
    res.status(400).json({ error: error.message });
  }
});

// =====================================
// STATISTICI
// =====================================

app.get("/api/database", async (req, res) => {
  try {
    const [games, learned] = await Promise.all([
      supabase.from("games").select("id", { count: "exact", head: true }),
      supabase.from("ai_learning").select("id", { count: "exact", head: true })
    ]);

    if (games.error) throw games.error;
    if (learned.error) throw learned.error;

    res.json({
      games: games.count || 0,
      learnedMoves: learned.count || 0
    });
  } catch (error) {
    console.error("DATABASE ERROR:", error);
    res.status(500).json({ error: "Nu s-au putut obține statisticile." });
  }
});

// =====================================
// FIȘIERE STATICE
// =====================================

app.use(express.static(__dirname));

app.use("/api", (req, res) => {
  res.status(404).json({
    error: "Ruta API nu există: " + req.method + " " + req.path
  });
});

// =====================================
// PORNIRE
// =====================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("       SAH MAT - GOD ENGINE");
  console.log("================================");
  console.log("Server pornit pe portul " + PORT);
  console.log("Baza de date: Supabase");
  console.log("Verificare: /api/health");
});
