import dotenv from "dotenv";
import express from "express";
import path from "path";
import fs from "fs";
import { MongoClient, Db } from "mongodb";
import { createServer as createViteServer } from "vite";
import { getSystemState } from "./src/utils/db";

dotenv.config({ override: true });

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

// MongoDB connection variables
let mongoClient: MongoClient | null = null;
let db: Db | null = null;

// Local JSON file path for development fallback when MongoDB is not connected
const SANDBOX_STATE_FILE = path.join(process.cwd(), "state-sandbox.json");

// Save state to separate MongoDB collections helper
async function saveToMongoCollections(database: Db, state: any) {
  // Save config
  if (state.config) {
    await database.collection("config").replaceOne(
      { _id: "aggregator_config" as any },
      { ...state.config, updatedAt: new Date().toISOString() },
      { upsert: true }
    );
  }

  // Helper to replace all records in an array collection
  const syncCollection = async (collectionName: string, items: any[]) => {
    await database.collection(collectionName).deleteMany({});
    if (items && items.length > 0) {
      // Strip any existing _id to avoid duplicate key or formatting issues
      const sanitizedItems = items.map(({ _id, ...rest }) => rest);
      await database.collection(collectionName).insertMany(sanitizedItems);
    }
  };

  await Promise.all([
    syncCollection("accounts", state.accounts || []),
    syncCollection("providers", state.providers || []),
    syncCollection("transactions", state.transactions || []),
    syncCollection("bets", state.bets || []),
    syncCollection("cash_requests", state.cashRequests || []),
    syncCollection("agent_point_requests", state.agentPointRequests || []),
  ]);
}

// Load state from separate MongoDB collections helper
async function loadFromMongoCollections(database: Db) {
  const [
    accounts,
    providers,
    configDoc,
    transactions,
    bets,
    cashRequests,
    agentPointRequests,
  ] = await Promise.all([
    database.collection("accounts").find().toArray(),
    database.collection("providers").find().toArray(),
    database.collection("config").findOne({ _id: "aggregator_config" as any }),
    database.collection("transactions").find().toArray(),
    database.collection("bets").find().toArray(),
    database.collection("cash_requests").find().toArray(),
    database.collection("agent_point_requests").find().toArray(),
  ]);

  // Strip MongoDB's automatic _id property before sending it to the client
  const stripId = (arr: any[]) => arr.map(({ _id, ...rest }) => rest);

  return {
    accounts: stripId(accounts),
    providers: stripId(providers),
    config: configDoc ? {
      apiKey: configDoc.apiKey,
      apiEndpoint: configDoc.apiEndpoint,
      secureWebhook: configDoc.secureWebhook,
      seamlessWalletEnabled: configDoc.seamlessWalletEnabled,
      platformCommissionFee: configDoc.platformCommissionFee,
    } : null,
    transactions: stripId(transactions),
    bets: stripId(bets),
    cashRequests: stripId(cashRequests),
    agentPointRequests: stripId(agentPointRequests),
  };
}

// Track connection errors to return to client for troubleshooting
let mongoConnectionError: string | null = null;

// Connect to MongoDB lazily or gracefully on startup
async function connectToMongoDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    mongoConnectionError = "MONGODB_URI environment variable is not defined.";
    console.log("⚠️  MONGODB_URI environment variable is not defined.");
    console.log("ℹ️  Falling back to local file state storage (state-sandbox.json) for AI Studio / dev environment.");
    return null;
  }

  // Reuse existing connection if healthy
  if (db && mongoClient) {
    try {
      await db.command({ ping: 1 });
      mongoConnectionError = null;
      return db;
    } catch (pingError) {
      console.log("⚠️ Existing MongoDB connection ping failed, attempting reconnect...");
      db = null;
      mongoClient = null;
    }
  }

  try {
    console.log(`🔌 Attempting to connect to MongoDB: ${uri.replace(/:([^:@]+)@/, ":****@")}`);
    mongoClient = new MongoClient(uri, {
      connectTimeoutMS: 5000,
      serverSelectionTimeoutMS: 5000,
    });
    await mongoClient.connect();
    db = mongoClient.db();
    mongoConnectionError = null;
    console.log("✅ Successfully connected to MongoDB database!");

    // Auto-seed if database is empty (check accounts count representing user tables)
    try {
      const accountsCount = await db.collection("accounts").countDocuments();
      if (accountsCount === 0) {
        console.log("🌱 Collections are empty. Seeding default tables/collections to MongoDB...");
        const defaultState = getSystemState();
        await saveToMongoCollections(db, defaultState);
        console.log("🌱 Successfully seeded all MongoDB tables/collections!");
      } else {
        console.log("ℹ️ MongoDB database already has system state data in its collections.");
      }
    } catch (seedErr) {
      console.error("⚠️ Failed to auto-seed MongoDB collections on startup:", seedErr);
    }

    return db;
  } catch (error: any) {
    mongoConnectionError = error instanceof Error ? error.message : String(error);
    console.error("❌ Failed to connect to MongoDB:", error);
    console.log("ℹ️  Falling back to local file storage (state-sandbox.json) as a recovery mechanism.");
    db = null;
    mongoClient = null;
    return null;
  }
}

// Initialise MongoDB connection
connectToMongoDB();

// API endpoint to retrieve system state
app.get("/api/state", async (req, res) => {
  try {
    if (!db) {
      // Lazy attempt to reconnect if MONGODB_URI is specified but was not available earlier
      if (process.env.MONGODB_URI) {
        await connectToMongoDB();
      }
    }

    if (db) {
      const state = await loadFromMongoCollections(db);
      // Double check that we actually got accounts. If somehow collections are empty, we return null so frontend can initialize.
      if (state.accounts && state.accounts.length > 0) {
        return res.json({ success: true, source: "mongodb", state, dbConnected: true });
      }
    }

    // Fallback: load from state-sandbox.json if it exists, or generate default state
    let fallbackState: any = null;
    if (fs.existsSync(SANDBOX_STATE_FILE)) {
      try {
        const fileData = fs.readFileSync(SANDBOX_STATE_FILE, "utf-8");
        fallbackState = JSON.parse(fileData);
      } catch (err) {
        console.error("Error reading fallback sandbox file:", err);
      }
    }
    if (!fallbackState) {
      fallbackState = getSystemState();
    }

    return res.json({ 
      success: true, 
      source: "file", 
      state: fallbackState, 
      dbConnected: false, 
      dbError: mongoConnectionError || "MongoDB connection is not active or MONGODB_URI is missing."
    });
  } catch (error: any) {
    console.error("GET /api/state error:", error);
    res.status(500).json({ success: false, error: error.message || "Internal server error" });
  }
});

// API endpoint to persist system state
app.post("/api/state", async (req, res) => {
  try {
    const newState = req.body;
    if (!newState || typeof newState !== "object") {
      return res.status(400).json({ success: false, error: "Invalid state object received." });
    }

    if (!db) {
      if (process.env.MONGODB_URI) {
        await connectToMongoDB();
      }
    }

    if (db) {
      await saveToMongoCollections(db, newState);
      return res.json({ success: true, savedTo: "mongodb_collections", dbConnected: true });
    }

    // Fallback: save to local state-sandbox.json
    try {
      fs.writeFileSync(SANDBOX_STATE_FILE, JSON.stringify(newState, null, 2), "utf-8");
      return res.json({ 
        success: true, 
        savedTo: "file", 
        warning: "MongoDB not connected. Saved to state-sandbox.json locally.",
        dbConnected: false,
        dbError: mongoConnectionError
      });
    } catch (writeErr: any) {
      console.error("Failed to write to local state-sandbox.json fallback file:", writeErr);
      return res.status(500).json({
        success: false,
        savedTo: "failed_write_error",
        dbConnected: false,
        dbError: `MongoDB offline and failed to save to local sandbox file: ${writeErr.message}`
      });
    }
  } catch (error: any) {
    console.error("POST /api/state error:", error);
    res.status(500).json({ success: false, error: error.message || "Internal server error" });
  }
});

// API endpoint to check DB connection status explicitly
app.get("/api/db-status", async (req, res) => {
  try {
    if (!db && process.env.MONGODB_URI) {
      await connectToMongoDB();
    }
    if (db) {
      return res.json({ connected: true, source: "mongodb" });
    }
    return res.json({ 
      connected: false, 
      source: process.env.MONGODB_URI ? "mongodb_failed" : "no_uri",
      error: mongoConnectionError 
    });
  } catch (err: any) {
    return res.json({ connected: false, error: err.message });
  }
});

// Vite Middleware integration for development / production serving
async function setupViteOrStatic() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`ℹ️  Environment: ${process.env.NODE_ENV || "development"}`);
  });
}

if (!process.env.VERCEL) {
  setupViteOrStatic();
}

export default app;
