# GOD MODE Scanner - Python 3.8 compatible
# Receives the current chess position (FEN), checks it, then asks the Render engine.

import os
from typing import Any, Dict, List

import chess
import requests
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

GOD_ENGINE_URL = os.environ.get(
    "GOD_ENGINE_URL",
    "https://sah-mat.onrender.com/api/move"
)

app = FastAPI(title="GOD MODE scanner")

# The chess page is hosted on Render; the scanner runs locally on your Mac.
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://sah-mat.onrender.com",
        "http://localhost",
        "http://127.0.0.1",
    ],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


def describe_position(board: chess.Board) -> Dict[str, Any]:
    attacked_pieces: List[Dict[str, str]] = []

    for square in chess.SQUARES:
        piece = board.piece_at(square)
        if piece is None or piece.color == board.turn:
            continue
        if board.is_attacked_by(board.turn, square):
            attacked_pieces.append({
                "square": chess.square_name(square),
                "piece": piece.symbol(),
            })

    return {
        "side_to_move": "white" if board.turn == chess.WHITE else "black",
        "fen": board.fen(),
        "check": board.is_check(),
        "checkmate": board.is_checkmate(),
        "stalemate": board.is_stalemate(),
        "draw": board.is_game_over() and not board.is_checkmate(),
        "legal_moves": board.legal_moves.count(),
        "attacked_opponent_pieces": attacked_pieces,
    }


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "ok": True,
        "service": "GOD MODE scanner",
        "engine_url": GOD_ENGINE_URL,
    }


@app.post("/scan")
def scan_position(payload: Dict[str, Any]) -> Dict[str, Any]:
    fen = payload.get("fen")
    if not isinstance(fen, str) or not fen.strip():
        raise HTTPException(status_code=400, detail="Lipsește poziția FEN.")

    try:
        board = chess.Board(fen)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="FEN invalid: " + str(exc))

    result = describe_position(board)

    # Ask the existing Render chess engine for its recommendation.
    # This does not make a move on the board; it only returns the engine response.
    try:
        engine_response = requests.post(
            GOD_ENGINE_URL,
            json={"fen": board.fen()},
            headers={"Content-Type": "application/json"},
            timeout=35,
        )
        engine_response.raise_for_status()
        try:
            engine_data = engine_response.json()
        except ValueError:
            engine_data = {"raw_response": engine_response.text[:1000]}

        result["engine"] = engine_data
        result["engine_error"] = None
    except requests.RequestException as exc:
        result["engine"] = None
        result["engine_error"] = str(exc)

    result["ok"] = True
    result["source"] = payload.get("source", "unknown")
    return result
