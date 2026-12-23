
require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const { Worker } = require("worker_threads");
const Database = require("better-sqlite3");
const { Chess } = require("chess.js");
const { GoogleGenAI } = require("@google/genai");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));
app.use(express.static(__dirname));

// =====================================
// COMPATIBILITATE CHESS.JS
// =====================================

function isGameOver(game) {
  return typeof game.isGameOver === "function"
    ? game.isGameOver()
    : game.game_over();
}

function isCheckmate(game) {
  return typeof game.isCheckmate === "function"
    ? game.isCheckmate()
    : game.in_checkmate();
}

function isDraw(game) {
  return typeof game.isDraw === "function"
    ? game.isDraw()
    : game.in_draw();
}

function loadPgn(game, pgn) {
  if (typeof game.loadPgn === "function") {
    game.loadPgn(pgn);
  } else {
    const result = game.load_pgn(pgn);
    if (result === false) {
      throw new Error("PGN invalid.");
    }
  }
}

// =====================================
// GEMINI
// =====================================

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const MODEL =
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

// =====================================
// SQLITE
// =====================================

const dataFolder = path.join(__dirname, "data");

if (!fs.existsSync(dataFolder)) {
  fs.mkdirSync(dataFolder, { recursive: true });
}

const db = new Database(path.join(dataFolder, "chess.db"));

db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("cache_size = -8000");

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
// VALORI PIESE
// =====================================

const PIECE_VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

// =====================================
// EVALUARE POZIȚIE
// =====================================

function evaluate(game) {
  if (isCheckmate(game)) {
    return game.turn() === "w" ? -100000 : 100000;
  }

  if (isDraw(game)) return 0;

  const board = game.board();
  let score = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];

      if (!piece) continue;

      const center =
        3.5 -
        (Math.abs(3.5 - r) + Math.abs(3.5 - c)) / 2;

      let value = PIECE_VALUES[piece.type] + center * 4;

      if (piece.type === "p") {
        value +=
          (piece.color === "w" ? 6 - r : r - 1) * 5;
      }

      score += piece.color === "w" ? value : -value;
    }
  }

  return score;
}

// =====================================
// MUTĂRI
// =====================================

function toUci(move) {
  return move.from + move.to + (move.promotion || "");
}

function orderMoves(moves) {
  return moves.sort((a, b) => {
    function score(move) {
      let value = 0;

      if (move.captured) {
        value +=
          1000 +
          PIECE_VALUES[move.captured] -
          PIECE_VALUES[move.piece] / 10;
      }

      if (move.promotion) {
        value += 2000 + PIECE_VALUES[move.promotion];
      }

      if (move.san && move.san.includes("+")) {
        value += 100;
      }

      return value;
    }

    return score(b) - score(a);
  });
}

// =====================================
// MINIMAX ANALIZĂ
// =====================================

function minimax(game, depth, alpha, beta, budget) {
  if (
    depth <= 0 ||
    isGameOver(game) ||
    budget.nodes >= budget.maxNodes
  ) {
    return evaluate(game);
  }

  budget.nodes++;

  const maximizing = game.turn() === "w";
  const moves = orderMoves(game.moves({ verbose: true }));

  if (maximizing) {
    let best = -Infinity;

    for (const move of moves) {
      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      let value;

      try {
        value = minimax(
          game,
          depth - 1,
          alpha,
          beta,
          budget
        );
      } finally {
        game.undo();
      }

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
    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    let value;

    try {
      value = minimax(
        game,
        depth - 1,
        alpha,
        beta,
        budget
      );
    } finally {
      game.undo();
    }

    best = Math.min(best, value);
    beta = Math.min(beta, best);

    if (beta <= alpha || budget.nodes >= budget.maxNodes) {
      break;
    }
  }

  return best;
}

// =====================================
// ÎNVĂȚARE
// =====================================

function learnedBonus(fen, uci) {
  const row = getLearnedMove.get(fen, uci);

  if (!row || !row.visits) return 0;

  const rate =
    (row.wins + row.draws * 0.5) / row.visits;

  return (rate - 0.5) * 80;
}

// =====================================
// MOTOR DE ȘAH - WORKER
// =====================================

const WORKER_CODE = `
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

function isGameOver(game) {
  return typeof game.isGameOver === "function"
    ? game.isGameOver()
    : game.game_over();
}

function isCheckmate(game) {
  return typeof game.isCheckmate === "function"
    ? game.isCheckmate()
    : game.in_checkmate();
}

function isDraw(game) {
  return typeof game.isDraw === "function"
    ? game.isDraw()
    : game.in_draw();
}

const deadline = Date.now() + workerData.timeMs;
const maxNodes = workerData.maxNodes;

let nodes = 0;
let stopped = false;

const transposition = new Map();

function evaluate(game) {
  if (isCheckmate(game)) {
    return game.turn() === "w" ? -100000 : 100000;
  }

  if (isDraw(game)) return 0;

  const board = game.board();
  let score = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c];

      if (!p) continue;

      const center =
        3.5 -
        (Math.abs(3.5 - r) + Math.abs(3.5 - c)) / 2;

      let value = VALUES[p.type] + center * 4;

      if (p.type === "p") {
        value +=
          (p.color === "w" ? 6 - r : r - 1) * 5;
      }

      score += p.color === "w" ? value : -value;
    }
  }

  return score;
}

function checkStop() {
  nodes++;

  if ((nodes & 127) === 0) {
    if (Date.now() >= deadline || nodes >= maxNodes) {
      stopped = true;
      return true;
    }
  }

  return false;
}

function moveScore(move) {
  let score = 0;

  if (move.captured) {
    score +=
      1000 +
      VALUES[move.captured] -
      VALUES[move.piece] / 10;
  }

  if (move.promotion) {
    score += 2000 + VALUES[move.promotion];
  }

  if (move.san && move.san.includes("+")) {
    score += 100;
  }

  return score;
}

function orderMoves(moves) {
  return moves.sort((a, b) =>
    moveScore(b) - moveScore(a)
  );
}

function search(game, depth, alpha, beta) {
  if (checkStop()) return evaluate(game);

  if (depth <= 0 || isGameOver(game)) {
    return evaluate(game);
  }

  const key = game.fen() + "|" + depth;
  const originalAlpha = alpha;
  const originalBeta = beta;

  const cached = transposition.get(key);

  if (cached) {
    if (cached.flag === "exact") {
      return cached.score;
    }

    if (cached.flag === "lower") {
      alpha = Math.max(alpha, cached.score);
    } else if (cached.flag === "upper") {
      beta = Math.min(beta, cached.score);
    }

    if (alpha >= beta) return cached.score;
  }

  const maximizing = game.turn() === "w";
  const moves = orderMoves(game.moves({ verbose: true }));

  if (!moves.length) return evaluate(game);

  let best = maximizing ? -Infinity : Infinity;

  for (const move of moves) {
    if (stopped) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    let score;

    try {
      score = search(game, depth - 1, alpha, beta);
    } finally {
      game.undo();
    }

    if (maximizing) {
      best = Math.max(best, score);
      alpha = Math.max(alpha, best);
    } else {
      best = Math.min(best, score);
      beta = Math.min(beta, best);
    }

    if (beta <= alpha) break;
  }

  if (!stopped && Number.isFinite(best)) {
    if (transposition.size > 50000) {
      transposition.clear();
    }

    let flag = "exact";

    if (best <= originalAlpha) {
      flag = "upper";
    } else if (best >= originalBeta) {
      flag = "lower";
    }

    transposition.set(key, { score: best, flag });
  }

  return best;
}

function run() {
  const game = new Chess(workerData.fen);
  const moves = orderMoves(game.moves({ verbose: true }));

  if (!moves.length) {
    parentPort.postMessage({ done: true });
    return;
  }

  let completedResult = null;

  for (
    let depth = 1;
    depth <= workerData.maxDepth;
    depth++
  ) {
    if (Date.now() >= deadline || nodes >= maxNodes) {
      break;
    }

    stopped = false;

    const scores = [];
    let completed = true;

    for (const move of moves) {
      if (Date.now() >= deadline || nodes >= maxNodes) {
        stopped = true;
        completed = false;
        break;
      }

      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      let score;

      try {
        score = search(
          game,
          depth - 1,
          -Infinity,
          Infinity
        );
      } finally {
        game.undo();
      }

      if (stopped) {
        completed = false;
        break;
      }

      scores.push({
        move:
          move.from +
          move.to +
          (move.promotion || ""),
        score
      });
    }

    if (!completed || scores.length !== moves.length) {
      break;
    }

    const maximizing = game.turn() === "w";

    scores.sort((a, b) =>
      maximizing
        ? b.score - a.score
        : a.score - b.score
    );

    completedResult = {
      move: scores[0].move,
      score: scores[0].score,
      scores,
      depth,
      nodes
    };

    parentPort.postMessage(completedResult);
  }

  parentPort.postMessage({
    done: true,
    result: completedResult,
    nodes
  });
}

try {
  run();
} catch (error) {
  parentPort.postMessage({
    done: true,
    error: error.message
  });
}
`;

// =====================================
// ANALIZĂ WORKER
// =====================================

function analyzeBestMove(fen, difficulty) {
  return new Promise(resolve => {
    const game = new Chess(fen);
    const legalMoves = game.moves({ verbose: true });

    if (!legalMoves.length) {
      resolve({
        move: null,
        scores: [],
        nodes: 0,
        depth: 0,
        elapsed: 0
      });
      return;
    }

    const fallbackMove = toUci(legalMoves[0]);
    const startTime = Date.now();

    const settings = difficulty === "hard"
      ? {
          timeMs: 1800,
          maxNodes: 160000,
          maxDepth: 8
        }
      : {
          timeMs: 650,
          maxNodes: 50000,
          maxDepth: 6
        };

    let finished = false;
    let lastResult = null;
    let worker;

    let timer;

    function finish(result) {
      if (finished) return;

      finished = true;
      clearTimeout(timer);

      const finalResult = result || {
        move: fallbackMove,
        score: 0,
        scores: [],
        depth: 0,
        nodes: 0
      };

      if (worker) {
        worker.terminate().finally(() => {
          resolve({
            ...finalResult,
            elapsed: Date.now() - startTime
          });
        });
      } else {
        resolve({
          ...finalResult,
          elapsed: Date.now() - startTime
        });
      }
    }

    timer = setTimeout(() => {
      finish(lastResult);
    }, settings.timeMs + 700);

    try {
      worker = new Worker(WORKER_CODE, {
        eval: true,
        workerData: {
          fen,
          ...settings
        }
      });

      worker.on("message", message => {
        if (finished) return;

        if (message.error) {
          console.error("EROARE WORKER:", message.error);
          finish(lastResult);
          return;
        }

        if (message.move && Array.isArray(message.scores)) {
          lastResult = {
            move: message.move,
            score: message.score,
            scores: message.scores,
            depth: message.depth,
            nodes: message.nodes
          };
        }

        if (message.done) {
          if (message.result) {
            lastResult = message.result;
          }

          finish(lastResult);
        }
      });

      worker.on("error", error => {
        console.error("EROARE WORKER:", error.message);
        finish(lastResult);
      });

      worker.on("exit", code => {
        if (finished) return;

        if (code !== 0) {
          console.error("WORKER OPRIT:", code);
        }

        finish(lastResult);
      });
    } catch (error) {
      console.error("EROARE PORNIRE WORKER:", error);
      finish(lastResult);
    }
  });
}

// =====================================
// ALEGERE MUTARE AI
// =====================================

async function chooseMove(fen, difficulty) {
  const game = new Chess(fen);

  if (isGameOver(game)) {
    throw new Error("Partida s-a terminat.");
  }

  const moves = game.moves({ verbose: true });

  if (!moves.length) {
    throw new Error("Nu există mutări legale.");
  }

  if (difficulty === "easy") {
    const selected = moves[
      Math.floor(Math.random() * moves.length)
    ];

    return {
      move: toUci(selected),
      nodes: 0,
      elapsed: 0,
      depth: 0
    };
  }

  const fenBefore = game.fen();
  const color = game.turn();

  const analysis = await analyzeBestMove(
    fenBefore,
    difficulty
  );

  let bestMove = null;
  let bestScore = color === "w" ? -Infinity : Infinity;

  for (const item of analysis.scores || []) {
    const legalMove = moves.find(
      move => toUci(move) === item.move
    );

    if (!legalMove) continue;

    let score = item.score;
    const bonus = learnedBonus(fenBefore, item.move);

    score += color === "w" ? bonus : -bonus;

    if (
      (color === "w" && score > bestScore) ||
      (color === "b" && score < bestScore)
    ) {
      bestScore = score;
      bestMove = legalMove;
    }
  }

  if (!bestMove) {
    bestMove = moves.find(
      move => toUci(move) === analysis.move
    ) || moves[0];
  }

  return {
    move: toUci(bestMove),
    nodes: analysis.nodes || 0,
    elapsed: analysis.elapsed || 0,
    depth: analysis.depth || 0
  };
}

// =====================================
// ANALIZĂ POZIȚII
// =====================================

function evaluateCandidate(game, move, nodeLimit = 35) {
  const copy = new Chess(game.fen());

  copy.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion
  });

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
  const moves = orderMoves(game.moves({ verbose: true }));

  if (!moves.length) {
    return {
      bestMove: null,
      bestScore: evaluate(game),
      nodes: 0
    };
  }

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

// =====================================
// ANALIZA PARTIDEI
// =====================================

function analyzeGameMoves(pgn) {
  const replay = new Chess();

  loadPgn(replay, pgn);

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

    const actualBudget = {
      nodes: 0,
      maxNodes: 35
    };

    const actualScore = minimax(
      game,
      1,
      -Infinity,
      Infinity,
      actualBudget
    );

    const loss = color === "w"
      ? before.bestScore - actualScore
      : actualScore - before.bestScore;

    const safeLoss = Math.max(0, Math.round(loss));

    results.push({
      ply: i + 1,
      number: Math.floor(i / 2) + 1,
      color: color === "w" ? "Alb" : "Negru",
      played: actualMove.san,
      playedUci: toUci(actualMove),
      bestMove: before.bestMove,
      evaluation: Math.round(actualScore),
      loss: safeLoss,
      classification: classifyMove(safeLoss)
    });
  }

  return results;
}

// =====================================
// API MUTĂRI
// =====================================

app.post("/api/move", async (req, res) => {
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

    if (!fen || typeof fen !== "string") {
      return res.status(400).json({
        error: "Poziția FEN lipsește."
      });
    }

    const result = await chooseMove(fen, difficulty);

    if (!result.move) {
      return res.status(400).json({
        error: "Motorul nu a găsit o mutare."
      });
    }

    savePosition.run(fen);

    return res.json({
      move: result.move,
      difficulty,
      variantsChecked: result.nodes,
      thinkingTime: result.elapsed,
      depth: result.depth
    });
  } catch (error) {
    console.error("EROARE MOTOR:", error);

    return res.status(400).json({
      error: error.message || "Eroare motor șah."
    });
  }
});

// =====================================
// ÎNVĂȚARE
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
          played = game.move(item);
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
      remaining: Math.max(0, 1000000 - stats.total)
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
Answer entirely in ${String(language).slice(0, 40)}.
Do not answer in Romanian unless Romanian is selected.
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

    return res.json({
      answer:
        response.text || "Nu am primit un răspuns de la Gemini."
    });
  } catch (error) {
    console.error("EROARE CHAT GEMINI:", error);

    return res.status(500).json({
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

    const moveAnalysis = analyzeGameMoves(pgn);

    const summary = {
      total: moveAnalysis.length,

      excellent: moveAnalysis.filter(
        move => move.classification === "Excelentă"
      ).length,

      good: moveAnalysis.filter(
        move => move.classification === "Bună"
      ).length,

      inaccuracies: moveAnalysis.filter(
        move => move.classification === "Inexactitate"
      ).length,

      mistakes: moveAnalysis.filter(
        move => move.classification === "Greșeală"
      ).length,

      blunders: moveAnalysis.filter(
        move => move.classification === "Greșeală gravă"
      ).length
    };

    let explanation = "";

    if (ai) {
      const prompt = `
You are a professional chess coach.

Write your entire answer in ${String(language).slice(0, 40)}.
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

    return res.json({
      analysis,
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
// PORNIRE SERVER
// =====================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("       MOTOR PROPRIU DE SAH");
  console.log("================================");
  console.log("Server pornit pe portul " + PORT);
  console.log("Căutare: ITERATIVĂ");
  console.log("Workeri: 1");
  console.log("Timp mediu: aproximativ 0.65 secunde");
  console.log("Timp greu: aproximativ 1.8 secunde");
  console.log("Stockfish: dezactivat");
  console.log("Gemini: chat și explicații");
  console.log("Baza de date: SQLite");
});
