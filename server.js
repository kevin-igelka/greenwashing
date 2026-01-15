// server.js — GreenwashGuard API (Express + SQLite MVP)

const express = require("express");
const path = require("path");
const sqlite3 = require("sqlite3").verbose();

const app = express();
const PORT = process.env.PORT || 8000;

// SQLite DB file (defaults to project folder)
const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), "greenwashguard.db");

// Middleware
app.use(express.json());
app.use(express.static(__dirname));

// Quick sanity check endpoint
app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// SQLite connection (single-file DB for MVP)
const db = new sqlite3.Database(DB_PATH);

// Create tables + seed starter data
db.serialize(() => {
  // Core reference table
  db.run(`
    CREATE TABLE IF NOT EXISTS companies (
      ticker TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sector TEXT NOT NULL
    )
  `);

  // Raw ingested text documents (MVP = plain text)
  db.run(`
    CREATE TABLE IF NOT EXISTS documents (
      doc_id TEXT PRIMARY KEY,
      ticker TEXT NOT NULL,
      year INTEGER NOT NULL,
      doc_type TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (ticker) REFERENCES companies(ticker)
    )
  `);

  // Computed scores per company/year
  db.run(`
    CREATE TABLE IF NOT EXISTS scores (
      score_id TEXT PRIMARY KEY,
      ticker TEXT NOT NULL,
      year INTEGER NOT NULL,
      overall_score INTEGER NOT NULL,
      claims_capex_score INTEGER NOT NULL,
      disclosure_score INTEGER NOT NULL,
      controversy_score INTEGER NOT NULL,
      top_reasons TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (ticker, year),
      FOREIGN KEY (ticker) REFERENCES companies(ticker)
    )
  `);

  // Evidence snippets that explain the score
  db.run(`
    CREATE TABLE IF NOT EXISTS evidence (
      ev_id TEXT PRIMARY KEY,
      ticker TEXT NOT NULL,
      year INTEGER NOT NULL,
      category TEXT NOT NULL,
      snippet TEXT NOT NULL,
      weight REAL NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (ticker) REFERENCES companies(ticker)
    )
  `);

  // Seed starter companies once (so the UI/API has something to test with)
  db.get(`SELECT COUNT(*) AS c FROM companies`, (err, row) => {
    if (err) return;

    if (row.c === 0) {
      const stmt = db.prepare(
        `INSERT INTO companies (ticker, name, sector) VALUES (?, ?, ?)`
      );

      // Example oil & gas majors
      stmt.run("XOM", "Exxon Mobil", "Oil & Gas");
      stmt.run("CVX", "Chevron", "Oil & Gas");
      stmt.run("BP", "BP", "Oil & Gas");
      stmt.run("SHEL", "Shell", "Oil & Gas");
      stmt.run("TTE", "TotalEnergies", "Oil & Gas");

      stmt.finalize();
    }
  });
});

// Helpers

// Simple ID generator for MVP (not security-related)
function makeId(prefix) {
  return (
    prefix +
    "_" +
    Date.now().toString(36) +
    "_" +
    Math.random().toString(36).slice(2, 10)
  );
}

// Normalize text for keyword matching
function normalizeText(text) {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// Count occurrences of each keyword (simple heuristic)
function countHits(text, keywords) {
  const hits = {};
  for (const kw of keywords) {
    hits[kw] = text.split(kw).length - 1;
  }
  return hits;
}

// Pull small context windows around a keyword for "evidence"
function extractSnippets(text, keyword, maxSnippets = 3, window = 140) {
  const snippets = [];
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(escaped, "g");

  let match;
  while ((match = regex.exec(text)) !== null) {
    const start = Math.max(0, match.index - window);
    const end = Math.min(text.length, match.index + keyword.length + window);
    const snippet = text.slice(start, end).trim();
    snippets.push(snippet);

    if (snippets.length >= maxSnippets) break;
  }

  return snippets;
}

// Keep scores in a clean 0–100 range
function clampScore(x) {
  return Math.max(0, Math.min(100, Math.round(x)));
}

// Keyword sets (MVP heuristics)

const CLAIM_KEYWORDS = [
  "net zero",
  "carbon neutral",
  "paris aligned",
  "energy transition",
  "renewable",
  "low carbon",
  "decarbon",
  "scope 3",
  "sustainable"
];

const FOSSIL_EXPANSION_KEYWORDS = [
  "upstream",
  "exploration",
  "production growth",
  "new fields",
  "reserves replacement",
  "increased output",
  "drilling"
];

const TRANSITION_CAPEX_KEYWORDS = [
  "renewables capex",
  "low-carbon capex",
  "hydrogen",
  "ccs",
  "carbon capture",
  "solar",
  "wind",
  "biofuel"
];

// Disclosure checklist: missing items increase risk
const DISCLOSURE_CHECKS = [
  ["scope 1", 6],
  ["scope 2", 6],
  ["scope 3", 8],
  ["target", 4],
  ["board", 3],
  ["climate risk", 3]
];

const CONTROVERSY_KEYWORDS = ["lawsuit", "investigation", "fine", "spill", "violation"];

// Scoring

// Heuristic: claims + fossil expansion increases risk; transition spend language offsets a bit
function computeClaimsCapexScore(text) {
  const claimHits = countHits(text, CLAIM_KEYWORDS);
  const fossilHits = countHits(text, FOSSIL_EXPANSION_KEYWORDS);
  const transHits = countHits(text, TRANSITION_CAPEX_KEYWORDS);

  const totalClaims = Object.values(claimHits).reduce((a, b) => a + b, 0);
  const totalFossil = Object.values(fossilHits).reduce((a, b) => a + b, 0);
  const totalTrans = Object.values(transHits).reduce((a, b) => a + b, 0);

  const raw = totalClaims * 4 + totalFossil * 6 - totalTrans * 5;
  const score = clampScore(50 + raw);

  const reasons = [];

  if (totalClaims > 0) {
    reasons.push({ reason: `High transition-claim density (hits=${totalClaims})`, weight: 0.45 });
  }
  if (totalFossil > 0) {
    reasons.push({ reason: `Fossil expansion language present (hits=${totalFossil})`, weight: 0.40 });
  }
  if (totalTrans === 0 && totalClaims > 0) {
    reasons.push({ reason: "Claims found but little/no transition-investment language detected", weight: 0.25 });
  }

  return { score, reasons };
}

// Disclosure score = "missing disclosure risk"
function computeDisclosureScore(text) {
  const possible = DISCLOSURE_CHECKS.reduce((sum, [, pts]) => sum + pts, 0);
  let earned = 0;

  for (const [kw, pts] of DISCLOSURE_CHECKS) {
    if (text.includes(kw)) earned += pts;
  }

  const completeness = possible > 0 ? earned / possible : 0;
  const score = clampScore((1 - completeness) * 100);

  const reasons = [];

  if (!text.includes("scope 3")) {
    reasons.push({ reason: "Scope 3 not clearly disclosed in provided documents", weight: 0.45 });
  }
  if (!text.includes("target")) {
    reasons.push({ reason: "Climate targets not clearly stated in provided documents", weight: 0.25 });
  }
  if (!text.includes("board")) {
    reasons.push({ reason: "Board/governance oversight not clearly described", weight: 0.15 });
  }

  return { score, reasons };
}

// Controversy score (very basic keyword signal for MVP)
function computeControversyScore(text) {
  const hits = countHits(text, CONTROVERSY_KEYWORDS);
  const total = Object.values(hits).reduce((a, b) => a + b, 0);

  const score = clampScore(Math.min(100, total * 20));

  const reasons = [];
  if (total > 0) {
    reasons.push({ reason: `Controversy-related language detected (hits=${total})`, weight: 0.15 });
  }

  return { score, reasons };
}

// Weighted blend (tweak weights later if needed)
function computeOverallScore(a, b, c) {
  return clampScore(0.55 * a + 0.30 * b + 0.15 * c);
}

// API

// Search companies by ticker/name substring
app.get("/v1/company/lookup", (req, res) => {
  const q = (req.query.q || "").toString().trim().toLowerCase();

  db.all(
    `
    SELECT ticker, name, sector
    FROM companies
    WHERE lower(ticker) LIKE ? OR lower(name) LIKE ?
    LIMIT 20
    `,
    [`%${q}%`, `%${q}%`],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "DB error" });
      res.json({ results: rows });
    }
  );
});

// Save a document to the DB (plain text MVP)
app.post("/v1/ingest", (req, res) => {
  const ticker = (req.body.ticker || "").toString().toUpperCase();
  const year = Number(req.body.year);
  const docType = (req.body.doc_type || "").toString();
  const content = (req.body.content || "").toString();

  if (!ticker || !year || !docType || content.length < 50) {
    return res.status(400).json({ error: "Invalid input (ticker, year, doc_type, content>=50 required)" });
  }

  db.get(`SELECT ticker FROM companies WHERE ticker = ?`, [ticker], (err, row) => {
    if (err) return res.status(500).json({ error: "DB error" });
    if (!row) return res.status(404).json({ error: "Company not found (seeded: XOM, CVX, BP, SHEL, TTE)" });

    const docId = makeId("doc");
    const createdAt = new Date().toISOString();

    db.run(
      `
      INSERT INTO documents (doc_id, ticker, year, doc_type, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      `,
      [docId, ticker, year, docType, content, createdAt],
      (insertErr) => {
        if (insertErr) return res.status(500).json({ error: "Failed to insert document" });
        res.json({ status: "ok", doc_id: docId });
      }
    );
  });
});

// Compute + store a score for a company/year
app.post("/v1/score", (req, res) => {
  const ticker = (req.body.ticker || "").toString().toUpperCase();
  const year = Number(req.body.year);

  if (!ticker || !year) {
    return res.status(400).json({ error: "Invalid input (ticker and year required)" });
  }

  db.get(`SELECT * FROM companies WHERE ticker = ?`, [ticker], (err, company) => {
    if (err) return res.status(500).json({ error: "DB error" });
    if (!company) return res.status(404).json({ error: "Company not found" });

    db.all(
      `SELECT content FROM documents WHERE ticker = ? AND year = ?`,
      [ticker, year],
      (err2, docs) => {
        if (err2) return res.status(500).json({ error: "DB error" });
        if (!docs || docs.length === 0) {
          return res.status(400).json({ error: "No documents ingested for this ticker/year" });
        }

        const combined = normalizeText(docs.map((d) => d.content).join(" "));

        const A = computeClaimsCapexScore(combined);
        const B = computeDisclosureScore(combined);
        const C = computeControversyScore(combined);

        const overall = computeOverallScore(A.score, B.score, C.score);

        // Consolidate the top explanations (for UI)
        const allReasons = [...A.reasons, ...B.reasons, ...C.reasons].sort(
          (r1, r2) => (r2.weight || 0) - (r1.weight || 0)
        );
        const topReasons = allReasons.slice(0, 5);

        // Evidence snippets stored for transparency/debugging
        const evidence = [];

        for (const kw of CLAIM_KEYWORDS) {
          if (combined.includes(kw)) {
            for (const snip of extractSnippets(combined, kw, 2, 140)) {
              evidence.push({ category: "claims", snippet: snip, weight: 0.10 });
            }
          }
        }

        for (const kw of FOSSIL_EXPANSION_KEYWORDS) {
          if (combined.includes(kw)) {
            for (const snip of extractSnippets(combined, kw, 2, 140)) {
              evidence.push({ category: "fossil_expansion", snippet: snip, weight: 0.12 });
            }
          }
        }

        for (const [kw] of DISCLOSURE_CHECKS) {
          if (!combined.includes(kw)) {
            evidence.push({
              category: "missing_disclosure",
              snippet: `Keyword '${kw}' not found in ingested documents for ${ticker} ${year}.`,
              weight: 0.08
            });
          }
        }

        const scoreId = makeId("score");
        const createdAt = new Date().toISOString();
        const topReasonsJson = JSON.stringify(topReasons);

        // Simple "replace existing" approach for MVP
        db.serialize(() => {
          db.run(`DELETE FROM scores WHERE ticker = ? AND year = ?`, [ticker, year]);
          db.run(`DELETE FROM evidence WHERE ticker = ? AND year = ?`, [ticker, year]);

          db.run(
            `
            INSERT INTO scores
              (score_id, ticker, year, overall_score, claims_capex_score, disclosure_score, controversy_score, top_reasons, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `,
            [
              scoreId,
              ticker,
              year,
              overall,
              A.score,
              B.score,
              C.score,
              topReasonsJson,
              createdAt
            ]
          );

          const evStmt = db.prepare(`
            INSERT INTO evidence (ev_id, ticker, year, category, snippet, weight, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `);

          for (let i = 0; i < Math.min(80, evidence.length); i++) {
            const ev = evidence[i];
            const evId = makeId("ev");
            evStmt.run(evId, ticker, year, ev.category, ev.snippet, ev.weight, createdAt);
          }

          evStmt.finalize();

          res.json({
            ticker,
            year,
            overall_score: overall,
            subscores: {
              claims_capex: A.score,
              disclosure_completeness: B.score,
              controversy_signal: C.score
            },
            top_reasons: topReasons
          });
        });
      }
    );
  });
});

// Fetch the stored score for a company/year
app.get("/v1/score/:ticker/:year", (req, res) => {
  const ticker = (req.params.ticker || "").toString().toUpperCase();
  const year = Number(req.params.year);

  db.get(`SELECT * FROM scores WHERE ticker = ? AND year = ?`, [ticker, year], (err, row) => {
    if (err) return res.status(500).json({ error: "DB error" });
    if (!row) return res.status(404).json({ error: "Score not found. Run POST /v1/score first." });

    const topReasons = JSON.parse(row.top_reasons || "[]");

    res.json({
      ticker,
      year,
      overall_score: row.overall_score,
      subscores: {
        claims_capex: row.claims_capex_score,
        disclosure_completeness: row.disclosure_score,
        controversy_signal: row.controversy_score
      },
      top_reasons: topReasons
    });
  });
});

// Fetch evidence snippets for a company/year (used for debugging / UI detail)
app.get("/v1/evidence/:ticker/:year", (req, res) => {
  const ticker = (req.params.ticker || "").toString().toUpperCase();
  const year = Number(req.params.year);

  db.all(
    `
    SELECT category, snippet, weight, created_at
    FROM evidence
    WHERE ticker = ? AND year = ?
    ORDER BY weight DESC, created_at DESC
    `,
    [ticker, year],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "DB error" });
      res.json({ ticker, year, evidence: rows });
    }
  );
});

// Serve the frontend
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// Start server (bind to 0.0.0.0 for cloud hosting compatibility)
app.listen(PORT, "0.0.0.0", () => {
  console.log(`GreenwashGuard running on port ${PORT}`);
});
