import dotenv from "dotenv";
import express from "express";
import path from "path";
import fs from "fs";
import { MongoClient, Db } from "mongodb";
import { createServer as createViteServer } from "vite";

dotenv.config();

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

// Connect to MongoDB lazily or gracefully on startup
async function connectToMongoDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.log("⚠️  MONGODB_URI environment variable is not defined.");
    console.log("ℹ️  Falling back to local file state storage (state-sandbox.json) for AI Studio / dev environment.");
    return null;
  }

  try {
    console.log(`🔌 Attempting to connect to MongoDB: ${uri.replace(/:([^:@]+)@/, ":****@")}`);
    mongoClient = new MongoClient(uri, {
      connectTimeoutMS: 5000,
      serverSelectionTimeoutMS: 5000,
    });
    await mongoClient.connect();
    db = mongoClient.db();
    console.log("✅ Successfully connected to MongoDB database!");

    // Auto-seed if database is empty (check accounts count representing user tables)
    try {
      const accountsCount = await db.collection("accounts").countDocuments();
      if (accountsCount === 0) {
        console.log("🌱 Collections are empty. Seeding default tables/collections to MongoDB...");
        const { getSystemState } = await import("./src/utils/db");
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
  } catch (error) {
    console.error("❌ Failed to connect to MongoDB:", error);
    console.log("ℹ️  Falling back to local file storage (state-sandbox.json) as a recovery mechanism.");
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
        return res.json({ success: true, source: "mongodb", state });
      }
    }

    // Fallback: load from state-sandbox.json if it exists
    if (fs.existsSync(SANDBOX_STATE_FILE)) {
      try {
        const fileData = fs.readFileSync(SANDBOX_STATE_FILE, "utf-8");
        const parsed = JSON.parse(fileData);
        return res.json({ success: true, source: "file", state: parsed });
      } catch (err) {
        console.error("Error reading fallback sandbox file:", err);
      }
    }

    // If no state found anywhere, return success but with state null so client can seed its default state
    return res.json({ success: true, source: "none", state: null });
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
      return res.json({ success: true, savedTo: "mongodb_collections" });
    }

    // Fallback: save to local state-sandbox.json
    fs.writeFileSync(SANDBOX_STATE_FILE, JSON.stringify(newState, null, 2), "utf-8");
    return res.json({ success: true, savedTo: "file", warning: "MongoDB not connected. Saved to state-sandbox.json locally." });
  } catch (error: any) {
    console.error("POST /api/state error:", error);
    res.status(500).json({ success: false, error: error.message || "Internal server error" });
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

setupViteOrStatic();
