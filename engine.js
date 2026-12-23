

"use strict";

const { Chess } = require("chess.js");

// VALORILE PIESELOR
const VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

// CELE 6 NIVELURI DE DIFICULTATE
const LEVELS = {
  beginner: { depth: 1, time: 150 },
  easy:     { depth: 2, time: 350 },
  medium:   { depth: 3, time: 800 },
  hard:     { depth: 4, time: 1600 },
  expert:   { depth: 5, time: 1800 },
  master:   { depth: 6, time: 2500 }
};

const MATE = 100000;
const TABLE = new Map();

let deadline = 0;
let expired = false;
let nodes = 0;

// EVALUAREA POZIȚIEI
function evaluate(game) {
  const board = game.board();
  let score = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];

      if (!piece) continue;

      const color = piece.color === "w" ? 1 : -1;
      let positional = 0;

      const centerDistance =
        Math.abs(3.5 - r) + Math.abs(3.5 - c);

      if (piece.type === "p") {
        positional =
          (piece.color === "w" ? 6 - r : r - 1) * 9;
      }

      if (piece.type === "n" || piece.type === "b") {
        positional += (7 - centerDistance) * 5;
      }

      if (piece.type === "q") {
        positional += (7 - centerDistance) * 2;
      }

      if (piece.type === "r") {
        positional +=
          (piece.color === "w" ? 7 - r : r) * 2;
      }

      if (piece.type === "k") {
        positional -= centerDistance * 3;
      }

      score += color * (
        VALUES[piece.type] + positional
      );
    }
  }

  return game.turn() === "w" ? score : -score;
}

// PRIORITATEA MUTĂRILOR
function moveScore(move) {
  let score = 0;

  if (move.captured) {
    score +=
      10000 +
      VALUES[move.captured] * 10 -
      VALUES[move.piece];
  }

  if (move.promotion) {
    score += 8000 + VALUES[move.promotion];
  }

  if (move.san && move.san.includes("+")) {
    score += 500;
  }

  if (move.san && move.san.includes("#")) {
    score += 50000;
  }

  return score;
}

function orderedMoves(moves) {
  return moves.sort(
    (a, b) => moveScore(b) - moveScore(a)
  );
}

// QUIESCENCE SEARCH
function quiescence(game, alpha, beta, depth = 5) {
  nodes++;

  if (Date.now() >= deadline) {
    expired = true;
    return evaluate(game);
  }

  const inCheck = game.in_check();
  const standPat = evaluate(game);

  if (!inCheck) {
    if (standPat >= beta) return beta;

    if (standPat > alpha) {
      alpha = standPat;
    }
  }

  if (depth <= 0) {
    return standPat;
  }

  let moves = game.moves({ verbose: true });

  if (inCheck) {
    if (!moves.length) return -MATE;
  } else {
    moves = moves.filter(
      move => move.captured || move.promotion
    );

    if (!moves.length) return alpha;
  }

  orderedMoves(moves);

  for (const move of moves) {
    if (expired) break;

    const next = new Chess(game.fen());

    next.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = -quiescence(
      next,
      -beta,
      -alpha,
      depth - 1
    );

    if (score >= beta) return beta;

    if (score > alpha) {
      alpha = score;
    }
  }

  return alpha;
}

// NEGAMAX + ALPHA-BETA + TRANSPOSITION TABLE
function search(game, depth, alpha, beta, ply = 0) {
  nodes++;

  if (Date.now() >= deadline) {
    expired = true;
    return evaluate(game);
  }

  if (game.in_checkmate()) {
    return -MATE + ply;
  }

  if (game.in_draw()) {
    return 0;
  }

  if (depth <= 0) {
    return quiescence(game, alpha, beta);
  }

  const key = game.fen();

  const originalAlpha = alpha;
  const originalBeta = beta;

  const cached = TABLE.get(key);

  if (cached && cached.depth >= depth) {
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
    game.moves({ verbose: true })
  );

  if (!moves.length) {
    return game.in_check() ? -MATE + ply : 0;
  }

  let bestScore = -Infinity;

  for (const move of moves) {
    if (expired) break;

    const next = new Chess(game.fen());

    next.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = -search(
      next,
      depth - 1,
      -beta,
      -alpha,
      ply + 1
    );

    if (score > bestScore) {
      bestScore = score;
    }

    if (score > alpha) {
      alpha = score;
    }

    if (alpha >= beta) {
      break;
    }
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

  if (!expired) {
    TABLE.set(key, {
      depth,
      score: bestScore,
      flag
    });

    if (TABLE.size > 100000) {
      TABLE.delete(TABLE.keys().next().value);
    }
  }

  return bestScore;
}

// ALEGEREA MUTĂRII
function chooseMove(fen, difficulty = "medium") {
  const game = new Chess(fen);

  // Verificare compatibilă cu chess.js 0.10.3
  if (
    game.in_checkmate() ||
    game.in_draw()
  ) {
    return null;
  }

  const settings = LEVELS[difficulty] || LEVELS.medium;

  const legalMoves = game.moves({
    verbose: true
  });

  if (!legalMoves.length) {
    return null;
  }

  deadline = Date.now() + settings.time;
  expired = false;
  nodes = 0;

  let bestMove = legalMoves[0];
  let bestScore = -Infinity;
  let completedDepth = 0;

  // ITERATIVE DEEPENING
  for (
    let depth = 1;
    depth <= settings.depth;
    depth++
  ) {
    if (Date.now() >= deadline) {
      break;
    }

    expired = false;

    let currentBest = bestMove;
    let currentScore = -Infinity;
    let alpha = -Infinity;

    const moves = orderedMoves(
      game.moves({ verbose: true })
    );

    for (const move of moves) {
      if (Date.now() >= deadline) {
        expired = true;
        break;
      }

      const next = new Chess(game.fen());

      next.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      const score = -search(
        next,
        depth - 1,
        -Infinity,
        -alpha,
        1
      );

      if (score > currentScore) {
        currentScore = score;
        currentBest = move;
      }

      if (score > alpha) {
        alpha = score;
      }

      if (expired) {
        break;
      }
    }

    // Păstrăm numai adâncimile terminate complet
    if (!expired && currentBest) {
      bestMove = currentBest;
      bestScore = currentScore;
      completedDepth = depth;
    } else {
      break;
    }
  }

  return {
    from: bestMove.from,
    to: bestMove.to,
    promotion: bestMove.promotion || "q",
    san: bestMove.san,
    score: bestScore,
    depth: completedDepth,
    completedDepth,
    nodes,
    difficulty
  };
}

// EXPORTURI PENTRU SERVER.CJS
module.exports = {
  chooseMove,
  evaluate,
  LEVELS,
  VALUES
};
