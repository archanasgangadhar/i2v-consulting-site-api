
if (process.env.NODE_ENV !== "production") {
  require("dotenv").config();
}
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const { BlobServiceClient } = require("@azure/storage-blob");
const sql = require("mssql");

const app = express();

app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true }));
const allowedOrigins = [
  "http://localhost:5173",
  "https://prismatic-puppy-39f3cf.netlify.app",
];

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        console.warn("Blocked by CORS:", origin);
        callback(new Error("Not allowed by CORS"));
      }
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

 // <-- important for preflight
app.options(/.*/, cors());

// ======================================================
//  SQL CONFIG (Persistent Pool)
// ======================================================
const sqlConfig = {
  user: process.env.AZURE_SQL_USER,
  password: process.env.AZURE_SQL_PASSWORD,
  server: process.env.AZURE_SQL_SERVER,
  database: process.env.AZURE_SQL_DB,
  pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
  options: { encrypt: true, trustServerCertificate: false },
};

let sqlPool;
async function getPool() {
  if (!sqlPool) sqlPool = await sql.connect(sqlConfig);
  return sqlPool;
}

// ======================================================
//  BLOB STORAGE CONFIG
// ======================================================
const blobServiceClient = BlobServiceClient.fromConnectionString(
  process.env.AZURE_STORAGE_CONNECTION_STRING
);

const containerClient = blobServiceClient.getContainerClient(
  process.env.AZURE_BLOB_CONTAINER
);

// Ensure container exists
(async () => {
  try {
    await containerClient.createIfNotExists();
    console.log("Blob container ready:", process.env.AZURE_BLOB_CONTAINER);
  } catch (err) {
    console.error("Blob container error:", err.message);
  }
})();

// ======================================================
//  MULTER FILE UPLOAD (VIDEO BUFFER)
// ======================================================
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 150 * 1024 * 1024 }, // 150 MB limit
});

// ======================================================
//  HEALTH CHECK
// ======================================================
app.get("/", (req, res) => {
  res.send("I2V API is running.");
});

// ======================================================
// 1️⃣ SAVE ASSESSMENT API
// ======================================================
app.post("/api/assessment", async (req, res) => {
  try {
    const {
      name,
      company,
      email,
      phone,
      message,
      people_score,
      process_score,
      product_score,
      answers,
    } = req.body;

    const answersJson = JSON.stringify(answers || {});

    const pool = await getPool();
    await pool
      .request()
      .input("Name", sql.NVarChar(200), name)
      .input("Company", sql.NVarChar(200), company)
      .input("Email", sql.NVarChar(200), email)
      .input("Phone", sql.NVarChar(50), phone)
      .input("Message", sql.NVarChar(sql.MAX), message)
      .input("PeopleScore", sql.Float, people_score)
      .input("ProcessScore", sql.Float, process_score)
      .input("ProductScore", sql.Float, product_score)
      .input("AnswersJson", sql.NVarChar(sql.MAX), answersJson)
      .query(`
        INSERT INTO AssessmentResults
        (Name, Company, Email, Phone, Message, PeopleScore, ProcessScore, ProductScore, AnswersJson)
        VALUES (@Name, @Company, @Email, @Phone, @Message, @PeopleScore, @ProcessScore, @ProductScore, @AnswersJson)
      `);

    res.json({ success: true });
  } catch (err) {
    console.error("Assessment error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ======================================================
// 2️⃣ SINGLE ENDPOINT: UPLOAD VIDEO + SAVE INTERVIEW
// ======================================================
app.post("/api/interview", upload.single("video"), async (req, res) => {
  console.log("Incoming interview payload:", req.body);

  try {
    // ----------------------------------------
    // Extract metadata fields
    // ----------------------------------------
    const {
      candidateName,
      position,
      email,
      deviceInfo,
      ipAddress,
      transcript,
      aiSummary,
      metadata,
    } = req.body;

    const metadataJson = JSON.stringify(metadata || {});
    let videoUrl = null;

    // ----------------------------------------
    // Upload video if provided
    // ----------------------------------------
    if (req.file) {
      const file = req.file;
      const safeName = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");

      const blobName = `interview_${Date.now()}_${safeName}`;
      const blockBlob = containerClient.getBlockBlobClient(blobName);

      await blockBlob.uploadData(file.buffer, {
        blobHTTPHeaders: { blobContentType: file.mimetype },
      });

      videoUrl = blockBlob.url;
    }

    // ----------------------------------------
    // Insert into SQL
    // ----------------------------------------
    const pool = await getPool();
    const result = await pool
      .request()
      .input("CandidateName", sql.NVarChar(200), candidateName)
      .input("Position", sql.NVarChar(200), position)
      .input("Email", sql.NVarChar(200), email)
      .input("DeviceInfo", sql.NVarChar(sql.MAX), deviceInfo)
      .input("IpAddress", sql.NVarChar(100), ipAddress)
      .input("VideoUrl", sql.NVarChar(1000), videoUrl)
      .input("Transcript", sql.NVarChar(sql.MAX), transcript)
      .input("AiSummary", sql.NVarChar(sql.MAX), aiSummary)
      .input("MetadataJson", sql.NVarChar(sql.MAX), metadataJson)
      .query(`
        INSERT INTO InterviewResults
        (CandidateName, Position, Email, DeviceInfo, IpAddress, VideoUrl, Transcript, AiSummary, MetadataJson)
        VALUES (@CandidateName, @Position, @Email, @DeviceInfo, @IpAddress, @VideoUrl, @Transcript, @AiSummary, @MetadataJson);

        SELECT SCOPE_IDENTITY() AS InterviewId;
      `);

    const interviewId = result.recordset[0].InterviewId;

    // ----------------------------------------
    // Response
    // ----------------------------------------
    res.json({
      success: true,
      interviewId,
      videoUrl,
      message: "Interview saved successfully",
    });
  } catch (err) {
    console.error("Interview error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ======================================================
//  START SERVER
// ======================================================
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log("API running on port", PORT));
