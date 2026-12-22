
require("dotenv").config();

const express = require("express");
const path = require("path");
const { GoogleGenAI } = require("@google/genai");
const createStockfish = require("stockfish");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "32kb" }));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "tabla.html"));
});

app.use(express.static(__dirname));

const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

let engine;
let engineQueue = Promise.resolve();
let engineWaiters = [];

function waitForEngine(pattern, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const waiter = { pattern, resolve, reject };

    waiter.timer = setTimeout(() => {
      engineWaiters = engineWaiters.filter(item => item !== waiter);
      reject(new Error("Stockfish nu a răspuns la timp."));
    }, timeout);

    engineWaiters.push(waiter);
  });
}

function onEngineMessage(message) {
  const line = String(message).trim();

  for (const waiter of [...engineWaiters]) {
    if (waiter.pattern.test(line)) {
      clearTimeout(waiter.timer);
      engineWaiters = engineWaiters.filter(item => item !== waiter);
      waiter.resolve(line);
    }
  }

  if (line) console.log("[Stockfish]", line);
}

async function startEngine() {
  engine = createStockfish("lite-single", onEngineMessage);

  const uciReady = waitForEngine(/^uciok$/);
  engine.processCommand("uci");
  await uciReady;

  engine.processCommand("setoption name Threads value 1");
  engine.processCommand("setoption name Hash value 128");

  const ready = waitForEngine(/^readyok$/);
  engine.processCommand("isready");
  await ready;

  console.log("Stockfish este pornit!");
}

function runEngine(task) {
  const job = engineQueue.then(task, task);
  engineQueue = job.catch(() => {});
  return job;
}

app.post("/api/move", async (req, res) => {
  try {
    const { fen, depth = 12 } = req.body || {};
    const searchDepth = Number(depth);

    if (
      typeof fen !== "string" ||
      fen.length > 200 ||
      !Number.isInteger(searchDepth) ||
      searchDepth < 1 ||
      searchDepth > 25
    ) {
      return res.status(400).json({
        error: "Poziție sau adâncime invalidă."
      });
    }

    if (!engine) {
      return res.status(503).json({
        error: "Stockfish nu este încă pornit."
      });
    }

    const result = await runEngine(async () => {
      engine.processCommand(`position fen ${fen}`);

      const bestMovePromise = waitForEngine(/^bestmove\s+\S+/);
      engine.processCommand(`go depth ${searchDepth}`);

      const line = await bestMovePromise;
      const match = line.match(
        /^bestmove\s+(\S+)(?:\s+ponder\s+(\S+))?/
      );

      return {
        bestmove: match?.[1] || null,
        ponder: match?.[2] || null
      };
    });

    res.json(result);
  } catch (error) {
    console.error("Eroare Stockfish:", error);
    res.status(500).json({
      error: "Eroare la calcularea mutării."
    });
  }
});

app.post("/api/gemini", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Chatul Gemini nu este configurat pe server."
      });
    }

    const {
      fen,
      moves = [],
      question,
      language = "Romanian"
    } = req.body || {};

    if (
      typeof fen !== "string" ||
      fen.length > 200 ||
      typeof question !== "string" ||
      question.length > 1000 ||
      typeof language !== "string" ||
      language.length > 60 ||
      !Array.isArray(moves) ||
      moves.length > 300 ||
      !moves.every(m => typeof m === "string" && m.length <= 20)
    ) {
      return res.status(400).json({
        error: "Date invalide."
      });
    }

    const prompt = `
Ești un antrenor de șah prietenos.
Răspunde exclusiv în limba ${language}.
Explică clar și pe înțelesul unui începător.
Nu inventa mutări și nu pretinde că ai verificat o variantă cu Stockfish.

Poziția FEN:
${fen}

Istoricul mutărilor:
${moves.join(" ") || "Partidă nouă"}

Întrebarea jucătorului:
${question}

Explică poziția și mutările relevante.
Dacă propui o mutare, precizează că este o sugestie explicativă
și nu o analiză confirmată de motor.
`;

    const response = await ai.models.generateContent({
      model: "gemini-3.8-flash",
      contents: prompt
    });

    res.json({
      answer: response.text || "Nu am primit un răspuns."
    });
  } catch (error) {
    console.error("Eroare Gemini:", error);
    res.status(500).json({
      error: "Gemini nu a putut răspunde momentan."
    });
  }
});

app.post("/api/analyze", async (req, res) => {
  try {
    if (!ai) {
      return res.status(503).json({
        error: "Analiza Gemini nu este configurată pe server."
      });
    }

    const {
      pgn,
      moves = [],
      result,
      language = "Romanian"
    } = req.body || {};

    if (
      typeof pgn !== "string" ||
      pgn.length > 12000 ||
      typeof result !== "string" ||
      result.length > 120 ||
      typeof language !== "string" ||
      language.length > 60 ||
      !Array.isArray(moves) ||
      moves.length > 300 ||
      !moves.every(m => typeof m === "string" && m.length <= 20)
    ) {
      return res.status(400).json({
        error: "Date invalide pentru analiză."
      });
    }

    const prompt = `
Ești un antrenor de șah.
Scrie exclusiv în limba ${language}.
Analizează partida într-un mod educativ, prietenos și potrivit
unui începător.

Nu inventa evaluări numerice Stockfish și nu afirma că ai rulat motorul.
Dacă nu poți demonstra că o mutare este o greșeală tactică,
formulează prudent: "ar putea fi o mutare mai puțin precisă".

Include:
1. Rezultatul și un rezumat al partidei.
2. 2-4 momente importante, cu numărul mutării dacă se poate identifica.
3. Ce a făcut bine jucătorul.
4. Ce putea îmbunătăți, cu explicații simple.
5. Trei sfaturi concrete pentru următoarea partidă.

Rezultat:
${result}

Mutări SAN:
${moves.join(" ")}

PGN:
${pgn}
`;

    const response = await ai.models.generateContent({
      model: "gemini-3.8-flash",
      contents: prompt
    });

    res.json({
      analysis: response.text || "Nu am primit analiza."
    });
  } catch (error) {
    console.error("Eroare analiză:", error);
    res.status(500).json({
      error: "Analiza partidei nu a putut fi generată."
    });
  }
});

startEngine()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server pornit pe portul ${PORT}`);
    });
  })
  .catch(error => {
    console.error("Nu am putut porni Stockfish:", error);
    process.exit(1);
  });
