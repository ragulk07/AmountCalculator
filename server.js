const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const APP_PIN = (process.env.APP_PIN || "").trim();
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
const LOCAL_DATA_PATH = path.join(__dirname, "data.local.json");

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

let initPromise = null;
function ensureInitialized() {
  if (!initPromise) {
    initPromise = initStorage().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

app.use("/api", async (req, res, next) => {
  try {
    await ensureInitialized();
    next();
  } catch (err) {
    console.error("Storage initialization failed:", err);
    res.status(500).json({ error: "Database initialization failed." });
  }
});

// --- Storage Abstraction (PostgreSQL in production, local JSON fallback for dev) ---
let pool = null;

function createId() {
  return Date.now() + "-" + crypto.randomBytes(4).toString("hex");
}

function readLocalData() {
  try {
    if (fs.existsSync(LOCAL_DATA_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_DATA_PATH, "utf8"));
      if (parsed && Array.isArray(parsed.persons)) return parsed;
    }
  } catch (err) {
    console.error("Failed to read local data:", err.message);
  }
  return { persons: [] };
}

function writeLocalData(data) {
  fs.writeFileSync(LOCAL_DATA_PATH, JSON.stringify(data, null, 2), "utf8");
}

async function initStorage() {
  if (!DATABASE_URL) {
    console.warn(
      "[WARN] DATABASE_URL is not set. Using local file storage (data.local.json). " +
        "On Render, set DATABASE_URL to a PostgreSQL connection string for persistent storage."
    );
    return;
  }

  const isLocalHost =
    DATABASE_URL.includes("localhost") || DATABASE_URL.includes("127.0.0.1");

  pool = new Pool({
    connectionString: DATABASE_URL,
    max: 3,
    ssl:
      process.env.DATABASE_SSL === "false" || isLocalHost
        ? false
        : { rejectUnauthorized: false },
  });

  await pool.query(`
    CREATE TABLE IF NOT EXISTS persons (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
      amt DOUBLE PRECISION NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_person_created
    ON transactions (person_id, created_at DESC);
  `);

  console.log("[INFO] Connected to PostgreSQL and verified schema.");
}

async function getAllPersons() {
  if (!pool) {
    return readLocalData().persons;
  }

  const personsRes = await pool.query(
    "SELECT id, name, created_at FROM persons ORDER BY created_at ASC"
  );
  const txRes = await pool.query(
    "SELECT id, person_id, amt, note, created_at FROM transactions ORDER BY created_at DESC"
  );

  const txByPerson = new Map();
  for (const row of txRes.rows) {
    if (!txByPerson.has(row.person_id)) txByPerson.set(row.person_id, []);
    txByPerson.get(row.person_id).push({
      id: row.id,
      amt: Number(row.amt),
      note: row.note || "",
      date: new Date(row.created_at).toISOString(),
    });
  }

  return personsRes.rows.map((p) => ({
    id: p.id,
    name: p.name,
    tx: txByPerson.get(p.id) || [],
  }));
}

async function createPerson(name) {
  const person = { id: createId(), name, tx: [] };
  if (!pool) {
    const data = readLocalData();
    data.persons.push(person);
    writeLocalData(data);
    return person;
  }

  await pool.query("INSERT INTO persons (id, name) VALUES ($1, $2)", [
    person.id,
    person.name,
  ]);
  return person;
}

async function deletePerson(personId) {
  if (!pool) {
    const data = readLocalData();
    const before = data.persons.length;
    data.persons = data.persons.filter((p) => p.id !== personId);
    writeLocalData(data);
    return data.persons.length < before;
  }

  const res = await pool.query("DELETE FROM persons WHERE id = $1", [personId]);
  return res.rowCount > 0;
}

async function addTransaction(personId, amt, note) {
  const tx = {
    id: createId(),
    amt,
    note,
    date: new Date().toISOString(),
  };

  if (!pool) {
    const data = readLocalData();
    const person = data.persons.find((p) => p.id === personId);
    if (!person) return null;
    person.tx.unshift(tx);
    writeLocalData(data);
    return tx;
  }

  const exists = await pool.query("SELECT 1 FROM persons WHERE id = $1", [
    personId,
  ]);
  if (exists.rowCount === 0) return null;

  await pool.query(
    "INSERT INTO transactions (id, person_id, amt, note, created_at) VALUES ($1, $2, $3, $4, $5)",
    [tx.id, personId, tx.amt, tx.note, tx.date]
  );
  return tx;
}

async function deleteTransaction(txId) {
  if (!pool) {
    const data = readLocalData();
    let removed = false;
    for (const p of data.persons) {
      const before = p.tx.length;
      p.tx = p.tx.filter((t) => t.id !== txId);
      if (p.tx.length < before) removed = true;
    }
    if (removed) writeLocalData(data);
    return removed;
  }

  const res = await pool.query("DELETE FROM transactions WHERE id = $1", [txId]);
  return res.rowCount > 0;
}

async function importPersons(persons) {
  let importedCount = 0;
  for (const rawPerson of persons) {
    const name = typeof rawPerson?.name === "string" ? rawPerson.name.trim() : "";
    if (!name) continue;
    const created = await createPerson(name);
    importedCount++;

    const txList = Array.isArray(rawPerson.tx) ? rawPerson.tx : [];
    // Preserve chronological order (oldest first so newest stays at top)
    const ordered = [...txList].reverse();
    for (const t of ordered) {
      const amt = Number(t?.amt);
      if (!Number.isFinite(amt)) continue;
      const note = typeof t?.note === "string" ? t.note.trim() : "";
      const date =
        t?.date && !Number.isNaN(Date.parse(t.date))
          ? new Date(t.date).toISOString()
          : new Date().toISOString();

      if (!pool) {
        const data = readLocalData();
        const p = data.persons.find((x) => x.id === created.id);
        if (p) {
          p.tx.unshift({ id: createId(), amt, note, date });
          writeLocalData(data);
        }
      } else {
        await pool.query(
          "INSERT INTO transactions (id, person_id, amt, note, created_at) VALUES ($1, $2, $3, $4, $5)",
          [createId(), created.id, amt, note, date]
        );
      }
    }
  }
  return importedCount;
}

// --- Auth Middleware ---
function isPinValid(candidate) {
  if (!APP_PIN) return true;
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(candidate.trim());
  const b = Buffer.from(APP_PIN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requirePin(req, res, next) {
  if (!APP_PIN) return next();
  const provided = req.get("x-app-pin") || "";
  if (!isPinValid(provided)) {
    return res.status(401).json({ error: "Invalid or missing PIN." });
  }
  next();
}

// --- Routes ---
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    storage: pool ? "postgres" : "local-file",
    pinRequired: Boolean(APP_PIN),
  });
});

app.get("/api/auth/status", (req, res) => {
  res.json({ pinRequired: Boolean(APP_PIN) });
});

app.post("/api/auth/verify", (req, res) => {
  const pin = req.body?.pin || "";
  if (!isPinValid(pin)) {
    return res.status(401).json({ ok: false, error: "Incorrect PIN." });
  }
  res.json({ ok: true });
});

app.get("/api/persons", requirePin, async (req, res) => {
  try {
    const persons = await getAllPersons();
    res.json({ persons });
  } catch (err) {
    console.error("GET /api/persons error:", err);
    res.status(500).json({ error: "Failed to load data." });
  }
});

app.post("/api/persons", requirePin, async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) {
      return res.status(400).json({ error: "Enter a name." });
    }
    const person = await createPerson(name.slice(0, 100));
    res.status(201).json({ person });
  } catch (err) {
    console.error("POST /api/persons error:", err);
    res.status(500).json({ error: "Failed to add person." });
  }
});

app.delete("/api/persons/:id", requirePin, async (req, res) => {
  try {
    const deleted = await deletePerson(req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: "Person not found." });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/persons/:id error:", err);
    res.status(500).json({ error: "Failed to delete person." });
  }
});

app.post("/api/persons/:id/tx", requirePin, async (req, res) => {
  try {
    const rawAmt = Number(req.body?.amt);
    if (!Number.isFinite(rawAmt)) {
      return res.status(400).json({ error: "Enter a valid number." });
    }
    const note =
      typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) : "";
    const tx = await addTransaction(req.params.id, rawAmt, note);
    if (!tx) {
      return res.status(404).json({ error: "Person not found." });
    }
    res.status(201).json({ tx });
  } catch (err) {
    console.error("POST /api/persons/:id/tx error:", err);
    res.status(500).json({ error: "Failed to add transaction." });
  }
});

app.delete("/api/tx/:txId", requirePin, async (req, res) => {
  try {
    const deleted = await deleteTransaction(req.params.txId);
    if (!deleted) {
      return res.status(404).json({ error: "Transaction not found." });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/tx/:txId error:", err);
    res.status(500).json({ error: "Failed to delete transaction." });
  }
});

app.post("/api/import", requirePin, async (req, res) => {
  try {
    const persons = req.body?.persons;
    if (!Array.isArray(persons)) {
      return res.status(400).json({ error: "Invalid import payload." });
    }
    const imported = await importPersons(persons);
    res.json({ ok: true, imported });
  } catch (err) {
    console.error("POST /api/import error:", err);
    res.status(500).json({ error: "Failed to import data." });
  }
});

// Fallback to index.html for root
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

if (require.main === module) {
  ensureInitialized()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Amount Calculator running on port ${PORT}`);
      });
    })
    .catch((err) => {
      console.error("Failed to initialize storage:", err);
      process.exit(1);
    });
}

module.exports = app;
