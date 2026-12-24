
"use strict";

require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const { Chess } = require("chess.js");
const { GoogleGenAI } = require("@google/genai");
const {
  chooseMove: chooseEngineMove,
  LEVELS
} = require("./engine.js");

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
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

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
// EVALUARE POZIȚIE
// Scor pozitiv = avantaj alb.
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
        (
          Math.abs(3.5 - r) +
          Math.abs(3.5 - c)
        );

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
  const copy = new Chess(game.fen());

  const color = game.turn();
  const opponent = color === "w" ? "b" : "w";

  copy.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion
  });

  if (typeof copy.isAttacked !== "function") {
    return false;
  }

  const attacked = copy.isAttacked(move.to, opponent);
  const defended = copy.isAttacked(move.to, color);

  return attacked && !defended &&
    VALUES[move.piece] >= VALUES.n;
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
      new Chess(replay.fen()),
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
    engine: "engine.js",
    levels: Object.keys(LEVELS)
  });
});

// =====================================
// MUTAREA AI
// =====================================

app.post("/api/move", async (req, res) => {
  try {
    const body = req.body || {};
    const fen = body.fen;

    let difficulty = String(
      body.difficulty ||
      body.level ||
      "medium"
    ).toLowerCase();

    if (!Object.prototype.hasOwnProperty.call(
      LEVELS,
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

    const result = chooseEngineMove(
      fen,
      difficulty
    );

    if (
      !result ||
      !result.from ||
      !result.to
    ) {
      return res.status(500).json({
        error: "Motorul nu a găsit o mutare."
      });
    }

    // Verificăm dacă mutarea motorului este legală.
    const testGame = new Chess(fen);

    const legalMove = testGame.move({
      from: result.from,
      to: result.to,
      promotion: result.promotion || "q"
    });

    if (!legalMove) {
      throw new Error(
        "Motorul a returnat o mutare ilegală."
      );
    }

    savePosition.run(fen);

    return res.status(200).json({
      move: toUci(result),
      difficulty,
      variantsChecked: result.nodes || 0,
      thinkingTime: result.elapsed || 0,
      depth: result.completedDepth || result.depth || 0,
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

The evaluations were calculated by a simple custom chess engine.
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
  console.log("Motor: engine.js");
  console.log("Niveluri:", Object.keys(LEVELS).join(", "));
  console.log("Gemini:", ai ? "activ" : "fără cheie API");
  console.log("Baza de date: SQLite");
  console.log("Verificare: /api/health");
});
