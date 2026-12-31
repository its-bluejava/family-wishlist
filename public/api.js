export async function api(method, path, body) {
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: method === "GET" || method === "DELETE" ? {} : { "Content-Type": "application/json" },
      body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new Error("Can't reach the site. Check your connection and try again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(data.error ?? "Something went wrong. Try again in a moment."), {
      status: response.status,
    });
  }
  return data;
}

// Stretching a password is deliberately slow, which protects it if the database
// ever leaks. It runs here because the free hosting plan allows the server only
// a few milliseconds per request. The username is the salt, so it can't change.
export async function passwordKey(username, password) {
  const encode = (s) => new TextEncoder().encode(s);
  const material = await crypto.subtle.importKey("raw", encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: encode(`family-wishlist:${username.trim().toLowerCase()}`),
      iterations: 600_000,
    },
    material,
    256,
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
