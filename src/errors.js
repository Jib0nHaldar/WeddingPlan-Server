export class HttpError extends Error {
  constructor(status, message, code = "ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function errorHandler(error, _req, res, _next) {
  if (error?.name === "MulterError") {
    return res.status(400).json({
      error: { code: "INVALID_UPLOAD", message: "Upload a single image up to 5MB." },
    });
  }

  if (error?.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      error: { code: "FILE_TOO_LARGE", message: "Images must be 5MB or smaller." },
    });
  }

  if (error?.code === 11000) {
    return res.status(409).json({
      error: { code: "DUPLICATE", message: "A matching record already exists." },
    });
  }

  const isHttpError = error instanceof HttpError;
  const status = isHttpError ? error.status : 500;
  const code = isHttpError ? error.code : "INTERNAL_ERROR";
  const message = isHttpError ? error.message : "Something went wrong.";

  if (status >= 500) console.error(error);
  res.status(status).json({ error: { code, message } });
}
