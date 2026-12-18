require("dotenv").config();

const express = require("express");
const multer = require("multer");
const rateLimit = require("express-rate-limit");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || "";
const GITHUB_USERNAME = process.env.GITHUB_USERNAME || "Arafath009";
const HISTORY_FILE = ".raw-uploader-history.json";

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

const headers = {
  Authorization: `Bearer ${GITHUB_TOKEN}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "GitHub-Raw-Uploader-Pro"
};

function encodePath(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}

function repoBase(owner, repo) {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function githubJson(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

function isAllowed(repo) {
  const allowed = (process.env.ALLOWED_REPOSITORIES || "")
    .split(",").map(x => x.trim()).filter(Boolean);
  return !allowed.length || allowed.includes(repo);
}

function cleanDisplayName(value, fallback) {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  return cleaned || fallback;
}

async function readHistory(owner, repo, branch) {
  const url = `${repoBase(owner, repo)}/contents/${encodeURIComponent(HISTORY_FILE)}?ref=${encodeURIComponent(branch)}`;
  const { response, data } = await githubJson(url);
  if (response.status === 404) return { items: [], sha: null };
  if (!response.ok) throw new Error(data.message || "Could not read upload history.");
  try {
    const decoded = Buffer.from(data.content || "", "base64").toString("utf8");
    const parsed = JSON.parse(decoded);
    return { items: Array.isArray(parsed.items) ? parsed.items : [], sha: data.sha || null };
  } catch {
    throw new Error("Upload history file is invalid JSON. Please check " + HISTORY_FILE);
  }
}

async function saveHistory(owner, repo, branch, history, newItem) {
  history.items.unshift(newItem);
  // Keep the history file reasonably sized while retaining a large history.
  history.items = history.items.slice(0, 2000);

  const url = `${repoBase(owner, repo)}/contents/${encodeURIComponent(HISTORY_FILE)}`;
  const body = {
    message: `Update uploader history: ${newItem.displayName}`,
    content: Buffer.from(JSON.stringify({ items: history.items }, null, 2)).toString("base64"),
    branch
  };
  if (history.sha) body.sha = history.sha;

  const { response, data } = await githubJson(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(data.message || "Could not save upload history.");
}

app.get("/api/config", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ username: GITHUB_USERNAME });
});

// Returns saved history and also discovers older files already present in the repo.
app.get("/api/history", async (req, res) => {
  try {
    const { repo, branch = "main" } = req.query || {};
    if (!validSegment(GITHUB_USERNAME) || !validSegment(repo) || !validSegment(branch)) {
      return res.status(400).json({ error: "Enter a valid repository name and branch." });
    }
    if (!isAllowed(repo)) return res.status(403).json({ error: "This repository is not on the upload allowlist." });

    const saved = await readHistory(GITHUB_USERNAME, repo, branch);
    const knownPaths = new Set(saved.items.map(item => item.path));
    const base = repoBase(GITHUB_USERNAME, repo);
    const { response: branchResponse, data: branchData } =
      await githubJson(`${base}/branches/${encodeURIComponent(branch)}`);

    if (!branchResponse.ok) {
      return res.status(branchResponse.status).json({ error: branchData.message || "Could not read branch." });
    }

    const treeSha = branchData.commit && branchData.commit.commit && branchData.commit.commit.tree
      ? branchData.commit.commit.tree.sha : null;

    let discovered = [];
    if (treeSha) {
      const { response: treeResponse, data: treeData } =
        await githubJson(`${base}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`);
      if (treeResponse.ok && Array.isArray(treeData.tree)) {
        discovered = treeData.tree
          .filter(entry => entry.type === "blob" && entry.path !== HISTORY_FILE)
          .filter(entry => !knownPaths.has(entry.path))
          .map(entry => {
            const fileName = entry.path.split("/").pop();
            return {
              displayName: fileName,
              fileName,
              path: entry.path,
              rawUrl: `https://raw.githubusercontent.com/${GITHUB_USERNAME}/${repo}/${encodeURIComponent(branch)}/${encodePath(entry.path)}`,
              createdAt: null,
              legacy: true
            };
          });
      }
    }

    const items = [...saved.items, ...discovered]
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, items });
  } catch (error) {
    console.error("History error:", error);
    return res.status(500).json({ error: error.message || "Could not load upload history." });
  }
});

app.post("/api/upload", limiter, upload.single("file"), async (req, res) => {
  try {
    const { repo, branch = "main" } = req.body || {};
    const file = req.file;

    if (!file) return res.status(400).json({ error: "Please select a file." });
    if (!validSegment(GITHUB_USERNAME) || !validSegment(repo) || !validSegment(branch)) {
      return res.status(400).json({ error: "Invalid repository name or branch." });
    }
    if (!isAllowed(repo)) {
      return res.status(403).json({ error: "This repository is not on the upload allowlist." });
    }

    const filename = path.basename(file.originalname)
      .replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!filename || filename === "." || filename === ".." || filename.includes("/")) {
      return res.status(400).json({ error: "Invalid file name." });
    }

    const displayName = cleanDisplayName(req.body.displayName, filename);
    const base = repoBase(GITHUB_USERNAME, repo);
    const encodedBranch = encodeURIComponent(branch);

    // Detect a duplicate filename anywhere in the repository, not just at root.
    const { response: branchResponse, data: branchData } =
      await githubJson(`${base}/branches/${encodedBranch}`);
    if (!branchResponse.ok) {
      return res.status(branchResponse.status).json({ error: branchData.message || "Could not read branch." });
    }

    const treeSha = branchData.commit && branchData.commit.commit && branchData.commit.commit.tree
      ? branchData.commit.commit.tree.sha : null;
    let existingNames = new Set();

    if (treeSha) {
      const { response: treeResponse, data: treeData } =
        await githubJson(`${base}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`);
      if (!treeResponse.ok) {
        return res.status(treeResponse.status).json({ error: treeData.message || "Could not inspect repository files." });
      }
      existingNames = new Set((treeData.tree || [])
        .filter(entry => entry.type === "blob")
        .map(entry => entry.path));
    }

    let uploadPath = filename;
    const existingBasenames = new Set(
      Array.from(existingNames).map(filePath => filePath.split("/").pop())
    );
    if (existingBasenames.has(filename)) {
      let found = false;
      for (let i = 0; i < 10; i++) {
        const folder = "upload_" + crypto.randomBytes(6).toString("hex");
        const candidate = `${folder}/${filename}`;
        if (!treeDataPathExists(existingNames, candidate)) {
          uploadPath = candidate;
          found = true;
          break;
        }
      }
      if (!found) return res.status(500).json({ error: "Could not create a unique folder. Try again." });
    }

    const uploadUrl = `${base}/contents/${encodePath(uploadPath)}`;
    const { response: githubResponse, data: result } = await githubJson(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: `Upload ${uploadPath} via GitHub Raw Uploader`,
        content: file.buffer.toString("base64"),
        branch
      })
    });

    if (!githubResponse.ok) {
      return res.status(githubResponse.status).json({ error: result.message || "GitHub upload failed." });
    }

    const rawUrl = `https://raw.githubusercontent.com/${GITHUB_USERNAME}/${repo}/${encodedBranch}/${encodePath(uploadPath)}`;
    const historyItem = {
      id: crypto.randomUUID(),
      displayName,
      fileName: filename,
      path: uploadPath,
      rawUrl,
      branch,
      createdAt: new Date().toISOString()
    };

    let historySaved = true;
    try {
      const history = await readHistory(GITHUB_USERNAME, repo, branch);
      await saveHistory(GITHUB_USERNAME, repo, branch, history, historyItem);
    } catch (historyError) {
      historySaved = false;
      console.error("History save error:", historyError);
    }

    return res.json({
      ok: true,
      message: uploadPath === filename ? "File uploaded successfully." : "Duplicate detected. Uploaded into a new random folder.",
      fileName: filename,
      displayName,
      path: uploadPath,
      rawUrl,
      historySaved,
      historyWarning: historySaved ? null : "File uploaded, but history could not be saved. Check token permissions and Render logs.",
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

function treeDataPathExists(existingNames, candidate) {
  return existingNames.has(candidate);
}

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ error: "File is too large. Maximum size is 25 MB." });
  }
  res.status(400).json({ error: "Could not process the uploaded file." });
});

app.listen(PORT, () => console.log(`Uploader running on port ${PORT}`));
