"use strict";

require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const { Chess } = require("chess.js");
const { Worker } = require("worker_threads");
const { GoogleGenAI } = require("@google/genai");
const { LEVELS } = require("./engine.js");

// =====================================
// SERVER
// =====================================

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));

// =====================================
// GEMINI
// =====================================

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const MODEL =
  process.env.GEMINI_MODEL || "gemini-2.5-flash";

async function askGemini(prompt) {
  if (!ai) {
    throw new Error("Cheia GEMINI_API_KEY nu este configurată.");
  }

  const response = await ai.models.generateContent({
    model: MODEL,
    contents: prompt
  });

  return response.text || "";
}

// =====================================
// NIVELURI MOTOR
// =====================================

const ENGINE_SETTINGS = {
  beginner: {
    timeMs: 150,
    maxNodes: 12000,
    maxDepth: 3
  },
  easy: {
    timeMs: 300,
    maxNodes: 30000,
    maxDepth: 4
  },
  medium: {
    timeMs: 650,
    maxNodes: 70000,
    maxDepth: 5
  },
  hard: {
    timeMs: 1200,
    maxNodes: 150000,
    maxDepth: 7
  },
  expert: {
    timeMs: 2200,
    maxNodes: 300000,
    maxDepth: 9
  },
  master: {
    timeMs: 3500,
    maxNodes: 500000,
    maxDepth: 10
  }
};

// =====================================
// MOTOR DE ȘAH ÎN WORKER
// =====================================

const WORKER_CODE = String.raw`
"use strict";

const { parentPort, workerData } = require("worker_threads");
const { Chess } = require("chess.js");

const VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

const started = Date.now();
const deadline = started + workerData.settings.timeMs;
const maxNodes = workerData.settings.maxNodes;
const maxDepth = workerData.settings.maxDepth;

let nodes = 0;
let stopped = false;

const table = new Map();
const TABLE_LIMIT = 180000;

function shouldStop() {
  if (stopped) return true;

  if (
    nodes >= maxNodes ||
    Date.now() >= deadline
  ) {
    stopped = true;
    return true;
  }

  return false;
}

// =====================================
// EVALUARE POZIȚIE
// =====================================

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

      const color = piece.color === "w" ? 1 : -1;

      const center =
        7 - Math.abs(3.5 - r) - Math.abs(3.5 - c);

      let positional = 0;

      if (piece.type === "p") {
        positional =
          (piece.color === "w" ? 6 - r : r - 1) * 5;
      }

      if (piece.type === "n") {
        positional = center * 7;
      }

      if (piece.type === "b") {
        positional = center * 5;
      }

      if (piece.type === "q") {
        positional = center * 2;
      }

      if (piece.type === "r") {
        positional =
          (piece.color === "w" ? 7 - r : r) * 2;
      }

      score += color * (VALUES[piece.type] + positional);
    }
  }

  return score;
}

// =====================================
// ORDINEA MUTĂRILOR
// =====================================

function movePriority(move) {
  let score = 0;

  if (move.captured) {
    score += 10000 +
      VALUES[move.captured] * 10 -
      VALUES[move.piece];
  }

  if (move.promotion) {
    score += 15000 + VALUES[move.promotion];
  }

  if (move.san && move.san.includes("+")) {
    score += 500;
  }

  if (move.san && move.san.includes("#")) {
    score += 30000;
  }

  return score;
}

function orderedMoves(game, moves) {
  return moves.sort((a, b) => {
    return movePriority(b) - movePriority(a);
  });
}

// =====================================
// CĂUTARE TACTICĂ
// Include capturi, promovări și șahuri.
// =====================================

function quiescence(game, alpha, beta, ply) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) {
    return evaluate(game);
  }

  if (game.isCheckmate()) {
    return game.turn() === "w"
      ? -100000 + ply
      : 100000 - ply;
  }

  if (game.isDraw()) return 0;

  const inCheck = game.isCheck();

  // Limită pentru căutarea tactică.
  // Dacă suntem în șah, trebuie totuși să analizăm
  // mutările legale de apărare.
  if (ply >= 12) {
    return evaluate(game);
  }

  if (ply >= 10 && !inCheck) {
    return evaluate(game);
  }

  const standPat = evaluate(game);

  if (!inCheck) {
    if (game.turn() === "w") {
      if (standPat >= beta) return beta;
      if (standPat > alpha) alpha = standPat;
    } else {
      if (standPat <= alpha) return alpha;
      if (standPat < beta) beta = standPat;
    }
  }

  let moves = game.moves({ verbose: true });

  if (!inCheck) {
    moves = moves.filter(move =>
      move.captured ||
      move.promotion ||
      (
        move.san &&
        (
          move.san.includes("+") ||
          move.san.includes("#")
        )
      )
    );
  }

  orderedMoves(game, moves);

  if (inCheck && moves.length === 0) {
    return evaluate(game);
  }

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = quiescence(
      game,
      alpha,
      beta,
      ply + 1
    );

    game.undo();

    if (game.turn() === "w") {
      if (score > alpha) alpha = score;
    } else {
      if (score < beta) beta = score;
    }

    if (alpha >= beta) break;
  }

  return game.turn() === "w" ? alpha : beta;
}

// =====================================
// ALPHA-BETA
// =====================================

function search(game, depth, alpha, beta, ply) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) {
    return evaluate(game);
  }

  if (game.isCheckmate()) {
    return game.turn() === "w"
      ? -100000 + ply
      : 100000 - ply;
  }

  if (game.isDraw()) return 0;

  if (depth <= 0) {
    return quiescence(game, alpha, beta, 0);
  }

  const originalAlpha = alpha;
  const originalBeta = beta;
  const key = game.fen() + "|" + depth;

  const cached = table.get(key);

  if (cached) {
    if (cached.flag === "exact") {
      return cached.score;
    }

    if (cached.flag === "lower") {
      alpha = Math.max(alpha, cached.score);
    }

    if (cached.flag === "upper") {
      beta = Math.min(beta, cached.score);
    }

    if (alpha >= beta) {
      return cached.score;
    }
  }

  const moves = orderedMoves(
    game,
    game.moves({ verbose: true })
  );

  if (!moves.length) {
    return evaluate(game);
  }

  const maximizing = game.turn() === "w";
  let bestScore = maximizing ? -Infinity : Infinity;

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = search(
      game,
      depth - 1,
      alpha,
      beta,
      ply + 1
    );

    game.undo();

    if (maximizing) {
      if (score > bestScore) bestScore = score;
      if (bestScore > alpha) alpha = bestScore;
    } else {
      if (score < bestScore) bestScore = score;
      if (bestScore < beta) beta = bestScore;
    }

    if (alpha >= beta || stopped) break;
  }

  if (!Number.isFinite(bestScore)) {
    bestScore = evaluate(game);
  }

  let flag = "exact";

  if (bestScore <= originalAlpha) {
    flag = "upper";
  } else if (bestScore >= originalBeta) {
    flag = "lower";
  }

  if (table.size >= TABLE_LIMIT) {
    table.clear();
  }

  table.set(key, {
    score: bestScore,
    flag
  });

  return bestScore;
}

// =====================================
// PORNIRE CĂUTARE
// =====================================

function run() {
  const game = new Chess(workerData.fen);

  const rootMoves = orderedMoves(
    game,
    game.moves({ verbose: true })
  );

  if (!rootMoves.length) {
    parentPort.postMessage({
      done: true,
      result: null,
      nodes
    });
    return;
  }

  let bestMove = rootMoves[0];
  let bestScore = evaluate(game);
  let completedDepth = 0;

  for (
    let depth = 1;
    depth <= maxDepth;
    depth++
  ) {
    if (shouldStop()) break;

    let iterationBestMove = null;

    let iterationBestScore =
      game.turn() === "w" ? -Infinity : Infinity;

    let alpha = -Infinity;
    let beta = Infinity;

    for (const move of rootMoves) {
      if (shouldStop()) break;

      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      const score = search(
        game,
        depth - 1,
        alpha,
        beta,
        1
      );

      game.undo();

      if (game.turn() === "w") {
        if (score > iterationBestScore) {
          iterationBestScore = score;
          iterationBestMove = move;
        }

        alpha = Math.max(alpha, iterationBestScore);
      } else {
        if (score < iterationBestScore) {
          iterationBestScore = score;
          iterationBestMove = move;
        }

        beta = Math.min(beta, iterationBestScore);
      }
    }

    // Păstrăm doar adâncimile terminate complet.
    if (iterationBestMove && !stopped) {
      bestMove = iterationBestMove;
      bestScore = iterationBestScore;
      completedDepth = depth;
    }

    if (stopped) break;
  }

  parentPort.postMessage({
    done: true,
    result: {
      move:
        bestMove.from +
        bestMove.to +
        (bestMove.promotion || ""),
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
  parentPort.postMessage({
    error: error.message || "Eroare în motor."
  });
}
`;

// =====================================
// PORNIRE MOTOR WORKER
// =====================================

function analyzeBestMove(fen, difficulty) {
  const settings =
    ENGINE_SETTINGS[difficulty] ||
    ENGINE_SETTINGS.medium;

  return new Promise((resolve, reject) => {
    let finished = false;

    const worker = new Worker(WORKER_CODE, {
      eval: true,
      workerData: {
        fen,
        settings
      }
    });

    const timeout = setTimeout(() => {
      if (finished) return;

      finished = true;

      worker.terminate();

      reject(
        new Error("Motorul a depășit timpul de calcul.")
      );
    }, settings.timeMs + 1500);

    function finish(callback, value) {
      if (finished) return;

      finished = true;
      clearTimeout(timeout);

      worker.terminate().finally(() => {
        callback(value);
      });
    }

    worker.on("message", message => {
      if (message.error) {
        finish(
          reject,
          new Error(message.error)
        );
        return;
      }

      if (message.done) {
        finish(resolve, {
          ...(message.result || {}),
          nodes: message.nodes || 0,
          elapsed: message.elapsed || 0
        });
      }
    });

    worker.on("error", error => {
      finish(reject, error);
    });

    worker.on("exit", code => {
      if (!finished && code !== 0) {
        finish(
          reject,
          new Error(
            "Worker-ul motorului s-a oprit cu codul " + code
          )
        );
      }
    });
  });
}

// =====================================
// CHESS.JS
// =====================================

function isGameOver(game) {
  return game.isGameOver();
}

function isCheckmate(game) {
  return game.isCheckmate();
}

function isDraw(game) {
  return game.isDraw();
}

function loadPgn(game, pgn) {
  game.loadPgn(pgn);
}

// =====================================
// VALORI PIESE
// =====================================

const VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

// =====================================
// BAZA DE DATE SQLITE
// =====================================

const dataFolder = path.join(__dirname, "data");

if (!fs.existsSync(dataFolder)) {
  fs.mkdirSync(dataFolder, { recursive: true });
}

const db = new Database(
  path.join(dataFolder, "chess.db")
);

db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS positions (
    fen TEXT PRIMARY KEY,
    visits INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS moves (
    fen TEXT NOT NULL,
    move TEXT NOT NULL,
    visits INTEGER DEFAULT 0,
    wins INTEGER DEFAULT 0,
    draws INTEGER DEFAULT 0,
    losses INTEGER DEFAULT 0,
    PRIMARY KEY (fen, move)
  );

  CREATE INDEX IF NOT EXISTS moves_fen_index
  ON moves(fen);
`);

const savePosition = db.prepare(`
  INSERT INTO positions (fen, visits)
  VALUES (?, 1)
  ON CONFLICT(fen)
  DO UPDATE SET visits = visits + 1
`);

const saveMove = db.prepare(`
  INSERT INTO moves
    (fen, move, visits, wins, draws, losses)
  VALUES (?, ?, 1, ?, ?, ?)
  ON CONFLICT(fen, move)
  DO UPDATE SET
    visits = visits + 1,
    wins = wins + excluded.wins,
    draws = draws + excluded.draws,
    losses = losses + excluded.losses
`);

const getDatabaseStats = db.prepare(`
  SELECT COUNT(*) AS total FROM positions
`);

// =====================================
// UTILITARE
// =====================================

function toUci(move) {
  return (
    move.from +
    move.to +
    (move.promotion || "")
  );
}

function parseUci(uci) {
  if (
    typeof uci !== "string" ||
    !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)
  ) {
    throw new Error("Mutare UCI invalidă.");
  }

  return {
    from: uci.slice(0, 2),
    to: uci.slice(2, 4),
    ...(uci.length === 5
      ? { promotion: uci[4] }
      : {})
  };
}

// =====================================
// EVALUARE POZIȚIE PENTRU ANALIZĂ
// =====================================

function evaluate(game) {
  if (isCheckmate(game)) {
    return game.turn() === "w"
      ? -100000
      : 100000;
  }

  if (isDraw(game)) return 0;

  const board = game.board();
  let score = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];

      if (!piece) continue;

      const color =
        piece.color === "w" ? 1 : -1;

      const center =
        7 -
        Math.abs(3.5 - r) -
        Math.abs(3.5 - c);

      let positional = 0;

      if (piece.type === "p") {
        positional =
          (piece.color === "w" ? 6 - r : r - 1) * 5;
      }

      if (
        piece.type === "n" ||
        piece.type === "b"
      ) {
        positional = center * 4;
      }

      if (piece.type === "q") {
        positional = center * 2;
      }

      if (piece.type === "r") {
        positional =
          (piece.color === "w" ? 7 - r : r) * 2;
      }

      score += color * (
        VALUES[piece.type] + positional
      );
    }
  }

  return score;
}

// =====================================
// ANALIZA MUTĂRILOR
// =====================================

function evaluateCandidate(game, move) {
  const copy = new Chess(game.fen());

  copy.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion
  });

  return evaluate(copy);
}

function classifyMove(loss, options = {}) {
  const {
    isBookMove = false,
    isSacrifice = false,
    isOnlyMove = false,
    tacticalGain = false,
    missedWin = false
  } = options;

  if (isBookMove) return "📚 Book";

  if (
    isSacrifice &&
    loss <= 15 &&
    (isOnlyMove || tacticalGain)
  ) {
    return "💎 Brilliant";
  }

  if (missedWin && loss >= 100) {
    return "🔄 Miss";
  }

  if (loss <= 5) {
    return "⭐ Cea mai bună mutare";
  }

  if (loss <= 15) {
    return "🏆 Great Move";
  }

  if (loss <= 35) {
    return "👍 Excelentă";
  }

  if (loss <= 70) {
    return "Bună";
  }

  if (loss <= 120) {
    return "⚠️ Inexactitate";
  }

  if (loss <= 250) {
    return "❗ Greșeală";
  }

  return "❌ Greșeală gravă";
}

function getBestMoveAnalysis(game) {
  const color = game.turn();
  const moves = game.moves({ verbose: true });

  if (!moves.length) {
    return {
      bestMove: null,
      bestScore: evaluate(game),
      scores: []
    };
  }

  const scores = moves.map(move => ({
    move,
    score: evaluateCandidate(game, move)
  }));

  scores.sort((a, b) => {
    return color === "w"
      ? b.score - a.score
      : a.score - b.score;
  });

  return {
    bestMove: toUci(scores[0].move),
    bestScore: scores[0].score,
    scores
  };
}

function detectSacrifice(game, move) {
  try {
    const copy = new Chess(game.fen());

    const color = game.turn();
    const opponent = color === "w" ? "b" : "w";

    const played = copy.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    if (!played) return false;

    if (typeof copy.isAttacked !== "function") {
      return false;
    }

    const attacked = copy.isAttacked(move.to, opponent);
    const defended = copy.isAttacked(move.to, color);

    return (
      attacked &&
      !defended &&
      VALUES[move.piece] >= VALUES.n
    );
  } catch {
    return false;
  }
}

function analyzeGameMoves(pgn) {
  const replay = new Chess();

  loadPgn(replay, pgn);

  const history = replay.history({
    verbose: true
  });

  if (!history.length) {
    throw new Error("Partida nu conține mutări.");
  }

  const game = new Chess();
  const results = [];

  for (let i = 0; i < history.length; i++) {
    const move = history[i];
    const color = game.turn();

    const beforeFen = game.fen();
    const before = getBestMoveAnalysis(game);

    const actualMove = game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    if (!actualMove) {
      throw new Error("Partida conține o mutare ilegală.");
    }

    const actualScore = evaluate(game);

    const rawLoss = color === "w"
      ? before.bestScore - actualScore
      : actualScore - before.bestScore;

    const loss = Math.max(
      0,
      Math.round(rawLoss)
    );

    const closeMoves = before.scores.filter(item => {
      const difference = color === "w"
        ? before.bestScore - item.score
        : item.score - before.bestScore;

      return difference <= 15;
    });

    const isOnlyMove = closeMoves.length === 1;

    const isSacrifice = detectSacrifice(
      new Chess(beforeFen),
      actualMove
    );

    const tacticalGain =
      actualMove.captured &&
      VALUES[actualMove.captured] >= VALUES[actualMove.piece];

    results.push({
      ply: i + 1,
      number: Math.floor(i / 2) + 1,
      color: color === "w" ? "Alb" : "Negru",
      played: actualMove.san,
      playedUci: toUci(actualMove),
      bestMove: before.bestMove,
      evaluation: Math.round(actualScore),
      loss,
      classification: classifyMove(loss, {
        isSacrifice,
        isOnlyMove,
        tacticalGain
      })
    });
  }

  return results;
}

// =====================================
// TRADUCERI
// =====================================

const translationCache = new Map();

app.post("/api/translate", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Cheia GEMINI_API_KEY nu este configurată."
      });
    }

    const language = String(
      req.body.language || "Romanian"
    ).slice(0, 40);

    const texts = Array.isArray(req.body.texts)
      ? req.body.texts
          .slice(0, 100)
          .map(x => String(x).slice(0, 500))
      : [];

    if (!texts.length) {
      return res.json({ translations: [] });
    }

    const translations = new Array(texts.length);
    const missing = [];
    const indexes = [];

    texts.forEach((value, index) => {
      const key = language + "|" + value;

      if (translationCache.has(key)) {
        translations[index] = translationCache.get(key);
      } else {
        missing.push(value);
        indexes.push(index);
      }
    });

    if (missing.length) {
      const prompt = `
Translate these interface texts into ${language}.

Return ONLY a valid JSON array of strings.
Return exactly ${missing.length} strings.
Preserve chess notation, numbers and emojis.

Texts:
${JSON.stringify(missing)}
`;

      const answer = await askGemini(prompt);

      const cleaned = answer
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();

      const parsed = JSON.parse(cleaned);

      if (
        !Array.isArray(parsed) ||
        parsed.length !== missing.length
      ) {
        throw new Error("Traduceri invalide de la Gemini.");
      }

      indexes.forEach((originalIndex, i) => {
        const translated = String(
          parsed[i] ?? texts[originalIndex]
        );

        translations[originalIndex] = translated;

        translationCache.set(
          language + "|" + texts[originalIndex],
          translated
        );
      });
    }

    if (translationCache.size > 5000) {
      const first = translationCache.keys().next().value;
      translationCache.delete(first);
    }

    return res.json({ translations });

  } catch (error) {
    console.error("EROARE TRADUCERE:", error);

    return res.status(500).json({
      error: error.message || "Eroare la traducere."
    });
  }
});

// =====================================
// VERIFICARE SERVER
// =====================================

app.get("/api/health", (req, res) => {
  return res.json({
    success: true,
    message: "Serverul funcționează.",
    engine: "Worker alpha-beta + quiescence",
    levels: Object.keys(ENGINE_SETTINGS)
  });
});

// =====================================
// MUTAREA AI
// =====================================

app.post("/api/move", async (req, res) => {
  try {
    const body = req.body || {};
    const fen = body.fen;

    const difficulty = String(
      body.difficulty ||
      body.level ||
      "medium"
    ).toLowerCase();

    if (!Object.prototype.hasOwnProperty.call(
      ENGINE_SETTINGS,
      difficulty
    )) {
      return res.status(400).json({
        error: "Dificultate necunoscută."
      });
    }

    if (
      typeof fen !== "string" ||
      !fen.trim()
    ) {
      return res.status(400).json({
        error: "Poziția FEN lipsește."
      });
    }

    const game = new Chess(fen);

    if (isGameOver(game)) {
      return res.status(400).json({
        error: "Partida s-a terminat."
      });
    }

    const result = await analyzeBestMove(
      fen,
      difficulty
    );

    if (!result || !result.move) {
      return res.status(500).json({
        error: "Motorul nu a găsit o mutare."
      });
    }

    const legalMoves = game.moves({
      verbose: true
    });

    const legal = legalMoves.some(move =>
      toUci(move) === result.move
    );

    if (!legal) {
      throw new Error(
        "Motorul a returnat o mutare ilegală."
      );
    }

    savePosition.run(fen);

    return res.status(200).json({
      move: result.move,
      difficulty,
      variantsChecked: result.nodes || 0,
      thinkingTime: result.elapsed || 0,
      depth: result.depth || 0,
      score: result.score || 0
    });

  } catch (error) {
    console.error("EROARE MOTOR:", error);

    return res.status(500).json({
      error: error.message || "Eroare la motorul de șah."
    });
  }
});

// =====================================
// ÎNVĂȚARE
// =====================================

app.post("/api/learn", (req, res) => {
  try {
    const { moves, result } = req.body || {};

    if (!Array.isArray(moves)) {
      return res.status(400).json({
        error: "Lista mutărilor lipsește."
      });
    }

    if (!["1-0", "0-1", "1/2-1/2"].includes(result)) {
      return res.status(400).json({
        error: "Rezultatul partidei nu este valid."
      });
    }

    const game = new Chess();

    const transaction = db.transaction(() => {
      for (const item of moves) {
        const fen = game.fen();
        const color = game.turn();

        let played = null;

        if (
          typeof item === "string" &&
          /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(item)
        ) {
          played = game.move(parseUci(item));
        } else if (typeof item === "string") {
          played = game.move(item);
        }

        if (!played) {
          throw new Error(
            "Partida conține o mutare invalidă."
          );
        }

        let wins = 0;
        let draws = 0;
        let losses = 0;

        if (result === "1/2-1/2") {
          draws = 1;
        } else if (
          (result === "1-0" && color === "w") ||
          (result === "0-1" && color === "b")
        ) {
          wins = 1;
        } else {
          losses = 1;
        }

        savePosition.run(fen);

        saveMove.run(
          fen,
          toUci(played),
          wins,
          draws,
          losses
        );
      }
    });

    transaction();

    return res.json({
      success: true,
      message: "Partida a fost salvată."
    });

  } catch (error) {
    console.error("EROARE ÎNVĂȚARE:", error);

    return res.status(400).json({
      error: error.message
    });
  }
});

// =====================================
// STATISTICI
// =====================================

app.get("/api/database", (req, res) => {
  try {
    const stats = getDatabaseStats.get();

    return res.json({
      positions: stats.total,
      target: 1000000,
      remaining: Math.max(
        0,
        1000000 - stats.total
      )
    });

  } catch (error) {
    console.error("EROARE BAZĂ DE DATE:", error);

    return res.status(500).json({
      error: "Nu s-au putut obține statisticile."
    });
  }
});

// =====================================
// CHAT GEMINI
// =====================================

app.post("/api/gemini", async (req, res) => {
  try {
    const {
      question,
      fen,
      moves,
      language = "Romanian"
    } = req.body || {};

    if (!ai) {
      return res.status(503).json({
        error: "Cheia GEMINI_API_KEY nu este configurată."
      });
    }

    if (
      typeof question !== "string" ||
      !question.trim()
    ) {
      return res.status(400).json({
        error: "Întrebarea lipsește."
      });
    }

    const prompt = `
You are a friendly and accurate chess teacher.

Answer entirely in ${String(language).slice(0, 40)}.
Preserve chess notation such as e4, Nf3 and O-O.

Current position:
${fen || "Unknown"}

Moves played:
${Array.isArray(moves) ? moves.join(" ") : "No moves"}

User question:
${question}

Explain clearly and simply.
Do not invent moves or claim calculations you have not performed.
`;

    const answer = await askGemini(prompt);

    return res.json({
      answer: answer || "Nu am primit un răspuns de la Gemini."
    });

  } catch (error) {
    console.error("EROARE CHAT GEMINI:", error);

    return res.status(500).json({
      error: "Gemini: " + error.message
    });
  }
});

// =====================================
// ANALIZA FINALĂ
// =====================================

app.post("/api/analyze", async (req, res) => {
  try {
    const {
      pgn,
      result,
      language = "Romanian"
    } = req.body || {};

    if (
      typeof pgn !== "string" ||
      !pgn.trim()
    ) {
      return res.status(400).json({
        error: "PGN-ul partidei lipsește."
      });
    }

    const moveAnalysis = analyzeGameMoves(pgn);

    const summary = {
      total: moveAnalysis.length,

      brilliant: moveAnalysis.filter(
        m => m.classification === "💎 Brilliant"
      ).length,

      great: moveAnalysis.filter(
        m => m.classification === "🏆 Great Move"
      ).length,

      excellent: moveAnalysis.filter(
        m =>
          m.classification === "👍 Excelentă" ||
          m.classification === "⭐ Cea mai bună mutare"
      ).length,

      good: moveAnalysis.filter(
        m => m.classification === "Bună"
      ).length,

      inaccuracies: moveAnalysis.filter(
        m => m.classification === "⚠️ Inexactitate"
      ).length,

      mistakes: moveAnalysis.filter(
        m => m.classification === "❗ Greșeală"
      ).length,

      blunders: moveAnalysis.filter(
        m => m.classification === "❌ Greșeală gravă"
      ).length
    };

    let explanation = "";

    if (ai) {
      const prompt = `
You are a professional chess coach.

Write your entire answer in ${String(language).slice(0, 40)}.

Game result:
${result || "Unknown"}

The evaluations were calculated by a custom chess engine.
They are approximate, not professional-engine evaluations.

Move analysis:
${JSON.stringify(moveAnalysis, null, 2)}

Write these sections:
1. Game summary.
2. Best moves.
3. Brilliant moves, if any.
4. Inaccuracies.
5. Mistakes and serious mistakes.
6. Important moments.
7. Three practical tips.

Rules:
- Use only the moves and evaluations supplied.
- Do not invent variations or moves.
- Explain that evaluations are approximate.
- Do not claim that a move is brilliant unless marked Brilliant.
- Keep the explanation useful and easy to understand.
`;

      explanation = await askGemini(prompt);
    }

    return res.json({
      analysis: {
        summary,
        moves: moveAnalysis,
        explanation,
        note: "Evaluările sunt aproximative și provin din motorul propriu."
      },
      moveAnalysis,
      summary,
      explanation
    });

  } catch (error) {
    console.error("EROARE ANALIZĂ:", error);

    return res.status(400).json({
      error: error.message || "Eroare la analiza partidei."
    });
  }
});

// =====================================
// RUTE API NECUNOSCUTE
// =====================================

app.use("/api", (req, res) => {
  return res.status(404).json({
    error: "Ruta API nu există: " + req.method + " " + req.path
  });
});

// =====================================
// FIȘIERE STATICE
// =====================================

app.use(express.static(__dirname));

// =====================================
// ERORI JSON
// =====================================

app.use((error, req, res, next) => {
  console.error("EROARE SERVER:", error);

  if (res.headersSent) {
    return next(error);
  }

  return res.status(error.status || 500).json({
    error: error.message || "Eroare internă de server."
  });
});

// =====================================
// PORNIRE
// =====================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("       MOTOR PROPRIU DE SAH");
  console.log("================================");
  console.log("Server pornit pe portul " + PORT);
  console.log("Motor: Worker alpha-beta + quiescence");
  console.log("Niveluri:", Object.keys(ENGINE_SETTINGS).join(", "));
  console.log("Gemini:", ai ? "activ" : "fără cheie API");
  console.log("Baza de date: SQLite");
  console.log("Verificare: /api/health");
});