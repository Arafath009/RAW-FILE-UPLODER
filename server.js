require("dotenv").config();

const express = require("express");
const multer = require("multer");
const rateLimit = require("express-rate-limit");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_USERNAME = process.env.GITHUB_USERNAME || "Arafath009";

if (!GITHUB_TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 }
});

app.set("trust proxy", 1);
app.use(express.static(path.join(__dirname, "public")));

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many upload attempts. Try again later." }
});

function validSegment(value) {
  return typeof value === "string" &&
    /^[A-Za-z0-9_.-]{1,100}$/.test(value) &&
    value !== "." && value !== "..";
}

app.get("/api/config", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ username: GITHUB_USERNAME });
});

app.post("/api/upload", limiter, upload.single("file"), async (req, res) => {
  try {
    const { repo, branch = "main" } = req.body || {};
    const file = req.file;

    if (!file) return res.status(400).json({ error: "Please select a file." });
    if (!validSegment(GITHUB_USERNAME) || !validSegment(repo) || !validSegment(branch)) {
      return res.status(400).json({ error: "Invalid repository name or branch." });
    }

    // Optional allowlist. Set ALLOWED_REPOSITORIES=repo-one,repo-two in Render
    // to limit uploads to named repositories.
    const allowed = (process.env.ALLOWED_REPOSITORIES || "")
      .split(",").map(x => x.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(repo)) {
      return res.status(403).json({ error: "This repository is not on the upload allowlist." });
    }

    const filename = path.basename(file.originalname).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!filename || filename === "." || filename === ".." || filename.includes("/")) {
      return res.status(400).json({ error: "Invalid file name." });
    }

    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(GITHUB_USERNAME)}/${encodeURIComponent(repo)}/contents/${encodeURIComponent(filename)}`;
    const githubResponse = await fetch(apiUrl, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${GITHUB_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "GitHub-Raw-Uploader-Pro"
      },
      body: JSON.stringify({
        message: `Upload ${filename} via GitHub Raw Uploader`,
        content: file.buffer.toString("base64"),
        branch
      })
    });

    const result = await githubResponse.json().catch(() => ({}));
    if (!githubResponse.ok) {
      const message = result.message || `GitHub API returned ${githubResponse.status}.`;
      return res.status(githubResponse.status === 401 || githubResponse.status === 403 ? 403 : 400)
        .json({ error: message });
    }

    const rawUrl = `https://raw.githubusercontent.com/${GITHUB_USERNAME}/${repo}/${branch}/${encodeURIComponent(filename)}`;
    return res.json({
      ok: true,
      message: "File uploaded successfully.",
      fileName: filename,
      path: filename,
      rawUrl,
      commitUrl: result.commit && result.commit.html_url ? result.commit.html_url : null
    });
  } catch (error) {
    console.error("Upload error:", error);
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "File is too large. Maximum size is 25 MB." });
    }
    return res.status(500).json({ error: "Server error while uploading. Check Render logs." });
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "File is too large. Maximum size is 25 MB." });
  }
  console.error(err);
  res.status(400).json({ error: "Could not process the uploaded file." });
});

app.listen(PORT, () => console.log(`Uploader running on port ${PORT}`));
