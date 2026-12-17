export function redact(value) {
  let text = String(value);
  for (const [name, secret] of Object.entries(process.env)) {
    if (/(?:API_KEY|TOKEN|PASSWORD|SECRET)$/.test(name) && secret?.length >= 6)
      text = text.replaceAll(secret, "[redacted]");
  }
  return text.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\bBearer\s+[^\s",]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[\w-]{8,}/g, "[redacted]")
    .replace(/("(?:password|token|api_?key|cookie|address|dob|phone|full_name|date_of_birth|birth_date|ssn|session_?id)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[redacted]"')
    .replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gi, "$1[redacted]")
    .replace(/([?&](?:token|key|api_?key|session|session_?id|auth|access_key|tid)=)[^&\s"']+/gi, "$1[redacted]");
}
