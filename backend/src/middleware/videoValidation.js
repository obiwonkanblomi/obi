const MAX_DURATION_SECONDS = 300; // 5 minutes
const MAX_VIDEO_SIZE_MB = 200;

function validateVideo(req, res, next) {
  if (!req.file) return next();

  const fileSizeMB = req.file.size / (1024 * 1024);
  if (fileSizeMB > MAX_VIDEO_SIZE_MB) {
    return res.status(400).json({
      error: `Video must be under ${MAX_VIDEO_SIZE_MB}MB`,
    });
  }

  next();
}

module.exports = { validateVideo, MAX_DURATION_SECONDS };
