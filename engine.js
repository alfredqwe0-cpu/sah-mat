"use strict";

const { Chess } = require("chess.js");

const PIECE_VALUES = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000
};

const MATE = 100000;
const INF = 1000000;

const LEVELS = {
  beginner: { depth: 2, timeMs: 150, maxNodes: 12000 },
  easy:     { depth: 3, timeMs: 300, maxNodes: 30000 },
  medium:   { depth: 4, timeMs: 650, maxNodes: 70000 },
  hard:     { depth: 5, timeMs: 1200, maxNodes: 150000 },
  expert:   { depth: 6, timeMs: 2200, maxNodes: 300000 },
  master:   { depth: 8, timeMs: 3500, maxNodes: 500000 },
  god:      { depth: 10, timeMs: 10000, maxNodes: 1500000 }
};

let nodes = 0;
let deadline = 0;
let maxNodes = 0;
let stopped = false;
let transposition = new Map();

function shouldStop() {
  if (stopped) return true;

  if (nodes >= maxNodes || Date.now() >= deadline) {
    stopped = true;
    return true;
  }

  return false;
}

function evaluateWhite(game) {
  if (game.isCheckmate()) {
    return game.turn() === "w" ? -MATE : MATE;
  }

  if (game.isDraw()) return 0;

  const board = game.board();
  let score = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c];
      if (!piece) continue;

      const sign = piece.color === "w" ? 1 : -1;
      const center = 7 - Math.abs(3.5 - r) - Math.abs(3.5 - c);

      let positional = 0;

      if (piece.type === "p") {
        const advance = piece.color === "w" ? 6 - r : r - 1;
        positional += advance * 7;
        if (c >= 2 && c <= 5) positional += 5;
      }

      if (piece.type === "n") positional += center * 8;
      if (piece.type === "b") positional += center * 5;
      if (piece.type === "q") positional += center * 2;

      if (piece.type === "r") {
        positional += (piece.color === "w" ? 7 - r : r) * 2;
      }

      score += sign * (PIECE_VALUES[piece.type] + positional);
    }
  }

  return score;
}

function evaluate(game) {
  const score = evaluateWhite(game);
  return game.turn() === "w" ? score : -score;
}

function orderMoves(moves) {
  return moves.sort((a, b) => movePriority(b) - movePriority(a));
}

function movePriority(move) {
  let score = 0;

  if (move.captured) {
    score += 10000 +
      PIECE_VALUES[move.captured] * 10 -
      PIECE_VALUES[move.piece];
  }

  if (move.promotion) {
    score += 15000 + PIECE_VALUES[move.promotion];
  }

  if (move.san && move.san.includes("#")) score += 100000;
  else if (move.san && move.san.includes("+")) score += 500;

  return score;
}

function quiescence(game, alpha, beta, ply = 0) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) {
    return evaluate(game);
  }

  if (game.isCheckmate()) return -MATE + ply;
  if (game.isDraw()) return 0;

  const inCheck = game.isCheck();
  const standPat = evaluate(game);

  if (!inCheck) {
    if (standPat >= beta) return beta;
    if (standPat > alpha) alpha = standPat;

    if (ply >= 12) return standPat;
  }

  let moves = game.moves({ verbose: true });

  if (!inCheck) {
    moves = moves.filter(move =>
      move.captured || move.promotion ||
      (move.san && move.san.includes("+"))
    );
  }

  orderMoves(moves);

  if (inCheck && moves.length === 0) return -MATE + ply;

  // Limită de siguranță: la șah verificăm toate evadările legale.
  if (ply >= 16 && inCheck) {
    let best = -INF;

    for (const move of moves) {
      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      const score = game.isCheckmate()
        ? -MATE + ply + 1
        : game.isDraw()
          ? 0
          : evaluate(game);

      game.undo();

      if (score !== undefined) best = Math.max(best, -score);
    }

    return best === -INF ? -MATE + ply : best;
  }

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = -quiescence(game, -beta, -alpha, ply + 1);

    game.undo();

    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }

  return alpha;
}

function search(game, depth, alpha, beta, ply = 0) {
  nodes++;

  if ((nodes & 127) === 0 && shouldStop()) {
    return evaluate(game);
  }

  if (game.isCheckmate()) return -MATE + ply;
  if (game.isDraw()) return 0;

  if (depth <= 0) {
    return quiescence(game, alpha, beta, 0);
  }

  const originalAlpha = alpha;
  const key = game.fen() + "|" + depth;
  const cached = transposition.get(key);

  if (cached) {
    if (cached.flag === "exact") return cached.score;
    if (cached.flag === "lower") alpha = Math.max(alpha, cached.score);
    if (cached.flag === "upper") beta = Math.min(beta, cached.score);
    if (alpha >= beta) return cached.score;
  }

  const moves = orderMoves(game.moves({ verbose: true }));

  if (!moves.length) {
    return game.isCheck() ? -MATE + ply : 0;
  }

  let best = -INF;

  for (const move of moves) {
    if (shouldStop()) break;

    game.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion
    });

    const score = -search(game, depth - 1, -beta, -alpha, ply + 1);

    game.undo();

    if (score > best) best = score;
    if (score > alpha) alpha = score;

    if (alpha >= beta) break;
  }

  if (best === -INF) best = evaluate(game);

  let flag = "exact";
  if (best <= originalAlpha) flag = "upper";
  else if (best >= beta) flag = "lower";

  if (transposition.size > 200000) transposition.clear();

  transposition.set(key, { score: best, flag });

  return best;
}

function getBestMove(fen, difficulty = "master") {
  const game = new Chess(fen);

  if (game.isGameOver()) return null;

  const settings = LEVELS[difficulty] || LEVELS.master;

  nodes = 0;
  stopped = false;
  transposition = new Map();

  deadline = Date.now() + settings.timeMs;
  maxNodes = settings.maxNodes;

  const rootMoves = orderMoves(game.moves({ verbose: true }));

  if (!rootMoves.length) return null;

  let bestMove = rootMoves[0];
  let bestScore = -INF;
  let completedDepth = 0;

  for (let depth = 1; depth <= settings.depth; depth++) {
    if (shouldStop()) break;

    let iterationMove = null;
    let iterationScore = -INF;

    for (const move of rootMoves) {
      if (shouldStop()) break;

      game.move({
        from: move.from,
        to: move.to,
        promotion: move.promotion
      });

      // Fereastră completă la fiecare mutare de la rădăcină,
      // pentru a compara corect scorurile.
      const score = -search(game, depth - 1, -INF, INF, 1);

      game.undo();

      if (score > iterationScore) {
        iterationScore = score;
        iterationMove = move;
      }
    }

    if (iterationMove && !stopped) {
      bestMove = iterationMove;
      bestScore = iterationScore;
      completedDepth = depth;
    }

    if (Math.abs(bestScore) >= MATE - 100) break;
  }

  return {
    move: {
      from: bestMove.from,
      to: bestMove.to,
      promotion: bestMove.promotion
    },
    score: bestScore,
    depth: completedDepth,
    nodes,
    thinkingTime: Date.now() - (deadline - settings.timeMs)
  };
}

module.exports = {
  LEVELS,
  evaluate,
  search,
  getBestMove
};