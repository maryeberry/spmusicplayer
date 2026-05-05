// ============================================================
//  SPOTIFY MUSIC PLAYER — app.js
//  Playback: Spotify Web Playback SDK (Premium) or Open in Spotify (free)
// ============================================================

const CLIENT_ID   = "87bb2d3d09d74ef8a065853c50d8856c";
const REDIRECT_URI = window.location.origin + window.location.pathname;

// Scopes tell Spotify what permissions our app needs
const SCOPES = [
  "user-read-private",
  "user-read-email",
  "streaming",                    // Web Playback SDK
  "user-read-playback-state",     // Read what's playing
  "user-modify-playback-state",   // Play / pause / skip
].join(" ");

// If scopes change, old tokens won't have the new permissions — force re-login
const SCOPE_VERSION = "v2";
if (localStorage.getItem("scope_version") !== SCOPE_VERSION) {
  localStorage.removeItem("access_token");
  localStorage.removeItem("pkce_verifier");
  localStorage.setItem("scope_version", SCOPE_VERSION);
}

// ---------- STATE ----------
let accessToken    = null;
let player         = null;   // Spotify Web Playback SDK player
let deviceId       = null;   // ID of our in-browser player device
let queue          = [];     // Tracks from the last search
let currentIndex   = -1;
let currentTrackEl = null;
let progressTimer  = null;


// ============================================================
//  PKCE HELPERS
// ============================================================
function generateCodeVerifier(length = 64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  let result = "";
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

async function generateCodeChallenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}


// ============================================================
//  AUTH
// ============================================================
async function login() {
  const verifier   = generateCodeVerifier();
  const challenge  = await generateCodeChallenge(verifier);
  localStorage.setItem("pkce_verifier", verifier);

  const params = new URLSearchParams({
    client_id:             CLIENT_ID,
    response_type:         "code",
    redirect_uri:          REDIRECT_URI,
    scope:                 SCOPES,
    code_challenge_method: "S256",
    code_challenge:        challenge,
  });
  window.location = "https://accounts.spotify.com/authorize?" + params.toString();
}

async function exchangeCodeForToken(code) {
  const verifier = localStorage.getItem("pkce_verifier");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id:     CLIENT_ID,
      grant_type:    "authorization_code",
      code:          code,
      redirect_uri:  REDIRECT_URI,
      code_verifier: verifier,
    }),
  });

  const data = await res.json();
  if (data.access_token) {
    accessToken = data.access_token;
    localStorage.setItem("access_token", accessToken);
    window.history.replaceState({}, "", window.location.pathname);
  } else {
    console.error("Token exchange failed:", data);
    alert("Login failed. Please try again.");
  }
}

function logout() {
  accessToken = null;
  localStorage.removeItem("access_token");
  localStorage.removeItem("pkce_verifier");
  if (player) { player.disconnect(); player = null; deviceId = null; }
  clearInterval(progressTimer);
  showLoginScreen();
}


// ============================================================
//  SPOTIFY WEB PLAYBACK SDK
//  This callback runs automatically once the SDK script loads.
//  It sets up an in-browser Spotify player (requires Premium).
// ============================================================
window.onSpotifyWebPlaybackSDKReady = () => {
  if (!accessToken) return; // not logged in yet — init() will call this later

  player = new Spotify.Player({
    name:  "SP Music Player",
    volume: 0.7,
    // SDK calls this whenever it needs a fresh token
    getOAuthToken: (cb) => cb(accessToken),
  });

  // Player is ready — save the device ID so we can send playback to it
  player.addListener("ready", ({ device_id }) => {
    deviceId = device_id;
    console.log("SDK ready, device ID:", device_id);
  });

  // Player disconnected
  player.addListener("not_ready", () => {
    deviceId = null;
  });

  // Fires whenever the track or playback state changes
  player.addListener("player_state_changed", (state) => {
    if (!state) return;
    updatePlayerBarFromState(state);
  });

  // If the account isn't Premium, the SDK will fire this error
  player.addListener("initialization_error",  ({ message }) => console.warn("Init error:", message));
  player.addListener("authentication_error",  ({ message }) => console.warn("Auth error:", message));
  player.addListener("account_error",         ({ message }) => {
    console.warn("Account error (likely not Premium):", message);
    deviceId = null; // Disable SDK playback — cards will open in Spotify instead
  });

  player.connect();
};

// Manually trigger the SDK setup if it already fired before we defined the callback
function initSDK() {
  if (window.Spotify) {
    window.onSpotifyWebPlaybackSDKReady();
  }
  // Otherwise the SDK will call it when it loads
}


// ============================================================
//  SPOTIFY API CALLS
// ============================================================
async function getUser() {
  const res = await fetch("https://api.spotify.com/v1/me", {
    headers: { Authorization: "Bearer " + accessToken },
  });
  return res.json();
}

async function searchTracks(query) {
  const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(query)}&type=track`;
  const res = await fetch(url, {
    headers: { Authorization: "Bearer " + accessToken },
  });

  const data = await res.json();

  if (res.status === 401) {
    alert("Your session expired. Please log in again.");
    logout();
    return null;
  }
  if (!res.ok) {
    throw new Error(`Spotify error ${res.status}: ${data.error?.message || "Unknown error"}`);
  }

  return data.tracks?.items || [];
}

// Tell Spotify to play a list of tracks on our in-browser device
async function playOnDevice(trackUris, startIndex) {
  await fetch(`https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`, {
    method:  "PUT",
    headers: {
      Authorization:  "Bearer " + accessToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      uris:   trackUris,                    // full list → enables prev/next
      offset: { position: startIndex },    // start at the clicked track
    }),
  });
}


// ============================================================
//  PLAYBACK CONTROLS
// ============================================================
function playTrack(track, cardEl) {
  currentIndex = queue.indexOf(track);

  // Highlight the clicked card
  if (currentTrackEl) currentTrackEl.classList.remove("active");
  currentTrackEl = cardEl;
  currentTrackEl.classList.add("active");

  if (deviceId) {
    // Premium: play inside the browser via the SDK
    const uris = queue.map(t => t.uri);
    playOnDevice(uris, currentIndex);
    startProgressTimer();
  } else {
    // Free account or SDK not ready: open the track in Spotify
    window.open(track.external_urls.spotify, "_blank");
  }
}

function togglePause() {
  if (player) player.togglePlay();
}

function playNext() {
  if (player) player.nextTrack();
}

function playPrev() {
  if (player) player.previousTrack();
}


// ============================================================
//  PROGRESS BAR (polls SDK state every 500ms)
// ============================================================
function startProgressTimer() {
  clearInterval(progressTimer);
  progressTimer = setInterval(async () => {
    if (!player) return;
    const state = await player.getCurrentState();
    if (!state) return;

    const { position, duration } = state;
    const pct = (position / duration) * 100 || 0;
    document.getElementById("progress-fill").style.width = pct + "%";
    document.getElementById("time-current").textContent = formatTime(position / 1000);
    document.getElementById("time-total").textContent   = formatTime(duration / 1000);
  }, 500);
}

// Seek when clicking the progress bar
document.getElementById("progress-bar").addEventListener("click", async (e) => {
  if (!player) return;
  const state = await player.getCurrentState();
  if (!state) return;
  const rect = e.currentTarget.getBoundingClientRect();
  const pct  = (e.clientX - rect.left) / rect.width;
  player.seek(pct * state.duration);
});

function formatTime(secs) {
  if (!secs || isNaN(secs)) return "0:00";
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}


// ============================================================
//  UI: UPDATE PLAYER BAR FROM SDK STATE
// ============================================================
function updatePlayerBarFromState(state) {
  const track = state.track_window?.current_track;
  if (!track) return;

  document.getElementById("player-bar").classList.remove("hidden");
  document.getElementById("now-title").textContent  = track.name;
  document.getElementById("now-artist").textContent = track.artists.map(a => a.name).join(", ");
  document.getElementById("now-art").src = track.album.images[1]?.url || "";
  document.getElementById("play-pause-btn").textContent = state.paused ? "▶" : "⏸";

  // Highlight the matching card in the grid
  const cards = document.querySelectorAll(".track-card");
  cards.forEach((c, i) => {
    c.classList.toggle("active", queue[i]?.uri === track.uri);
  });
}


// ============================================================
//  UI: RENDER SEARCH RESULTS
// ============================================================
function renderTracks(tracks) {
  const grid    = document.getElementById("track-grid");
  const empty   = document.getElementById("empty-state");
  const heading = document.getElementById("results-heading");

  grid.innerHTML = "";

  if (tracks.length === 0) {
    empty.classList.remove("hidden");
    heading.classList.add("hidden");
    return;
  }

  empty.classList.add("hidden");
  heading.classList.remove("hidden");
  queue = tracks;

  tracks.forEach((track) => {
    const art    = track.album.images[1]?.url || "";
    const name   = track.name;
    const artist = track.artists.map(a => a.name).join(", ");

    const card = document.createElement("div");
    card.className = "track-card";
    card.title = name;
    card.innerHTML = `
      <img src="${art}" alt="${name}" />
      <div class="track-name">${name}</div>
      <div class="track-artist">${artist}</div>
    `;
    card.addEventListener("click", () => playTrack(track, card));
    grid.appendChild(card);
  });
}


// ============================================================
//  UI: SHOW / HIDE SCREENS
// ============================================================
function showLoginScreen() {
  document.getElementById("login-screen").classList.remove("hidden");
  document.getElementById("app-screen").classList.add("hidden");
}

function showAppScreen() {
  document.getElementById("login-screen").classList.add("hidden");
  document.getElementById("app-screen").classList.remove("hidden");
}


// ============================================================
//  SEARCH HANDLER
// ============================================================
async function handleSearch() {
  const query   = document.getElementById("search-input").value.trim();
  if (!query) return;

  const grid    = document.getElementById("track-grid");
  const heading = document.getElementById("results-heading");

  heading.textContent = `Results for "${query}"`;
  heading.classList.remove("hidden");
  grid.innerHTML = '<p style="color:#aaa; padding:8px;">Searching…</p>';

  try {
    const tracks = await searchTracks(query);
    if (tracks !== null) renderTracks(tracks);
  } catch (err) {
    grid.innerHTML = `<p style="color:#e07; padding:8px;">Search failed: ${err.message}</p>`;
    console.error(err);
  }
}


// ============================================================
//  WIRE UP BUTTONS
// ============================================================
document.getElementById("login-btn").addEventListener("click", login);
document.getElementById("logout-btn").addEventListener("click", logout);
document.getElementById("search-btn").addEventListener("click", handleSearch);
document.getElementById("play-pause-btn").addEventListener("click", togglePause);
document.getElementById("next-btn").addEventListener("click", playNext);
document.getElementById("prev-btn").addEventListener("click", playPrev);

// Wrap control buttons in a row for layout
const center      = document.querySelector(".player-center");
const controlsRow = document.createElement("div");
controlsRow.className = "controls-row";
controlsRow.append(
  document.getElementById("prev-btn"),
  document.getElementById("play-pause-btn"),
  document.getElementById("next-btn")
);
center.prepend(controlsRow);

// Search on Enter key
document.getElementById("search-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") handleSearch();
});

// Volume
document.getElementById("volume-slider").addEventListener("input", (e) => {
  if (player) player.setVolume(e.target.value / 100);
});


// ============================================================
//  APP START
// ============================================================
async function init() {
  const urlParams = new URLSearchParams(window.location.search);
  const code      = urlParams.get("code");

  if (code) {
    await exchangeCodeForToken(code);
  } else {
    accessToken = localStorage.getItem("access_token");
  }

  if (accessToken) {
    showAppScreen();
    try {
      const user = await getUser();
      document.getElementById("user-name").textContent = user.display_name || "User";
      document.getElementById("user-avatar").src = user.images?.[0]?.url || "";
      initSDK(); // start the Web Playback SDK now that we have a token
    } catch {
      logout();
    }
  } else {
    showLoginScreen();
  }
}

init();


// ---- Theme toggle ----
function applyTheme(isLight) {
  document.body.classList.toggle("light", isLight);
  document.getElementById("theme-btn").textContent = isLight ? "🌙" : "☀️";
}

// Load saved preference
applyTheme(localStorage.getItem("theme") === "light");

document.getElementById("theme-btn").addEventListener("click", () => {
  const isLight = !document.body.classList.contains("light");
  applyTheme(isLight);
  localStorage.setItem("theme", isLight ? "light" : "dark");
});


// ---- Login page: warn if opened as file:// ----
const isFileProtocol = window.location.protocol === "file:";
if (isFileProtocol) {
  document.getElementById("file-warning").classList.remove("hidden");
  document.getElementById("login-btn").disabled = true;
  document.getElementById("login-btn").style.opacity = "0.4";
} else {
  document.getElementById("server-info").classList.remove("hidden");
  const redirectDisplay = document.getElementById("redirect-display");
  redirectDisplay.textContent = REDIRECT_URI;
  redirectDisplay.addEventListener("click", () => {
    navigator.clipboard.writeText(REDIRECT_URI).then(() => {
      redirectDisplay.textContent = "✓ Copied!";
      setTimeout(() => { redirectDisplay.textContent = REDIRECT_URI; }, 2000);
    });
  });
}
