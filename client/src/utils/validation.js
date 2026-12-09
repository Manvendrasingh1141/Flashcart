const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Compute exact UTF-8 byte length (bcrypt backend enforces <= 72 UTF-8 bytes).
 */
export function getUtf8ByteLength(str) {
  return new TextEncoder().encode(String(str || "")).length;
}

export function validateEmail(email) {
  const normalized = String(email || "").trim();
  if (!normalized) return "Email address is required.";
  if (normalized.length > 254) return "Email cannot exceed 254 characters.";
  if (!EMAIL_REGEX.test(normalized)) return "Enter a valid email address.";
  return null;
}

export function validateFullName(fullName) {
  const normalized = String(fullName || "").trim();
  if (!normalized) return "Full name is required.";
  if (normalized.length > 120) return "Full name cannot exceed 120 characters.";
  return null;
}

export function validatePassword(password, { requireMinLength = false } = {}) {
  const raw = String(password || "");
  if (!raw) return "Password is required.";
  if (requireMinLength && raw.length < 8) {
    return "Password must be at least 8 characters.";
  }
  if (getUtf8ByteLength(raw) > 72) {
    return "Password cannot exceed 72 UTF-8 bytes.";
  }
  return null;
}

export function validateOtp(otp) {
  const normalized = String(otp || "").trim();
  if (!/^\d{6}$/.test(normalized)) {
    return "Enter the 6-digit verification code sent to your email.";
  }
  return null;
}

export function validateRegisterForm({ full_name, email, password }) {
  const errors = {};
  const nameErr = validateFullName(full_name);
  const emailErr = validateEmail(email);
  const passwordErr = validatePassword(password, { requireMinLength: true });

  if (nameErr) errors.full_name = nameErr;
  if (emailErr) errors.email = emailErr;
  if (passwordErr) errors.password = passwordErr;

  return errors;
}

export function validateLoginForm({ email, password }) {
  const errors = {};
  const emailErr = validateEmail(email);
  const passwordErr = validatePassword(password, { requireMinLength: false });

  if (emailErr) errors.email = emailErr;
  if (passwordErr) errors.password = passwordErr;

  return errors;
}

export function validatePasswordResetForm({ newPassword, confirmPassword }) {
  const errors = {};
  const passwordErr = validatePassword(newPassword, { requireMinLength: true });
  if (passwordErr) {
    errors.newPassword = passwordErr;
  }

  if (!String(confirmPassword || "")) {
    errors.confirmPassword = "Confirm your new password.";
  } else if (newPassword !== confirmPassword) {
    errors.confirmPassword = "Passwords do not match.";
  }

  return errors;
}

/**
 * Enforce relative single-slash SPA redirect targets to prevent open redirects after OAuth login.
 */
export function sanitizeAppRedirectPath(rawPath, fallback = "/") {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return fallback;
  }
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\") || /[\r\n]/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}
