"""
GOD MODE - scanner de poziții pentru tabla de șah.

Primește FEN după fiecare mutare, verifică poziția cu python-chess
și cere mutarea recomandată motorului GOD MODE Node.js prin /api/move.

Instalare:
    pip install fastapi uvicorn python-chess requests

Pornire:
    GOD_ENGINE_URL=http://127.0.0.1:3000/api/move uvicorn god_scanner:app --host 0.0.0.0 --port 8000

Endpoint:
    POST http://localhost:8000/scan
    JSON: {"fen": "<FEN>"}

Acest serviciu nu citește capturi de ecran și nu modifică tabla.
Frontend-ul trebuie să trimită FEN-ul după fiecare mutare la /scan.
"""

import os
from typing import Any

import chess
import requests
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title="GOD MODE Board Scanner", version="1.0.0")

ENGINE_URL = os.getenv(
    "GOD_ENGINE_URL",
    "http://127.0.0.1:3000/api/move",
)
ENGINE_TIMEOUT = float(os.getenv("GOD_ENGINE_TIMEOUT", "15"))


class ScanRequest(BaseModel):
    fen: str = Field(..., min_length=10, max_length=200)


from typing import Dict

def describe_position(board: chess.Board) -> Dict[str, Any]:
    """Extrage informații verificabile direct din poziția FEN."""
    side = "Alb" if board.turn == chess.WHITE else "Negru"
    legal_moves = list(board.legal_moves)

    checks = {
        "in_check": board.is_check(),
        "checkmate": board.is_checkmate(),
        "stalemate": board.is_stalemate(),
        "draw": board.is_game_over() and not board.is_checkmate(),
        "legal_moves": len(legal_moves),
    }

    material = {"white": 0, "black": 0}
    values = {
        chess.PAWN: 1,
        chess.KNIGHT: 3,
        chess.BISHOP: 3,
        chess.ROOK: 5,
        chess.QUEEN: 9,
    }
    for piece_type, value in values.items():
        material["white"] += len(board.pieces(piece_type, chess.WHITE)) * value
        material["black"] += len(board.pieces(piece_type, chess.BLACK)) * value

    threats = []
    for square, piece in board.piece_map().items():
        if piece.color != board.turn:
            attackers = board.attackers(board.turn, square)
            if attackers:
                threats.append({
                    "square": chess.square_name(square),
                    "piece": piece.symbol(),
                    "attacked_by": [chess.square_name(sq) for sq in attackers],
                })

    return {
        "side_to_move": side,
        "fen": board.fen(),
        "status": checks,
        "material_points": material,
        "opponent_pieces_under_attack": threats[:20],
    }


@app.get("/health")
def health():
    return {"ok": True, "service": "GOD MODE scanner", "engine_url": ENGINE_URL}


@app.post("/scan")
def scan_position(payload: ScanRequest):
    try:
        board = chess.Board(payload.fen)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"FEN invalid: {exc}") from exc

    if not board.is_valid():
        raise HTTPException(status_code=400, detail="Poziția FEN nu reprezintă o poziție validă.")

    position = describe_position(board)

    if board.is_game_over():
        return {
            "ok": True,
            "position": position,
            "engine": None,
            "message": "Partida este terminată.",
        }

    try:
        response = requests.post(
            ENGINE_URL,
            json={"fen": board.fen()},
            timeout=ENGINE_TIMEOUT,
        )
        response.raise_for_status()
        engine_result = response.json()
    except requests.RequestException as exc:
        raise HTTPException(
            status_code=502,
            detail=(
                "Nu pot contacta motorul GOD MODE Node.js. "
                "Verifică dacă serverul Node rulează și GOD_ENGINE_URL este corect."
            ),
        ) from exc

    return {
        "ok": True,
        "position": position,
        "engine": engine_result,
    }
