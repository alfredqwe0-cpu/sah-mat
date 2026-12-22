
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
  ? new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY
    })
  : null;

const MODEL =
  process.env.GEMINI_MODEL || "gemini-3.8-flash";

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

const getLearnedMove = db.prepare(`
  SELECT * FROM moves
  WHERE fen = ? AND move = ?
`);

const getDatabaseStats = db.prepare(`
  SELECT COUNT(*) AS total FROM positions
`);

// =====================================
// MOTORUL NOSTRU DE SAH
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
  if (game.isCheckmate()) {
    return game.turn() === "w" ? -100000 : 100000;
  }

  if (game.isDraw()) {
    return 0;
  }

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

      score += piece.color === "w"
        ? total
        : -total;
    }
  }

  return score;
}

function minimax(game, depth, alpha, beta, budget) {
  if (
    budget.nodes >= budget.maxNodes ||
    depth <= 0 ||
    game.isGameOver()
  ) {
    return evaluate(game);
  }

  budget.nodes++;

  const maximizing = game.turn() === "w";

  const moves = game.moves({ verbose: true });

  // Prioritizăm capturile și promovările.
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

      if (
        beta <= alpha ||
        budget.nodes >= budget.maxNodes
      ) break;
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

    if (
      beta <= alpha ||
      budget.nodes >= budget.maxNodes
    ) break;
  }

  return best;
}

function toUci(move) {
  return (
    move.from +
    move.to +
    (move.promotion || "")
  );
}

function learnedBonus(fen, uci, color) {
  const row = getLearnedMove.get(fen, uci);

  if (!row || row.visits === 0) return 0;

  const rate =
    (row.wins + row.draws * 0.5) / row.visits;

  const bonus = (rate - 0.5) * 80;

  return color === "w" ? bonus : -bonus;
}

// =====================================
// ALEGEREA MUTARII
// =====================================

function chooseMove(fen, difficulty) {
  const game = new Chess(fen);

  if (game.isGameOver()) {
    throw new Error("Partida s-a terminat.");
  }

  const moves = game.moves({ verbose: true });

  if (!moves.length) {
    throw new Error("Nu există mutări legale.");
  }

  // UȘOR: fără căutare.
  if (difficulty === "easy") {
    const selected =
      moves[Math.floor(Math.random() * moves.length)];

    return {
      move: toUci(selected),
      nodes: 0
    };
  }

  // MEDIU: 10 variante.
  // GREU: 1000 variante.
  const limit = difficulty === "hard" ? 1000 : 10;

  const color = game.turn();
  const fenBefore = game.fen();

  // Amestecăm ordinea pentru a evita
  // preferința permanentă pentru prima mutare.
  const shuffled = [...moves].sort(
    () => Math.random() - 0.5
  );

  const quota = Math.max(
    1,
    Math.floor(limit / shuffled.length)
  );

  let bestMove = shuffled[0];
  let bestScore = color === "w"
    ? -Infinity
    : Infinity;

  let totalNodes = 0;

  const depth = difficulty === "hard" ? 4 : 2;

  for (const move of shuffled) {
    if (totalNodes >= limit) break;

    const copy = new Chess(fenBefore);

    copy.move(move);

    const budget = {
      nodes: 0,
      maxNodes: Math.min(
        quota,
        limit - totalNodes
      )
    };

    let score = minimax(
      copy,
      depth - 1,
      -Infinity,
      Infinity,
      budget
    );

    totalNodes += budget.nodes;

    const uci = toUci(move);

    score += learnedBonus(fenBefore, uci, color);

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
// API MUTARI
// =====================================

app.post("/api/move", (req, res) => {
  try {
    const { fen } = req.body;

    let difficulty = String(
      req.body.difficulty ||
      req.body.level ||
      ""
    ).toLowerCase();

    // Compatibilitate cu vechiul client.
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
// INVATARE DIN PARTIDE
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
      for (const uci of moves) {
        const fen = game.fen();
        const color = game.turn();

        if (typeof uci !== "string" ||
            !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
          throw new Error("Mutare UCI invalidă.");
        }

        const move = {
          from: uci.slice(0, 2),
          to: uci.slice(2, 4)
        };

        if (uci.length === 5) {
          move.promotion = uci[4];
        }

        const played = game.move(move);

        if (!played) {
          throw new Error("Partida conține o mutare ilegală.");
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
          uci,
          wins,
          draws,
          losses
        );
      }
    });

    transaction();

    res.json({
      success: true,
      message: "Partida a fost salvată."
    });

  } catch (error) {
    console.error("EROARE INVATARE:", error);

    res.status(400).json({
      error: error.message
    });
  }
});

// =====================================
// STATISTICI BAZA DE DATE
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
        error: "Cheia Gemini nu este configurată."
      });
    }

    const {
      question,
      fen,
      moves,
      language = "Română"
    } = req.body;

    if (!question) {
      return res.status(400).json({
        error: "Întrebarea lipsește."
      });
    }

    const prompt = `
Ești un profesor de șah prietenos.

Răspunde în limba ${language}.

Poziția:
${fen || "Necunoscută"}

Mutările:
${moves || "Nicio mutare"}

Întrebarea:
${question}

Explică simplu și corect.
`;

    const response = await ai.models.generateContent({
      model: MODEL,
      contents: prompt
    });

    res.json({
      answer: response.text
    });

  } catch (error) {
    console.error("EROARE CHAT GEMINI:", error);

    res.status(500).json({
      error: "Gemini: " +
        (error?.message || "Eroare necunoscută")
    });
  }
});

// =====================================
// ANALIZA PARTIDEI GEMINI
// =====================================

app.post("/api/analyze", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Cheia Gemini nu este configurată."
      });
    }

    const {
      pgn,
      moves,
      result,
      language = "Română"
    } = req.body;

    if (!pgn && !moves) {
      return res.status(400).json({
        error: "Partida nu conține mutări."
      });
    }

    const prompt = `
Ești un antrenor de șah.

Analizează partida în limba ${language}.

PGN:
${pgn || "Indisponibil"}

Mutări:
${moves || "Indisponibile"}

Rezultat:
${result || "Necunoscut"}

Scrie:
1. Rezumatul partidei.
2. Momentele importante.
3. Ce a făcut bine jucătorul.
4. Ce putea îmbunătăți.
5. Trei sfaturi pentru următoarea partidă.

Nu inventa mutări.
Explică simplu și clar.
`;

    const response = await ai.models.generateContent({
      model: MODEL,
      contents: prompt
    });

    res.json({
      analysis: response.text
    });

  } catch (error) {
    console.error("EROARE ANALIZĂ GEMINI:", error);

    const details =
      error?.message || "Eroare necunoscută";

    res.status(500).json({
      error: "Gemini: " + details
    });
  }
});

// =====================================
// PORNIRE SERVER
// =====================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("   MOTORUL NOSTRU DE SAH");
  console.log("================================");
  console.log("Server pornit pe portul " + PORT);
  console.log("Stockfish: dezactivat");
  console.log("Gemini: chat și analiză");
  console.log("Baza de date: SQLite");
});
