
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
  "Authorization": `Bearer ${GITHUB_TOKEN}`,
  "Accept": "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "GitHub-Raw-Uploader-Pro"
};

function encodePath(value) {
  return value.split("/").map(encodeURIComponent).join("/");
}

app.get("/api/config", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ username: GITHUB_USERNAME });
});

app.post("/api/upload", limiter, upload.single("file"), async (req, res) => {
  try {
    const { repo, branch = "main" } = req.body || {};
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: "Please select a file." });
    }

    if (!validSegment(GITHUB_USERNAME) ||
        !validSegment(repo) ||
        !validSegment(branch)) {
      return res.status(400).json({
        error: "Invalid repository name or branch."
      });
    }

    const allowed = (process.env.ALLOWED_REPOSITORIES || "")
      .split(",").map(x => x.trim()).filter(Boolean);

    if (allowed.length && !allowed.includes(repo)) {
      return res.status(403).json({
        error: "This repository is not on the upload allowlist."
      });
    }

    const filename = path.basename(file.originalname)
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim();

    if (!filename || filename === "." || filename === ".." ||
        filename.includes("/")) {
      return res.status(400).json({ error: "Invalid file name." });
    }

    const owner = encodeURIComponent(GITHUB_USERNAME);
    const repository = encodeURIComponent(repo);
    const encodedBranch = encodeURIComponent(branch);

    const baseUrl =
      `https://api.github.com/repos/${owner}/${repository}/contents/`;

    // Check whether the filename already exists in repository root.
    const rootCheck = await fetch(
      baseUrl + encodeURIComponent(filename) +
      `?ref=${encodedBranch}`,
      { headers }
    );

    if (!rootCheck.ok && rootCheck.status !== 404) {
      const data = await rootCheck.json().catch(() => ({}));
      return res.status(rootCheck.status).json({
        error: data.message || "Could not check existing file."
      });
    }

    let uploadPath = filename;

    // If duplicate exists, create a new random folder.
    if (rootCheck.status === 200) {
      let found = false;

      for (let i = 0; i < 10; i++) {
        const randomFolder =
          "upload_" + crypto.randomBytes(6).toString("hex");

        const candidate = `${randomFolder}/${filename}`;

        const check = await fetch(
          baseUrl + encodePath(candidate) +
          `?ref=${encodedBranch}`,
          { headers }
        );

        if (check.status === 404) {
          uploadPath = candidate;
          found = true;
          break;
        }

        if (!check.ok) {
          const data = await check.json().catch(() => ({}));
          return res.status(check.status).json({
            error: data.message || "Could not check upload folder."
          });
        }
      }

      if (!found) {
        return res.status(500).json({
          error: "Could not create a unique folder. Try again."
        });
      }
    }

    // Upload the file to GitHub.
    const githubResponse = await fetch(
      baseUrl + encodePath(uploadPath),
      {
        method: "PUT",
        headers: {
          ...headers,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          message: `Upload ${uploadPath} via GitHub Raw Uploader`,
          content: file.buffer.toString("base64"),
          branch
        })
      }
    );

    const result = await githubResponse.json().catch(() => ({}));

    if (!githubResponse.ok) {
      return res.status(githubResponse.status).json({
        error: result.message || "GitHub upload failed."
      });
    }

    const rawUrl =
      `https://raw.githubusercontent.com/${GITHUB_USERNAME}/${repo}/${encodedBranch}/${encodePath(uploadPath)}`;

    return res.json({
      ok: true,
      message: uploadPath === filename
        ? "File uploaded successfully."
        : "Duplicate detected. Uploaded into a new random folder.",
      fileName: filename,
      path: uploadPath,
      rawUrl,
      commitUrl: result.commit?.html_url || null
    });

  } catch (error) {
    console.error("Upload error:", error);

    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        error: "File is too large. Maximum size is 25 MB."
      });
    }

    return res.status(500).json({
      error: "Server error while uploading. Check Render logs."
    });
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);

  if (err instanceof multer.MulterError &&
      err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      error: "File is too large. Maximum size is 25 MB."
    });
  }

  res.status(400).json({
    error: "Could not process the uploaded file."
  });
});

app.listen(PORT, () => {
  console.log(`Uploader running on port ${PORT}`);
});
