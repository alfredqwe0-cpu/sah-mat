
require("dotenv").config();

const express = require("express");
const path = require("path");
const { GoogleGenAI } = require("@google/genai");
const createStockfish = require("stockfish");

const app = express();
const path = require("path");

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "tabla.html"));
});

app.use(express.json({ limit: "32kb" }));
app.use(express.static(__dirname));

if (!process.env.GEMINI_API_KEY) {
  console.error("Lipsește GEMINI_API_KEY din fișierul .env");
  process.exit(1);
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY
});

// STOCKFISH
let engine;
let engineQueue = Promise.resolve();
let engineWaiters = [];

function waitForEngine(pattern, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const waiter = {
      pattern,
      resolve,
      reject
    };

    engineWaiters.push(waiter);

    setTimeout(() => {
      engineWaiters = engineWaiters.filter(
        item => item !== waiter
      );
      reject(new Error("Stockfish nu a răspuns la timp."));
    }, timeout);
  });
}

function onEngineMessage(message) {
  const line = String(message).trim();

  for (const waiter of [...engineWaiters]) {
    if (waiter.pattern.test(line)) {
      engineWaiters = engineWaiters.filter(
        item => item !== waiter
      );
      waiter.resolve(line);
    }
  }
}

async function startEngine() {
  engine = createStockfish("lite-single", onEngineMessage);

  const uciReady = waitForEngine(/^uciok$/);
  engine.processCommand("uci");
  await uciReady;

  const ready = waitForEngine(/^readyok$/);
  engine.processCommand("isready");
  await ready;

  engine.processCommand("setoption name Threads value 1");
  engine.processCommand("setoption name Hash value 128");

  console.log("Stockfish este pornit!");
}

function runEngine(task) {
  const job = engineQueue.then(task, task);
  engineQueue = job.catch(() => {});
  return job;
}

app.post("/api/move", async (req, res) => {
  try {
    const { fen, depth = 15 } = req.body;

    if (
      typeof fen !== "string" ||
      fen.length > 200 ||
      !/^[1-25]$/.test(String(depth))
    ) {
      return res.status(400).json({
        error: "Poziție sau adâncime invalidă."
      });
    }

    const result = await runEngine(async () => {
      engine.processCommand(`position fen ${fen}`);

      const bestMovePromise = waitForEngine(
        /^bestmove\s+\S+/
      );

      engine.processCommand(`go depth ${Number(depth)}`);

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
    console.error(error);
    res.status(500).json({
      error: "Eroare la analiza Stockfish."
    });
  }
});

// GEMINI
app.post("/api/gemini", async (req, res) => {
  try {
    const { fen, moves = [], question } = req.body;

    if (
      typeof fen !== "string" ||
      fen.length > 200 ||
      typeof question !== "string" ||
      question.length > 1000 ||
      !Array.isArray(moves) ||
      moves.length > 300 ||
      !moves.every(m => typeof m === "string" && m.length <= 20)
    ) {
      return res.status(400).json({
        error: "Date invalide."
      });
    }

    const prompt = `
Ești un antrenor de șah prietenos și foarte bun.
Răspunde în limba română.
Explică clar, pe înțelesul unui jucător începător sau intermediar.
Nu inventa mutări și nu pretinde că ai calculat exact
ceea ce nu ai verificat.

Poziția actuală FEN:
${fen}

Istoricul mutărilor:
${moves.join(" ") || "Partidă nouă"}

Întrebarea jucătorului:
${question}

Explică poziția și oferă sfaturi concrete.
Dacă întrebarea cere o mutare, precizează că mutarea trebuie
verificată cu motorul Stockfish.
`;

    const response = await ai.models.generateContent({
      model: "gemini-3.8-flash",
      contents: prompt
    });

    res.json({
      answer: response.text || "Nu am primit un răspuns."
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Gemini nu a putut răspunde momentan."
    });
  }
});

const PORT = process.env.PORT || 3000;

startEngine()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Jocul este disponibil la http://localhost:${PORT}`);
    });
  })
  .catch(error => {
    console.error("Nu am putut porni Stockfish:", error);
    process.exit(1);
  });
