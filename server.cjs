
require("dotenv").config();

const express = require("express");
const path = require("path");
const { GoogleGenAI } = require("@google/genai");
const { spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname)));

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY
});

const MODEL = "gemini-3.8-flash";

// ================================
// STOCKFISH
// ================================

let stockfish;

try {
  stockfish = spawn(
    "node",
    [
      require.resolve("stockfish/bin/stockfish.js")
    ],
    { stdio: ["pipe", "pipe", "pipe"] }
  );

  stockfish.on("error", (error) => {
    console.error("Eroare Stockfish:", error);
  });

} catch (error) {
  console.error("Stockfish nu a pornit:", error);
}

let stockfishOutput = "";

if (stockfish) {
  stockfish.stdout.on("data", (data) => {
    stockfishOutput += data.toString();
  });

  stockfish.stderr.on("data", (data) => {
    console.error("Stockfish:", data.toString());
  });
}

// ================================
// MUTAREA CALCULATORULUI
// ================================

app.post("/api/move", async (req, res) => {
  try {
    const { fen, depth = 10 } = req.body;

    if (!fen) {
      return res.status(400).json({
        error: "Poziția FEN lipsește."
      });
    }

    if (!stockfish || !stockfish.stdin.writable) {
      return res.status(503).json({
        error: "Stockfish nu este disponibil."
      });
    }

    stockfishOutput = "";

    stockfish.stdin.write(`position fen ${fen}\n`);
    stockfish.stdin.write(`go depth ${depth}\n`);

    const timeout = setTimeout(() => {
      res.status(504).json({
        error: "Stockfish nu a răspuns la timp."
      });
    }, 15000);

    const checkOutput = setInterval(() => {
      const match = stockfishOutput.match(
        /bestmove\s+(\S+)/
      );

      if (match) {
        clearInterval(checkOutput);
        clearTimeout(timeout);

        res.json({
          move: match[1]
        });
      }
    }, 100);

  } catch (error) {
    console.error("EROARE STOCKFISH:", error);

    res.status(500).json({
      error: "Eroare la mutarea calculatorului."
    });
  }
});

// ================================
// CHAT GEMINI
// ================================

app.post("/api/gemini", async (req, res) => {
  try {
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
Ești un profesor prietenos de șah.

Răspunde în limba: ${language}.

Poziția actuală:
${fen || "Necunoscută"}

Mutările partidei:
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

// ================================
// ANALIZA PARTIDEI GEMINI
// ================================

app.post("/api/analyze", async (req, res) => {
  try {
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
Ești un antrenor profesionist de șah.

Analizează partida următoare în limba: ${language}.

Partida PGN:
${pgn || "Nu este disponibilă"}

Mutări:
${moves || "Nu sunt disponibile"}

Rezultat:
${result || "Necunoscut"}

Scrie analiza cu următoarele secțiuni:

1. Rezumatul partidei.
2. Cele mai importante momente.
3. Ce a făcut bine jucătorul.
4. Ce putea îmbunătăți.
5. Trei sfaturi pentru următoarea partidă.

Explică pe înțelesul unui începător.
Nu inventa mutări care nu apar în partidă.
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

// ================================
// PORNIRE SERVER
// ================================

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server pornit pe portul ${PORT}`);
});
