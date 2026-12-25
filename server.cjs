"use strict";

require("dotenv").config();

const express = require("express");
const path = require("path");
const fs = require("fs");
const Database = require("better-sqlite3");
const { Chess } = require("chess.js");
const { Worker } = require("worker_threads");

// =====================================
// SERVER
// =====================================

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "2mb" }));

// =====================================
// NIVELURI MOTOR
// =====================================

const ENGINE_SETTINGS = {
  god: { timeMs: 10000, maxNodes: 1500000, maxDepth: 10 }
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

  if (nodes >= maxNodes || Date.now() >= deadline) {
    stopped = true;
    return true;
  }

  return false;
}

function evaluate(game) {
  if (game.isCheckmate()) return game.turn() === "w" ? -100000 : 100000;
  if (game.isDraw()) return 0;

  const board = game.board();
  let score = 0;
  let phase = 0;
  const pawns = { w: Array(8).fill(0), b: Array(8).fill(0) };
  const bishops = { w: 0, b: 0 };
  const rooks = { w: [], b: [] };
  const kings = {};
  const pawnList = { w: [], b: [] };

  // Material, piece-square bonuses and board inventory.
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];
      if (!piece) continue;
      const side = piece.color;
      const sign = side === "w" ? 1 : -1;
      const relativeRank = side === "w" ? 7 - r : r;
      const center = 7 - Math.abs(3.5 - r) - Math.abs(3.5 - c);
      let positional = 0;

      if (piece.type === "p") {
        pawns[side][c]++;
        pawnList[side].push({ r, c, advance: relativeRank - 1 });
        positional = relativeRank * 7 + center * 2;
      } else if (piece.type === "n") {
        phase += 1;
        positional = center * 11 - (relativeRank === 0 ? 8 : 0);
      } else if (piece.type === "b") {
        phase += 1;
        bishops[side]++;
        positional = center * 7;
      } else if (piece.type === "r") {
        phase += 2;
        rooks[side].push({ r, c });
        positional = relativeRank * 2;
      } else if (piece.type === "q") {
        phase += 4;
        positional = center * 2;
      } else if (piece.type === "k") {
        kings[side] = { r, c };
      }

      score += sign * (VALUES[piece.type] + positional);
    }
  }

  // Pawn structure: doubled, isolated and passed pawns.
  for (const side of ["w", "b"]) {
    const sign = side === "w" ? 1 : -1;
    const enemy = side === "w" ? "b" : "w";
    for (let file = 0; file < 8; file++) {
      if (pawns[side][file] > 1) score -= sign * 13 * (pawns[side][file] - 1);
      if (pawns[side][file] > 0 &&
          (file === 0 || pawns[side][file - 1] === 0) &&
          (file === 7 || pawns[side][file + 1] === 0)) {
        score -= sign * 11 * pawns[side][file];
      }
    }

    for (const pawn of pawnList[side]) {
      const enemyAhead = pawnList[enemy].some(other =>
        Math.abs(other.c - pawn.c) <= 1 &&
        (side === "w" ? other.r < pawn.r : other.r > pawn.r)
      );
      if (!enemyAhead) {
        score += sign * (18 + pawn.advance * pawn.advance * 7);
      }
    }

    if (bishops[side] >= 2) score += sign * 28;

    // Rooks are more effective on open and semi-open files.
    for (const rook of rooks[side]) {
      if (pawns.w[rook.c] === 0 && pawns.b[rook.c] === 0) score += sign * 22;
      else if (pawns[side][rook.c] === 0) score += sign * 11;
    }
  }

  // King safety in the middlegame; king activity in the endgame.
  const middleGameWeight = Math.min(1, phase / 24);
  for (const side of ["w", "b"]) {
    const king = kings[side];
    if (!king) continue;
    const sign = side === "w" ? 1 : -1;
    const enemy = side === "w" ? "b" : "w";
    const center = 7 - Math.abs(3.5 - king.r) - Math.abs(3.5 - king.c);
    let shield = 0;
    const forward = side === "w" ? -1 : 1;
    for (let dc = -1; dc <= 1; dc++) {
      const rr = king.r + forward;
      const cc = king.c + dc;
      if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 &&
          board[rr][cc] && board[rr][cc].type === "p" && board[rr][cc].color === side) {
        shield++;
      }
    }
    score -= sign * Math.round((center * 8 - shield * 12) * middleGameWeight);
    score += sign * Math.round(center * 9 * (1 - middleGameWeight));
  }

  return score;
}

function movePriority(move) {
  let score = 0;

  if (move.captured) {
    score += 10000 + VALUES[move.captured] * 10 - VALUES[move.piece];
  }

  if (move.promotion) {
    score += 15000 + VALUES[move.promotion];
  }

  if (move.san && move.san.includes("+")) score += 500;
  if (move.san && move.san.includes("#")) score += 30000;

  return score;
}

function orderedMoves(moves) {
  return moves.sort((a, b) => movePriority(b) - movePriority(a));
}

function terminalScore(game, ply) {
  if (game.isCheckmate()) {
    return game.turn() === "w" ? -100000 + ply : 100000 - ply;
  }

  if (game.isDraw()) return 0;
  return null;
}

// Căutare tactică.
// La limita de adâncime nu evaluăm poziția dacă regele
// este în șah: verificăm mai întâi mutările de apărare.

function quiescence(game, alpha, beta, ply) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) {
    return evaluate(game);
  }

  const terminal = terminalScore(game, ply);
  if (terminal !== null) return terminal;

  const inCheck = game.isCheck();

  if (ply >= 12 && !inCheck) {
    return evaluate(game);
  }

  const standPat = evaluate(game);

  if (!inCheck) {
    if (game.turn() === "w") {
      if (standPat >= beta) return beta;
      alpha = Math.max(alpha, standPat);
    } else {
      if (standPat <= alpha) return alpha;
      beta = Math.min(beta, standPat);
    }
  }

  let moves = game.moves({ verbose: true });

  if (!inCheck) {
    moves = moves.filter(move =>
      move.captured ||
      move.promotion ||
      (move.san && (move.san.includes("+") || move.san.includes("#")))
    );
  }

  orderedMoves(moves);

  if (inCheck && moves.length === 0) {
    return game.turn() === "w" ? -100000 + ply : 100000 - ply;
  }

  // Limită de siguranță: dacă suntem în șah la limita
  // tactică, analizăm cel puțin toate apărările legale.
  if (ply >= 16 && inCheck) {
    let best = game.turn() === "w" ? -Infinity : Infinity;

    for (const move of moves) {
      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      const score = terminalScore(game, ply + 1);
      const value = score === null ? evaluate(game) : score;

      game.undo();

      if (game.turn() === "w") best = Math.max(best, value);
      else best = Math.min(best, value);
    }

    return Number.isFinite(best) ? best : evaluate(game);
  }

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = quiescence(game, alpha, beta, ply + 1);

    game.undo();

    if (game.turn() === "w") {
      alpha = Math.max(alpha, score);
    } else {
      beta = Math.min(beta, score);
    }

    if (alpha >= beta) break;
  }

  return game.turn() === "w" ? alpha : beta;
}

function search(game, depth, alpha, beta, ply) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) {
    return evaluate(game);
  }

  const terminal = terminalScore(game, ply);
  if (terminal !== null) return terminal;

  if (depth <= 0) {
    return quiescence(game, alpha, beta, 0);
  }

  const originalAlpha = alpha;
  const originalBeta = beta;
  const key = game.fen() + "|" + depth;

  const cached = table.get(key);

  if (cached) {
    if (cached.flag === "exact") return cached.score;
    if (cached.flag === "lower") alpha = Math.max(alpha, cached.score);
    if (cached.flag === "upper") beta = Math.min(beta, cached.score);
    if (alpha >= beta) return cached.score;
  }

  const moves = orderedMoves(game.moves({ verbose: true }));

  if (!moves.length) return evaluate(game);

  const maximizing = game.turn() === "w";
  let bestScore = maximizing ? -Infinity : Infinity;

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = search(game, depth - 1, alpha, beta, ply + 1);

    game.undo();

    if (maximizing) {
      bestScore = Math.max(bestScore, score);
      alpha = Math.max(alpha, bestScore);
    } else {
      bestScore = Math.min(bestScore, score);
      beta = Math.min(beta, bestScore);
    }

    if (alpha >= beta || stopped) break;
  }

  if (!Number.isFinite(bestScore)) bestScore = evaluate(game);

  let flag = "exact";
  if (bestScore <= originalAlpha) flag = "upper";
  else if (bestScore >= originalBeta) flag = "lower";

  if (table.size >= TABLE_LIMIT) table.clear();

  table.set(key, { score: bestScore, flag });

  return bestScore;
}

function run() {
  const game = new Chess(workerData.fen);

  const rootMoves = orderedMoves(game.moves({ verbose: true }));
  const remembered = new Map(
    (workerData.memoryMoves || []).map(item => [item.move, item])
  );
  rootMoves.sort((a, b) => {
    const memoryBonus = move => {
      const item = remembered.get(move.from + move.to + (move.promotion || ""));
      if (!item) return 0;
      const rate = item.visits ? item.wins / item.visits : 0;
      return Math.min(250, Math.log2(item.visits + 1) * 20 + rate * 60);
    };
    return (movePriority(b) + memoryBonus(b)) -
           (movePriority(a) + memoryBonus(a));
  });

  if (!rootMoves.length) {
    parentPort.postMessage({ done: true, result: null, nodes });
    return;
  }

  let bestMove = rootMoves[0];
  let bestScore = evaluate(game);
  let completedDepth = 0;

  for (let depth = 1; depth <= maxDepth; depth++) {
    if (shouldStop()) break;

    let iterationBestMove = null;
    let iterationBestScore = game.turn() === "w" ? -Infinity : Infinity;

    let alpha = -Infinity;
    let beta = Infinity;

    for (const move of rootMoves) {
      if (shouldStop()) break;

      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      const score = search(game, depth - 1, alpha, beta, 1);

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
  parentPort.postMessage({ error: error.message || "Eroare în motor." });
}
`;

// =====================================
// PORNIRE MOTOR WORKER
// =====================================

function analyzeBestMove(fen, difficulty, memoryMoves = []) {
  const settings = ENGINE_SETTINGS[difficulty] || ENGINE_SETTINGS.medium;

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

    worker.on("exit", code => {
      if (!finished && code !== 0) {
        finish(reject, new Error("Worker-ul motorului s-a oprit cu codul " + code));
      }
    });
  });
}// =====================================
// UTILITARE ȘAH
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

const VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

function toUci(move) {
  return move.from + move.to + (move.promotion || "");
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
    ...(uci.length === 5 ? { promotion: uci[4] } : {})
  };
}

// =====================================
// BAZĂ DE DATE SQLITE
// =====================================

// Pe Render setează DATA_DIR=/var/data și atașează un Persistent Disk la /var/data.\nconst dataFolder = process.env.DATA_DIR || path.join(__dirname, "data");

if (!fs.existsSync(dataFolder)) {
  fs.mkdirSync(dataFolder, { recursive: true });
}

const db = new Database(path.join(dataFolder, "chess.db"));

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

  CREATE INDEX IF NOT EXISTS moves_fen_index ON moves(fen);

  CREATE TABLE IF NOT EXISTS learned_games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    result TEXT NOT NULL,
    move_count INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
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

const getDatabaseStats = db.prepare(`
  SELECT COUNT(*) AS total FROM positions
`);

const getMemoryMoves = db.prepare(`
  SELECT move, visits, wins, draws, losses
  FROM moves
  WHERE fen = ?
  ORDER BY wins DESC, visits DESC
  LIMIT 80
`);

const getLearnedMoveCount = db.prepare(`
  SELECT COUNT(*) AS total FROM moves
`);

const getLearnedGameCount = db.prepare(`
  SELECT COUNT(*) AS total FROM learned_games
`);

const saveLearnedGame = db.prepare(`
  INSERT INTO learned_games (result, move_count) VALUES (?, ?)
`);

// =====================================
// EVALUARE PENTRU ANALIZĂ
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

      const color = piece.color === "w" ? 1 : -1;
      const center = 7 - Math.abs(3.5 - r) - Math.abs(3.5 - c);

      let positional = 0;

      if (piece.type === "p") {
        positional = (piece.color === "w" ? 6 - r : r - 1) * 5;
      }

      if (piece.type === "n" || piece.type === "b") {
        positional = center * 4;
      }

      if (piece.type === "q") positional = center * 2;

      if (piece.type === "r") {
        positional = (piece.color === "w" ? 7 - r : r) * 2;
      }

      score += color * (VALUES[piece.type] + positional);
    }
  }

  return score;
}

// =====================================
// ANALIZĂ CANDIDAȚI
// =====================================

function evaluateCandidate(game, move) {
  const copy = new Chess(game.fen());

  const played = copy.move({
    from: move.from,
    to: move.to,
    promotion: move.promotion
  });

  if (!played) return evaluate(game);

  return evaluate(copy);
}

function getBestMoveAnalysis(game) {
  const color = game.turn();
  const moves = game.moves({ verbose: true });

  if (!moves.length) {
    return { bestMove: null, bestScore: evaluate(game), scores: [] };
  }

  const scores = moves.map(move => ({
    move,
    score: evaluateCandidate(game, move)
  }));

  scores.sort((a, b) =>
    color === "w" ? b.score - a.score : a.score - b.score
  );

  return {
    bestMove: toUci(scores[0].move),
    bestScore: scores[0].score,
    scores
  };
}

// =====================================
// DETECTARE SACRIFICIU
// =====================================

function detectSacrifice(game, move) {
  try {
    const before = new Chess(game.fen());
    const movingColor = before.turn();

    const piece = before.get(move.from);
    if (!piece || piece.type === "p" || piece.type === "k") {
      return false;
    }

    const copy = new Chess(game.fen());

    const played = copy.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    if (!played) return false;

    const opponent = movingColor === "w" ? "b" : "w";

    const attackers = copy.attackers
      ? copy.attackers(move.to, opponent)
      : [];

    if (!attackers.length) return false;

    return VALUES[piece.type] >= VALUES.n;
  } catch {
    return false;
  }
}

// =====================================
// CALIFICATIVE
// =====================================

function classifyMove(loss, options = {}) {
  const {
    isSacrifice = false,
    isOnlyMove = false,
    tacticalGain = false,
    missedWin = false,
    isBookMove = false
  } = options;

  if (isBookMove) return "📚 Book";

  if (missedWin && loss >= 100) return "🔄 Miss";

  if (
    isSacrifice &&
    loss <= 15 &&
    (isOnlyMove || tacticalGain)
  ) {
    return "💎 Brilliant";
  }

  if (loss <= 5) return "⭐ Cea mai bună mutare";
  if (loss <= 15) return "🏆 Great Move";
  if (loss <= 35) return "👍 Excelentă";
  if (loss <= 70) return "Bună";
  if (loss <= 120) return "⚠️ Inexactitate";
  if (loss <= 250) return "❗ Greșeală";

  return "❌ Greșeală gravă";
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

    const loss = Math.max(0, Math.round(rawLoss));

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

    const tacticalGain = Boolean(
      actualMove.captured &&
      VALUES[actualMove.captured] >= VALUES[actualMove.piece]
    );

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
// HEALTH
// =====================================

app.get("/api/health", (req, res) => {
  return res.json({
    success: true,
    message: "Serverul funcționează.",
    engine: "GOD ENGINE — alpha-beta + quiescence + memory",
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

    const difficulty = "god";

    if (typeof fen !== "string" || !fen.trim()) {
      return res.status(400).json({ error: "Poziția FEN lipsește." });
    }

    const game = new Chess(fen);

    if (isGameOver(game)) {
      return res.status(400).json({ error: "Partida s-a terminat." });
    }

    const memoryMoves = getMemoryMoves.all(fen);
    const result = await analyzeBestMove(fen, difficulty, memoryMoves);

    if (!result || !result.move) {
      return res.status(500).json({ error: "Motorul nu a găsit o mutare." });
    }

    const legalMoves = game.moves({ verbose: true });
    const legal = legalMoves.some(move => toUci(move) === result.move);

    if (!legal) {
      throw new Error("Motorul a returnat o mutare ilegală.");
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
      return res.status(400).json({ error: "Lista mutărilor lipsește." });
    }

    if (!["1-0", "0-1", "1/2-1/2"].includes(result)) {
      return res.status(400).json({ error: "Rezultatul partidei nu este valid." });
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
    saveLearnedGame.run(result, moves.length);

    return res.json({
      success: true,
      message: "Partida a fost salvată în memoria GOD ENGINE."
    });
  } catch (error) {
    console.error("EROARE ÎNVĂȚARE:", error);

    return res.status(400).json({ error: error.message });
  }
});

// =====================================
// STATISTICI
// =====================================

app.get("/api/database", (req, res) => {
  try {
    const stats = getDatabaseStats.get();
    const learnedMoves = getLearnedMoveCount.get().total;
    const games = getLearnedGameCount.get().total;

    return res.json({
      positions: stats.total,
      learnedMoves,
      games,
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
// ANALIZA FINALĂ
// =====================================

app.post("/api/analyze", async (req, res) => {
  try {
    const {
      pgn,
      result,
      language = "Romanian"
    } = req.body || {};

    if (typeof pgn !== "string" || !pgn.trim()) {
      return res.status(400).json({ error: "PGN-ul partidei lipsește." });
    }

    const moveAnalysis = analyzeGameMoves(pgn);

    const count = classification =>
      moveAnalysis.filter(m => m.classification === classification).length;

    const summary = {
      total: moveAnalysis.length,
      brilliant: count("💎 Brilliant"),
      great: count("🏆 Great Move"),
      excellent: count("👍 Excelentă") + count("⭐ Cea mai bună mutare"),
      best: count("⭐ Cea mai bună mutare"),
      good: count("Bună"),
      book: count("📚 Book"),
      misses: count("🔄 Miss"),
      inaccuracies: count("⚠️ Inexactitate"),
      mistakes: count("❗ Greșeală"),
      blunders: count("❌ Greșeală gravă")
    };

    const explanation =
      "Analiză calculată de motorul propriu GOD ENGINE. " +
      "Evaluările sunt aproximative și nu reprezintă un rating Elo oficial.";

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

  if (res.headersSent) return next(error);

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
  console.log("Motor: GOD ENGINE — alpha-beta + quiescence + memorie");
  console.log("Nivel: GOD MODE");
  console.log("Mod: GOD MODE בלבד");
  console.log("Baza de date: SQLite");
  console.log("Verificare: /api/health");
});