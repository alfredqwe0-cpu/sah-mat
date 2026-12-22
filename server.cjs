require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const { Chess } = require("chess.js");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));
app.use(express.static(__dirname));

// =====================================
// GEMINI
// =====================================

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

// =====================================
// SQLITE
// =====================================

const dataFolder = path.join(__dirname, "data");

if (!fs.existsSync(dataFolder)) {
  fs.mkdirSync(dataFolder, { recursive: true });
}

const db = new Database(path.join(dataFolder, "chess.db"));

db.pragma("journal_mode = WAL");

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

  CREATE INDEX IF NOT EXISTS moves_fen_index ON moves(fen);
`);

const savePosition = db.prepare(`
  INSERT INTO positions (fen, visits)
  VALUES (?, 1)
  ON CONFLICT(fen)
  DO UPDATE SET visits = visits + 1
`);

const saveMove = db.prepare(`
  INSERT INTO moves (fen, move, visits, wins, draws, losses)
  VALUES (?, ?, 1, ?, ?, ?)
  ON CONFLICT(fen, move)
  DO UPDATE SET
    visits = visits + 1,
    wins = wins + excluded.wins,
    draws = draws + excluded.draws,
    losses = losses + excluded.losses
`);

const getLearnedMove = db.prepare(`
  SELECT * FROM moves WHERE fen = ? AND move = ?
`);

const getDatabaseStats = db.prepare(`
  SELECT COUNT(*) AS total FROM positions
`);

// =====================================
// MOTORUL PROPRIU DE SAH
// =====================================

const PIECE_VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

function evaluate(game) {
  if (game.in_checkmate()) {
    return game.turn() === "w" ? -100000 : 100000;
  }

  if (game.in_draw()) return 0;

  let score = 0;
  const board = game.board();

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];
      if (!piece) continue;

      const value = PIECE_VALUES[piece.type];

      const center =
        3.5 -
        (Math.abs(3.5 - r) + Math.abs(3.5 - c)) / 2;

      let positional = center * 4;

      if (piece.type === "p") {
        positional +=
          (piece.color === "w" ? 6 - r : r - 1) * 5;
      }

      const total = value + positional;

      score += piece.color === "w" ? total : -total;
    }
  }

  return score;
}

function minimax(game, depth, alpha, beta, budget) {
  if (
    depth <= 0 ||
    game.game_over() ||
    budget.nodes >= budget.maxNodes
  ) {
    return evaluate(game);
  }

  budget.nodes++;

  const maximizing = game.turn() === "w";
  const moves = game.moves({ verbose: true });

  moves.sort((a, b) => {
    const score = m =>
      (m.captured ? 10 : 0) +
      (m.promotion ? 20 : 0);

    return score(b) - score(a);
  });

  if (maximizing) {
    let best = -Infinity;

    for (const move of moves) {
      game.move(move);

      const value = minimax(
        game,
        depth - 1,
        alpha,
        beta,
        budget
      );

      game.undo();

      best = Math.max(best, value);
      alpha = Math.max(alpha, best);

      if (beta <= alpha || budget.nodes >= budget.maxNodes) {
        break;
      }
    }

    return best;
  }

  let best = Infinity;

  for (const move of moves) {
    game.move(move);

    const value = minimax(
      game,
      depth - 1,
      alpha,
      beta,
      budget
    );

    game.undo();

    best = Math.min(best, value);
    beta = Math.min(beta, best);

    if (beta <= alpha || budget.nodes >= budget.maxNodes) {
      break;
    }
  }

  return best;
}

function toUci(move) {
  return move.from + move.to + (move.promotion || "");
}

function learnedBonus(fen, uci, color) {
  const row = getLearnedMove.get(fen, uci);

  if (!row || !row.visits) return 0;

  const rate = (row.wins + row.draws * 0.5) / row.visits;
  const bonus = (rate - 0.5) * 80;

  return color === "w" ? bonus : -bonus;
}

// =====================================
// ALEGEREA MUTĂRII AI
// =====================================

function chooseMove(fen, difficulty) {
  const game = new Chess(fen);

  if (game.game_over()) {
    throw new Error("Partida s-a terminat.");
  }

  const moves = game.moves({ verbose: true });

  if (!moves.length) {
    throw new Error("Nu există mutări legale.");
  }

  if (difficulty === "easy") {
    const selected = moves[Math.floor(Math.random() * moves.length)];

    return {
      move: toUci(selected),
      nodes: 0
    };
  }

  const color = game.turn();
  const fenBefore = game.fen();

  const shuffled = [...moves].sort(() => Math.random() - 0.5);

  const maxNodes = difficulty === "hard" ? 1000 : 250;
  const depth = difficulty === "hard" ? 3 : 2;

  let bestMove = shuffled[0];
  let bestScore = color === "w" ? -Infinity : Infinity;
  let totalNodes = 0;

  for (const move of shuffled) {
    if (totalNodes >= maxNodes) break;

    const copy = new Chess(fenBefore);
    copy.move(move);

    const budget = {
      nodes: 0,
      maxNodes: Math.max(1, Math.min(60, maxNodes - totalNodes))
    };

    let score = minimax(
      copy,
      depth - 1,
      -Infinity,
      Infinity,
      budget
    );

    totalNodes += budget.nodes;
    score += learnedBonus(fenBefore, toUci(move), color);

    if (
      (color === "w" && score > bestScore) ||
      (color === "b" && score < bestScore)
    ) {
      bestScore = score;
      bestMove = move;
    }
  }

  return {
    move: toUci(bestMove),
    nodes: totalNodes
  };
}

// =====================================
// ANALIZA POZIȚIILOR ȘI MUTĂRILOR
// =====================================

function evaluateCandidate(game, move, nodeLimit = 35) {
  const copy = new Chess(game.fen());
  copy.move(move);

  const budget = {
    nodes: 0,
    maxNodes: nodeLimit
  };

  const score = minimax(
    copy,
    1,
    -Infinity,
    Infinity,
    budget
  );

  return {
    score,
    nodes: budget.nodes
  };
}

function getBestMoveAnalysis(game) {
  const color = game.turn();
  const moves = game.moves({ verbose: true });

  if (!moves.length) {
    return {
      bestMove: null,
      bestScore: evaluate(game),
      nodes: 0
    };
  }

  moves.sort((a, b) => {
    const score = m =>
      (m.captured ? 10 : 0) +
      (m.promotion ? 20 : 0);

    return score(b) - score(a);
  });

  let bestMove = null;
  let bestScore = color === "w" ? -Infinity : Infinity;
  let totalNodes = 0;

  for (const move of moves) {
    const result = evaluateCandidate(game, move, 35);
    totalNodes += result.nodes;

    if (
      (color === "w" && result.score > bestScore) ||
      (color === "b" && result.score < bestScore)
    ) {
      bestScore = result.score;
      bestMove = move;
    }
  }

  return {
    bestMove: bestMove ? toUci(bestMove) : null,
    bestScore,
    nodes: totalNodes
  };
}

function classifyMove(loss) {
  if (loss <= 20) return "Excelentă";
  if (loss <= 50) return "Bună";
  if (loss <= 100) return "Inexactitate";
  if (loss <= 200) return "Greșeală";
  return "Greșeală gravă";
}

function analyzeGameMoves(pgn) {
  const replay = new Chess();

  try {
    replay.load_pgn(pgn);
  } catch (error) {
    throw new Error("Partida PGN nu este validă.");
  }

  const history = replay.history({ verbose: true });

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

    const actualResult = evaluate(game);
    const loss = color === "w"
      ? before.bestScore - actualResult
      : actualResult - before.bestScore;

    const safeLoss = Math.max(0, Math.round(loss));

    results.push({
      ply: i + 1,
      number: Math.floor(i / 2) + 1,
      color: color === "w" ? "Alb" : "Negru",
      played: actualMove.san,
      playedUci: toUci(actualMove),
      bestMove: before.bestMove,
      evaluation: Math.round(actualResult),
      loss: safeLoss,
      classification: classifyMove(safeLoss)
    });
  }

  return results;
}

// =====================================
// API MUTĂRI
// =====================================

app.post("/api/move", (req, res) => {
  try {
    const { fen } = req.body;

    let difficulty = String(
      req.body.difficulty || req.body.level || ""
    ).toLowerCase();

    if (!difficulty) {
      const oldDepth = Number(req.body.depth || 0);

      difficulty =
        oldDepth >= 18 ? "hard" :
        oldDepth > 0 ? "medium" :
        "easy";
    }

    if (!["easy", "medium", "hard"].includes(difficulty)) {
      return res.status(400).json({
        error: "Dificultate necunoscută."
      });
    }

    if (!fen) {
      return res.status(400).json({
        error: "Poziția FEN lipsește."
      });
    }

    const result = chooseMove(fen, difficulty);

    savePosition.run(fen);

    res.json({
      move: result.move,
      difficulty,
      variantsChecked: result.nodes
    });
  } catch (error) {
    console.error("EROARE MOTOR:", error);

    res.status(500).json({
      error: error.message || "Eroare motor șah."
    });
  }
});

// =====================================
// ÎNVĂȚARE DIN PARTIDE
// =====================================

app.post("/api/learn", (req, res) => {
  try {
    const { moves, result } = req.body;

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
          const move = {
            from: item.slice(0, 2),
            to: item.slice(2, 4)
          };

          if (item.length === 5) {
            move.promotion = item[4];
          }

          played = game.move(move);
        } else if (typeof item === "string") {
          played = game.move(item, { sloppy: true });
        }

        if (!played) {
          throw new Error("Partida conține o mutare invalidă.");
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
        saveMove.run(fen, toUci(played), wins, draws, losses);
      }
    });

    transaction();

    res.json({
      success: true,
      message: "Partida a fost salvată."
    });
  } catch (error) {
    console.error("EROARE ÎNVĂȚARE:", error);

    res.status(400).json({
      error: error.message
    });
  }
});

// =====================================
// STATISTICI
// =====================================

app.get("/api/database", (req, res) => {
  const stats = getDatabaseStats.get();

  res.json({
    positions: stats.total,
    target: 1000000,
    remaining: Math.max(0, 1000000 - stats.total)
  });
});

// =====================================
// CHAT GEMINI
// =====================================

app.post("/api/gemini", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Cheia GEMINI_API_KEY nu este configurată."
      });
    }

    const {
      question,
      fen,
      moves,
      language = "Romanian"
    } = req.body;

    if (!question || typeof question !== "string") {
      return res.status(400).json({
        error: "Întrebarea lipsește."
      });
    }

    const prompt = `
You are a friendly and accurate chess teacher.

IMPORTANT LANGUAGE RULE:
Answer entirely in ${String(language)}.
Do not answer in Romanian unless Romanian is the selected language.
Keep chess notation such as e4, Nf3 and O-O unchanged.

Current position (FEN):
${fen || "Unknown"}

Moves played:
${Array.isArray(moves) ? moves.join(" ") : moves || "No moves"}

User question:
${question}

Explain clearly and simply.
Do not invent moves or claim that you have calculated something you have not calculated.
`;

    const response = await ai.models.generateContent({
      model: MODEL,
      contents: prompt
    });

    res.json({
      answer: response.text || "Nu am primit un răspuns de la Gemini."
    });
  } catch (error) {
    console.error("EROARE CHAT GEMINI:", error);

    res.status(500).json({
      error: "Gemini: " + (error.message || "Eroare necunoscută")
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
    } = req.body;

    if (!pgn || typeof pgn !== "string") {
      return res.status(400).json({
        error: "PGN-ul partidei lipsește."
      });
    }

    // Analiza tehnică este calculată de motorul propriu.
    const moveAnalysis = analyzeGameMoves(pgn);

    const summary = {
      total: moveAnalysis.length,
      excellent: moveAnalysis.filter(
        m => m.classification === "Excelentă"
      ).length,
      good: moveAnalysis.filter(
        m => m.classification === "Bună"
      ).length,
      inaccuracies: moveAnalysis.filter(
        m => m.classification === "Inexactitate"
      ).length,
      mistakes: moveAnalysis.filter(
        m => m.classification === "Greșeală"
      ).length,
      blunders: moveAnalysis.filter(
        m => m.classification === "Greșeală gravă"
      ).length
    };

    let explanation = "";

    if (ai) {
      const prompt = `
You are a professional chess coach.

Write your entire answer in ${String(language)}.
Do not switch languages.

Game result:
${result || "Unknown"}

The following move evaluations were calculated by a simple custom chess engine.
They are approximate, not professional-engine evaluations.

Move analysis:
${JSON.stringify(moveAnalysis, null, 2)}

Write these sections:
1. Game summary.
2. Best moves.
3. Inaccuracies.
4. Mistakes and serious mistakes.
5. Important moments.
6. Three practical tips for the next game.

Rules:
- Use only the moves and evaluations supplied.
- Do not invent variations or moves.
- Do not claim a move is a blunder unless its classification says so.
- Explain that evaluations are approximate.
- Keep the explanation useful and easy to understand.
`;

      const response = await ai.models.generateContent({
        model: MODEL,
        contents: prompt
      });

      explanation = response.text || "";
    }

    const analysis = {
      summary,
      moves: moveAnalysis,
      explanation,
      note: "Evaluările sunt aproximative și provin din motorul propriu."
    };

    res.json({
      analysis,
      moveAnalysis,
      summary,
      explanation
    });
  } catch (error) {
    console.error("EROARE ANALIZĂ:", error);

    res.status(500).json({
      error: error.message || "Eroare la analiza partidei."
    });
  }
});

// =====================================
// ERORI JSON
// =====================================

app.use((error, req, res, next) => {
  console.error("EROARE SERVER:", error);

  if (res.headersSent) {
    return next(error);
  }

  res.status(error.status || 500).json({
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
  console.log("Stockfish: dezactivat");
  console.log("Gemini: chat și explicații");
  console.log("Baza de date: SQLite");
});