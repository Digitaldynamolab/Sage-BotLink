const apiKeyInput = document.querySelector("#apiKey");
const phoneInput = document.querySelector("#phone");
const startBtn = document.querySelector("#startBtn");
const cancelBtn = document.querySelector("#cancelBtn");
const refreshBtn = document.querySelector("#refreshBtn");
const statusEl = document.querySelector("#status");
const codeEl = document.querySelector("#code");
const sessionIdEl = document.querySelector("#sessionId");
const listEl = document.querySelector("#sessionList");

let activeJobId = null;
let eventSource = null;

function headers() {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKeyInput.value.trim(),
  };
}

async function loadSessions() {
  if (apiKeyInput.value.trim().length < 12) return;
  const res = await fetch("/api/sessions", { headers: headers() });
  if (!res.ok) return;
  const { sessions } = await res.json();

  listEl.innerHTML = "";
  for (const s of sessions) {
    const li = document.createElement("li");
    li.className = "item";
    li.innerHTML = `
      <div>
        <div><code>${s.session_id}</code></div>
        <div class="meta">${s.phone_masked} · ${s.status} · ${s.created_at}</div>
      </div>
      <button type="button" class="secondary" ${s.status !== "active" ? "disabled" : ""}>
        Revoke
      </button>
    `;
    li.querySelector("button").addEventListener("click", async () => {
      await fetch(`/api/sessions/${s.session_id}/revoke`, {
        method: "POST",
        headers: headers(),
      });
      loadSessions();
    });
    listEl.appendChild(li);
  }
}

startBtn.addEventListener("click", async () => {
  codeEl.textContent = "—";
  sessionIdEl.textContent = "—";
  statusEl.textContent = "starting...";

  const res = await fetch("/api/pair/start", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ phone: phoneInput.value }),
  });
  const data = await res.json();
  if (!res.ok) {
    statusEl.textContent = data.error || "Failed to start";
    return;
  }

  activeJobId = data.jobId;
  startBtn.disabled = true;
  cancelBtn.disabled = false;

  // EventSource cannot send custom headers; pass key via query only if you adapt server.js,
  // or keep this app behind a reverse proxy / cookie session for browser SSE.
  eventSource = new EventSource(
    `${data.streamUrl}?apiKey=${encodeURIComponent(apiKeyInput.value.trim())}`
  );
  // Note: server.js checks x-api-key header; swap to cookie/session auth for browser SSE.
  eventSource.addEventListener("status", (e) => {
    statusEl.textContent = JSON.parse(e.data).stage;
  });
  eventSource.addEventListener("pairing_code", (e) => {
    codeEl.textContent = JSON.parse(e.data).code;
    statusEl.textContent = "enter code on phone";
  });
  eventSource.addEventListener("paired", (e) => {
    sessionIdEl.textContent = JSON.parse(e.data).sessionId;
    statusEl.textContent = "paired & encrypted";
    eventSource.close();
    startBtn.disabled = false;
    cancelBtn.disabled = true;
    loadSessions();
  });
  eventSource.addEventListener("error", () => {
    statusEl.textContent = "stream closed or error";
    eventSource.close();
    startBtn.disabled = false;
    cancelBtn.disabled = true;
  });
});

cancelBtn.addEventListener("click", async () => {
  if (!activeJobId) return;
  await fetch(`/api/pair/${activeJobId}/cancel`, {
    method: "POST",
    headers: headers(),
  });
  eventSource?.close();
  startBtn.disabled = false;
  cancelBtn.disabled = true;
  statusEl.textContent = "cancelled";
});

refreshBtn.addEventListener("click", loadSessions);
