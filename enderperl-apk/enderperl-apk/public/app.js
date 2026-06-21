(function () {
  "use strict";

  // ---------------- State ----------------
  const SERVER_MAP = { ASRS: "Server 1", Dispatch: "Server 2" };
  let state = {
    token: localStorage.getItem("enderperl_token") || null,
    department: localStorage.getItem("enderperl_department") || null,
    username: null,
    isAdmin: false,
    socket: null,
    pc: null,
    localStream: null,
    callPeer: null, // username currently in an active (accepted/connected) call with
    pendingCallTo: null, // username we're ringing, not yet accepted
    incomingFrom: null, // username shown in the incoming-call modal, if any
    mediaRequestInFlight: null, // Promise guard against overlapping getUserMedia calls
    transmitting: false,
    lastPresence: null, // most recent presence payload, kept so we can re-render without a round trip
    frozen: { chat: false, calls: false }
  };

  // ---------------- DOM refs ----------------
  const $ = (id) => document.getElementById(id);
  const loginView = $("loginView");
  const appView = $("appView");

  const nameInput = $("nameInput");
  const deptInput = $("deptInput");
  const serverDisplay = $("serverDisplay");
  const passInput = $("passInput");
  const loginForm = $("loginForm");
  const loginError = $("loginError");

  const serverBadge = $("serverBadge");
  const connDot = $("connDot");
  const connText = $("connText");
  const onlineCount = $("onlineCount");
  const adminStatus = $("adminStatus");
  const deptSwitch = $("deptSwitch");
  const meLabel = $("meLabel");
  const logsBtn = $("logsBtn");
  const adminPanelBtn = $("adminPanelBtn");
  const logoutBtn = $("logoutBtn");

  const presenceList = $("presenceList");
  const presenceCount = $("presenceCount");
  const offlineList = $("offlineList");
  const offlineCount = $("offlineCount");

  const chatDeptLabel = $("chatDeptLabel");
  const chatMessages = $("chatMessages");
  const chatForm = $("chatForm");
  const chatInput = $("chatInput");

  const txIndicator = $("txIndicator");
  const voiceAvatar = $("voiceAvatar");
  const endCallBtn = $("endCallBtn");
  const callStatus = $("callStatus");
  const bandwidthReadout = $("bandwidthReadout");

  const logsModal = $("logsModal");
  const closeLogsBtn = $("closeLogsBtn");
  const logsTbody = $("logsTbody");

  const incomingCallModal = $("incomingCallModal");
  const incomingCallText = $("incomingCallText");
  const acceptCallBtn = $("acceptCallBtn");
  const rejectCallBtn = $("rejectCallBtn");

  const adminPanelModal = $("adminPanelModal");
  const closeAdminPanelBtn = $("closeAdminPanelBtn");
  const clearAsrsChk = $("clearAsrsChk");
  const clearDispatchChk = $("clearDispatchChk");
  const clearChatBtn = $("clearChatBtn");
  const clearChatStatus = $("clearChatStatus");
  const totalBandwidthReadout = $("totalBandwidthReadout");
  const stopServerBtn = $("stopServerBtn");
  const restartServerBtn = $("restartServerBtn");
  const freezeChatBtn = $("freezeChatBtn");
  const freezeCallsBtn = $("freezeCallsBtn");
  const adminUsersTbody = $("adminUsersTbody");

  // ---------------- Login screen wiring ----------------
  deptInput.addEventListener("change", () => {
    serverDisplay.value = SERVER_MAP[deptInput.value]
      ? `${SERVER_MAP[deptInput.value]} (${deptInput.value})`
      : "";
  });

  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.textContent = "";
    const name = nameInput.value.trim();
    const department = deptInput.value;
    const password = passInput.value;
    if (!name || !department || !password) return;

    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, department, password })
      });
      const data = await res.json();
      if (!data.ok) {
        loginError.textContent = data.error || "Login failed";
        return;
      }
      persistSession(data);
      enterApp(data);
    } catch (err) {
      loginError.textContent = "Cannot reach Enderperl server.";
    }
  });

  function persistSession(data) {
    localStorage.setItem("enderperl_token", data.token);
    localStorage.setItem("enderperl_department", data.department);
  }

  // ---------------- Auto-login on load ----------------
  async function tryAutoLogin() {
    if (!state.token) return showLogin();
    try {
      const res = await fetch("/api/auto-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: state.token, department: state.department })
      });
      const data = await res.json();
      if (!data.ok) {
        localStorage.removeItem("enderperl_token");
        localStorage.removeItem("enderperl_department");
        if (data.error) loginError.textContent = data.error;
        return showLogin();
      }
      enterApp(data);
    } catch (err) {
      // server unreachable yet; fall back to login form
      showLogin();
    }
  }

  function showLogin() {
    loginView.classList.remove("hidden");
    appView.classList.add("hidden");
  }

  // ---------------- Enter app ----------------
  function enterApp(data) {
    state.token = data.token;
    state.department = data.department;
    state.username = data.username;
    state.isAdmin = data.isAdmin;

    loginView.classList.add("hidden");
    appView.classList.remove("hidden");

    serverBadge.textContent = `${data.server} (${data.department})`;
    meLabel.textContent = `${data.username}${data.isAdmin ? " (admin)" : ""}`;
    deptSwitch.value = data.department;
    chatDeptLabel.textContent = `— ${data.department}`;
    logsBtn.classList.toggle("hidden", !data.isAdmin);
    adminPanelBtn.classList.toggle("hidden", !data.isAdmin);

    loadChatHistory(data.department);
    connectSocket();
    // Ask for OS notification permission now — we're inside a real user
    // gesture (login button click or auto-login, same session), so the
    // browser prompt will actually appear.
    requestNotificationPermission().then(() => subscribeToPush());
  }

  // ---------------- Socket.IO ----------------
  function connectSocket() {
    if (state.socket) state.socket.disconnect();
    state.socket = io();

    state.socket.on("connect", () => {
      setConnUI(true);
      state.socket.emit("join", { token: state.token, department: state.department });
    });

    state.socket.on("disconnect", () => setConnUI(false));
    state.socket.on("connect_error", () => setConnUI(false));

    state.socket.on("joined", (info) => {
      serverBadge.textContent = `${info.server} (${info.department})`;
    });

    state.socket.on("join-error", (info) => {
      loginError.textContent = info.error || "Session expired, please log in again.";
      doLogout(true);
    });

    // Admin blocked this account, or forcibly disconnected this session.
    state.socket.on("force-disconnect", (info) => {
      if (info && info.reason === "blocked") {
        loginError.textContent = "Your account has been blocked by an admin.";
      } else if (info && info.reason === "deleted") {
        loginError.textContent = "Your account has been deleted by an admin.";
      } else {
        loginError.textContent = "You were disconnected by an admin.";
      }
      doLogout(true);
    });

    state.socket.on("presence", (p) => {
      state.lastPresence = p;
      renderPresence(p);
    });

    state.socket.on("chat-message", (entry) => appendChatMessage(entry));

    state.socket.on("chat-cleared", (info) => {
      if (info.department === state.department) {
        chatMessages.innerHTML = "";
        appendSystemNote(`Chat history for ${info.department} was cleared by ${info.by}.`);
      }
    });

    // --- WebRTC signaling (voice only) ---
    state.socket.on("call-user", ({ from }) => showIncomingCall(from));
    state.socket.on("call-accept", ({ from }) => {
      logCall("call-accept received from " + from);
      onCallAccepted(from);
    });
    state.socket.on("call-reject", ({ from, reason }) => {
      logCall("call-reject received from " + from + " reason=" + reason);
      // Only treat this as relevant if it's actually about the call we
      // currently think is active/pending. A stale reject for a call we
      // already left (or never matched) should not stomp the current state.
      const isOurPendingOrActiveCall = from === state.pendingCallTo || from === state.callPeer;
      if (!isOurPendingOrActiveCall) return;
      // Distinguish a real decline from a technical failure on their end
      // (most commonly: their mic permission prompt never appeared because
      // their page wasn't loaded in a secure context) so we don't tell the
      // caller "declined" when the callee actually tapped Accept.
      callStatus.textContent = (reason === "mic-error")
        ? `${from} accepted but couldn't enable their microphone (permission/secure-context issue on their end).`
        : `${from} declined the call.`;
      cleanupCall();
    });
    state.socket.on("call-cancel", ({ from }) => {
      logCall("call-cancel received from " + from);
      // Caller hung up before we answered: dismiss the incoming-call modal
      // (if it's the one from this caller) and clear its listeners/state.
      dismissIncomingCall(from);
    });
    state.socket.on("call-busy", ({ from }) => {
      logCall("call-busy received, " + from + " is already on a call");
      if (state.pendingCallTo === from) {
        callStatus.textContent = `${from} is busy on another call.`;
        state.pendingCallTo = null;
        endCallBtn.classList.add("hidden");
        stopLocalStream();
      }
    });
    state.socket.on("webrtc-signal", ({ from, signal }) => handleSignal(from, signal));
    state.socket.on("call-end", ({ from }) => {
      logCall("call-end received from " + from);
      callStatus.textContent = `Call with ${from} ended.`;
      cleanupCall();
    });

    // Server is being shut down by an admin - tell everyone clearly instead
    // of just leaving them looking at a silent "Disconnected — reconnecting…"
    // with no explanation.
    state.socket.on("server-shutdown", (info) => {
      loginError.textContent = `Server was stopped by admin "${info && info.by}". Ask them to restart it.`;
      doLogout(true);
    });

    state.socket.on("server-restarting", (info) => {
      callStatus.textContent = `Server is restarting (by ${info && info.by})…`;
      setConnUI(false);
    });

    state.socket.on("freeze-state", (f) => {
      state.frozen = f;
      applyFreezeUI();
    });

    state.socket.on("chat-blocked", (info) => {
      appendSystemNote(info.reason || "Chat is frozen.");
    });

    state.socket.on("call-blocked", (info) => {
      callStatus.textContent = info.reason || "Calls are frozen.";
    });
  }

  // Lightweight client-side call tracing, mirrors server-side console logging
  // so a failed call's full event order can be read from the browser console.
  function logCall(msg) {
    console.log(`[enderperl][call] ${msg}`);
  }

  function setConnUI(connected) {
    // .online carries the blinking-green-light animation (see style.css);
    // .offline is solid red. Toggling the class is all that's needed here.
    connDot.classList.toggle("online", connected);
    connDot.classList.toggle("offline", !connected);
    connText.textContent = connected
      ? `Connected to ${SERVER_MAP[state.department]}`
      : "Disconnected — reconnecting…";
  }

  // ---------------- Department switching ----------------
  deptSwitch.addEventListener("change", () => {
    const dept = deptSwitch.value;
    state.department = dept;
    localStorage.setItem("enderperl_department", dept);
    serverBadge.textContent = `${SERVER_MAP[dept]} (${dept})`;
    chatDeptLabel.textContent = `— ${dept}`;
    chatMessages.innerHTML = "";
    loadChatHistory(dept);
    if (state.socket && state.socket.connected) {
      state.socket.emit("join", { token: state.token, department: dept });
    }
  });

  // ---------------- Presence rendering ----------------
  function renderPresence(p) {
    onlineCount.textContent = `${p.count} online`;
    presenceCount.textContent = `(${p.count})`;
    adminStatus.textContent = `Admin: ${p.adminOnline ? "online" : "offline"}`;
    adminStatus.classList.toggle("online", p.adminOnline);
    adminStatus.classList.toggle("offline", !p.adminOnline);

    presenceList.innerHTML = "";
    p.online.forEach((u) => {
      const li = document.createElement("li");
      const info = document.createElement("div");
      info.className = "user-info";

      const dot = document.createElement("span");
      dot.className = "status-dot online";
      info.appendChild(dot);

      const name = document.createElement("span");
      name.textContent = u.username;
      info.appendChild(name);

      if (u.tag) {
        const tagEl = document.createElement("span");
        tagEl.className = "user-tag";
        tagEl.textContent = u.tag;
        info.appendChild(tagEl);
      }

      const dept = document.createElement("span");
      dept.className = "user-dept";
      dept.textContent = `(${u.department})`;
      info.appendChild(dept);

      if (u.isAdmin) {
        const tag = document.createElement("span");
        tag.className = "admin-tag";
        tag.textContent = "admin";
        info.appendChild(tag);
      }
      if (u.transmitting) {
        const blink = document.createElement("span");
        blink.className = "blink-dot";
        blink.title = "Live voice transmission";
        info.appendChild(blink);

        // Per-user live bandwidth readout, e.g. "43↑/40↓ kb/s" — only shown
        // while that person is actually on a call.
        const bw = document.createElement("span");
        bw.className = "bandwidth-badge";
        bw.textContent = `${Math.round(u.bandwidthKbps || 0)}↑/${Math.round(u.bandwidthDownKbps || 0)}↓ kb/s`;
        info.appendChild(bw);
      } else if (u.busy) {
        const busyTag = document.createElement("span");
        busyTag.className = "busy-tag";
        busyTag.textContent = "busy";
        info.appendChild(busyTag);
      }

      li.appendChild(info);

      if (u.username !== state.username && u.department === state.department) {
        const btn = document.createElement("button");
        btn.className = "call-mini-btn";
        btn.textContent = u.busy ? "Busy" : "Call";
        btn.disabled = !!state.frozen.calls || !!u.busy;
        btn.addEventListener("click", () => startCall(u.username));
        li.appendChild(btn);
      }

      presenceList.appendChild(li);
    });

    // Offline list: known accounts that aren't currently connected anywhere.
    const offline = p.offline || [];
    offlineCount.textContent = `(${offline.length})`;
    offlineList.innerHTML = "";
    offline.forEach((u) => {
      const li = document.createElement("li");
      const info = document.createElement("div");
      info.className = "user-info";

      const dot = document.createElement("span");
      dot.className = "status-dot offline";
      info.appendChild(dot);

      const name = document.createElement("span");
      name.textContent = u.username;
      info.appendChild(name);

      if (u.tag) {
        const tagEl = document.createElement("span");
        tagEl.className = "user-tag";
        tagEl.textContent = u.tag;
        info.appendChild(tagEl);
      }

      if (u.isAdmin) {
        const tag = document.createElement("span");
        tag.className = "admin-tag";
        tag.textContent = "admin";
        info.appendChild(tag);
      }
      if (u.blocked) {
        const tag = document.createElement("span");
        tag.className = "blocked-tag";
        tag.textContent = "blocked";
        info.appendChild(tag);
      }

      li.appendChild(info);
      offlineList.appendChild(li);
    });

    // Total live voice bandwidth across all active calls right now, for the
    // admin panel's network-load readout (only relevant/shown if present).
    if (totalBandwidthReadout) {
      const tb = p.totalBandwidth || { upKbps: 0, downKbps: 0 };
      if (tb.upKbps > 0 || tb.downKbps > 0) {
        totalBandwidthReadout.textContent =
          `Live: ${Math.round(tb.upKbps)} kb/s up + ${Math.round(tb.downKbps)} kb/s down ` +
          `(${Math.round(tb.upKbps + tb.downKbps)} kb/s total)`;
      } else {
        totalBandwidthReadout.textContent = "No active calls right now.";
      }
    }
  }

  // ---------------- Chat ----------------
  async function loadChatHistory(department) {
    try {
      const res = await fetch(`/api/chat/${department}`);
      const data = await res.json();
      chatMessages.innerHTML = "";
      if (data.ok) data.messages.forEach(appendChatMessage);
    } catch (err) {
      /* ignore, will populate live as messages arrive */
    }
  }

  function appendChatMessage(entry) {
    if (entry.system) {
      appendSystemNote(entry.message);
      return;
    }
    const div = document.createElement("div");
    div.className = "chat-msg";
    const time = new Date(entry.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    div.innerHTML = `<span class="who">${escapeHtml(entry.username)}</span>${escapeHtml(entry.message)}<span class="when">${time}</span>`;
    chatMessages.appendChild(div);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  // Renders a join-announcement / clear-notice style line: centered, muted,
  // no "who"/timestamp chrome.
  function appendSystemNote(text) {
    const div = document.createElement("div");
    div.className = "chat-msg system";
    div.textContent = text;
    chatMessages.appendChild(div);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  function escapeHtml(str) {
    const d = document.createElement("div");
    d.textContent = str;
    return d.innerHTML;
  }

  chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const msg = chatInput.value.trim();
    if (!msg || !state.socket) return;
    if (state.frozen.chat) return;
    state.socket.emit("chat-message", { message: msg });
    chatInput.value = "";
  });

  // Reflects current freeze state in the chat input/call button so frozen
  // features are visibly disabled rather than silently failing.
  function applyFreezeUI() {
    chatInput.disabled = !!state.frozen.chat;
    chatInput.placeholder = state.frozen.chat ? "Chat is frozen by an admin…" : "Type a message…";
    document.querySelectorAll(".call-mini-btn").forEach((btn) => {
      btn.disabled = !!state.frozen.calls;
    });
    if (freezeChatBtn) {
      freezeChatBtn.textContent = state.frozen.chat ? "🔓 Unfreeze Chat" : "🧊 Freeze Chat";
      freezeChatBtn.classList.toggle("active-freeze", !!state.frozen.chat);
    }
    if (freezeCallsBtn) {
      freezeCallsBtn.textContent = state.frozen.calls ? "🔓 Unfreeze Calls" : "🧊 Freeze Calls";
      freezeCallsBtn.classList.toggle("active-freeze", !!state.frozen.calls);
    }
  }

  // ---------------- Logout ----------------
  logoutBtn.addEventListener("click", () => doLogout(false));

  async function doLogout(silent) {
    cleanupCall();
    try {
      await fetch("/api/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: state.token })
      });
    } catch (e) { /* ignore */ }
    if (state.socket) state.socket.disconnect();
    localStorage.removeItem("enderperl_token");
    localStorage.removeItem("enderperl_department");
    state.token = null;
    if (!silent) {
      nameInput.value = "";
      passInput.value = "";
      loginError.textContent = "";
    }
    showLogin();
  }

  // ---------------- Admin logs ----------------
  let logsInterval = null;

  logsBtn.addEventListener("click", async () => {
    logsModal.classList.remove("hidden");
    await refreshLogs();
    if (logsInterval) clearInterval(logsInterval);
    logsInterval = setInterval(refreshLogs, 5000);
  });

  closeLogsBtn.addEventListener("click", () => {
    logsModal.classList.add("hidden");
    if (logsInterval) clearInterval(logsInterval);
  });

  async function refreshLogs() {
    try {
      const res = await fetch(`/api/logs?token=${encodeURIComponent(state.token)}`);
      const data = await res.json();
      logsTbody.innerHTML = "";
      if (!data.ok) return;
      data.logs.forEach((l) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${new Date(l.timestamp).toLocaleString()}</td><td>${escapeHtml(l.type)}</td><td>${escapeHtml(l.username)}</td><td>${escapeHtml(l.department)}</td><td>${escapeHtml(l.details)}</td>`;
        logsTbody.appendChild(tr);
      });
    } catch (err) { /* ignore */ }
  }

  // ---------------- Admin manage panel ----------------
  let adminUsersInterval = null;

  adminPanelBtn.addEventListener("click", async () => {
    adminPanelModal.classList.remove("hidden");
    clearChatStatus.textContent = "";
    await refreshAdminUsers();
    applyFreezeUI();
    if (adminUsersInterval) clearInterval(adminUsersInterval);
    adminUsersInterval = setInterval(refreshAdminUsers, 5000);
  });

  closeAdminPanelBtn.addEventListener("click", () => {
    adminPanelModal.classList.add("hidden");
    if (adminUsersInterval) clearInterval(adminUsersInterval);
  });

  clearChatBtn.addEventListener("click", async () => {
    const departments = [];
    if (clearAsrsChk.checked) departments.push("ASRS");
    if (clearDispatchChk.checked) departments.push("Dispatch");
    if (departments.length === 0) {
      clearChatStatus.textContent = "Select at least one department first.";
      return;
    }
    clearChatStatus.textContent = "Clearing…";
    try {
      const res = await fetch(`/api/admin/clear-chat?token=${encodeURIComponent(state.token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ departments })
      });
      const data = await res.json();
      if (data.ok) {
        clearChatStatus.textContent = `Cleared: ${data.cleared.join(", ")}.`;
        clearAsrsChk.checked = false;
        clearDispatchChk.checked = false;
      } else {
        clearChatStatus.textContent = data.error || "Failed to clear chat.";
      }
    } catch (err) {
      clearChatStatus.textContent = "Could not reach server.";
    }
  });

  async function refreshAdminUsers() {
    try {
      const res = await fetch(`/api/admin/users?token=${encodeURIComponent(state.token)}`);
      const data = await res.json();
      if (!data.ok) return;
      adminUsersTbody.innerHTML = "";
      data.users.forEach((u) => {
        const tr = document.createElement("tr");

        const nameTd = document.createElement("td");
        nameTd.textContent = u.username + (u.isAdmin ? " (admin)" : "") + (u.tag ? ` [${u.tag}]` : "");
        tr.appendChild(nameTd);

        const statusTd = document.createElement("td");
        statusTd.textContent = [
          u.online ? "online" : "offline",
          u.blocked ? "blocked" : null
        ].filter(Boolean).join(" · ");
        tr.appendChild(statusTd);

        const actionsTd = document.createElement("td");
        if (!u.isAdmin) {
          const disconnectBtn = document.createElement("button");
          disconnectBtn.className = "admin-action-btn";
          disconnectBtn.textContent = "🔌 Disconnect";
          disconnectBtn.disabled = !u.online;
          disconnectBtn.addEventListener("click", () => adminDisconnectUser(u.username));
          actionsTd.appendChild(disconnectBtn);

          const blockBtn = document.createElement("button");
          blockBtn.className = "admin-action-btn danger";
          blockBtn.textContent = u.blocked ? "✅ Unblock" : "🚫 Block";
          blockBtn.addEventListener("click", () => adminSetBlocked(u.username, !u.blocked));
          actionsTd.appendChild(blockBtn);

          const deleteBtn = document.createElement("button");
          deleteBtn.className = "admin-action-btn danger";
          deleteBtn.textContent = "🗑️ Delete";
          deleteBtn.addEventListener("click", () => adminDeleteUser(u.username));
          actionsTd.appendChild(deleteBtn);

          // Tag select: a couple of common presets plus "Custom…" and
          // "Clear tag" - purely organizational, no permission effect.
          const tagSelect = document.createElement("select");
          tagSelect.className = "admin-tag-select";
          const presets = ["", "IC", "Techie", "__custom__"];
          presets.forEach((val) => {
            const opt = document.createElement("option");
            opt.value = val;
            opt.textContent = val === "" ? "No tag" : (val === "__custom__" ? "Custom…" : val);
            if (val === (u.tag || "")) opt.selected = true;
            tagSelect.appendChild(opt);
          });
          // If the user's current tag isn't one of the presets, show it
          // as a selected custom option so the dropdown reflects reality.
          if (u.tag && !["IC", "Techie"].includes(u.tag)) {
            const opt = document.createElement("option");
            opt.value = u.tag;
            opt.textContent = u.tag;
            opt.selected = true;
            tagSelect.appendChild(opt);
          }
          tagSelect.addEventListener("change", async () => {
            let newTag = tagSelect.value;
            if (newTag === "__custom__") {
              newTag = (window.prompt(`Custom tag for ${u.username}:`, "") || "").trim();
              if (!newTag) { tagSelect.value = u.tag || ""; return; }
            }
            await adminSetTag(u.username, newTag);
          });
          actionsTd.appendChild(tagSelect);
        } else {
          actionsTd.textContent = "—";
        }
        tr.appendChild(actionsTd);

        adminUsersTbody.appendChild(tr);
      });
    } catch (err) { /* ignore */ }
  }

  async function adminDisconnectUser(username) {
    try {
      await fetch(`/api/admin/disconnect?token=${encodeURIComponent(state.token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username })
      });
      refreshAdminUsers();
    } catch (err) { /* ignore */ }
  }

  async function adminSetBlocked(username, blocked) {
    try {
      await fetch(`/api/admin/block?token=${encodeURIComponent(state.token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, blocked })
      });
      refreshAdminUsers();
    } catch (err) { /* ignore */ }
  }

  async function adminDeleteUser(username) {
    const sure = window.confirm(`Permanently delete the user "${username}"? They'll be disconnected immediately and will need to sign up again to log back in.`);
    if (!sure) return;
    try {
      await fetch(`/api/admin/delete-user?token=${encodeURIComponent(state.token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username })
      });
      refreshAdminUsers();
    } catch (err) { /* ignore */ }
  }

  async function adminSetTag(username, tag) {
    try {
      await fetch(`/api/admin/tag?token=${encodeURIComponent(state.token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, tag })
      });
      refreshAdminUsers();
    } catch (err) { /* ignore */ }
  }

  if (stopServerBtn) {
    stopServerBtn.addEventListener("click", async () => {
      const sure = window.confirm(
        "This stops the Enderperl server for EVERYONE right now. " +
        "It will need to be restarted manually (npm start) on the host device. Continue?"
      );
      if (!sure) return;
      stopServerBtn.disabled = true;
      stopServerBtn.textContent = "⏳ Stopping…";
      try {
        await fetch(`/api/admin/shutdown?token=${encodeURIComponent(state.token)}`, { method: "POST" });
      } catch (err) { /* the server exiting will itself look like a network error - that's expected */ }
      stopServerBtn.textContent = "⛔ Server stopped.";
    });
  }

  if (restartServerBtn) {
    restartServerBtn.addEventListener("click", async () => {
      const sure = window.confirm(
        "This restarts the Enderperl server process for EVERYONE right now. " +
        "It should come back on its own within a few seconds. Continue?"
      );
      if (!sure) return;
      restartServerBtn.disabled = true;
      restartServerBtn.textContent = "⏳ Restarting…";
      try {
        await fetch(`/api/admin/restart?token=${encodeURIComponent(state.token)}`, { method: "POST" });
      } catch (err) { /* expected, server is bouncing */ }
      setTimeout(() => {
        restartServerBtn.disabled = false;
        restartServerBtn.textContent = "🔄 Restart Server";
      }, 5000);
    });
  }

  if (freezeChatBtn) {
    freezeChatBtn.addEventListener("click", async () => {
      try {
        await fetch(`/api/admin/freeze?token=${encodeURIComponent(state.token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat: !state.frozen.chat })
        });
      } catch (err) { /* ignore */ }
    });
  }

  if (freezeCallsBtn) {
    freezeCallsBtn.addEventListener("click", async () => {
      try {
        await fetch(`/api/admin/freeze?token=${encodeURIComponent(state.token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ calls: !state.frozen.calls })
        });
      } catch (err) { /* ignore */ }
    });
  }

  // ---------------- WebRTC voice (audio-only) ----------------
  // No external STUN/TURN servers - Enderperl is LAN-only by design and
  // must keep working with zero internet access. On a local WiFi network
  // both peers can always reach each other directly via "host" ICE
  // candidates (their actual LAN IPs), so no STUN server is needed to
  // discover a public address. Using Google's public STUN here would have
  // silently made calls depend on internet access, defeating the point.
  const RTC_CONFIG = { iceServers: [] };

  // Guarded so that double-tapping "Call", or accepting while a call is
  // also being started, can never trigger two concurrent getUserMedia
  // requests (which can otherwise leave an orphaned mic stream running).
  // Audio only — camera is never requested, since this app is voice-only.
  async function ensureLocalStream() {
    if (state.localStream) return state.localStream;
    if (state.mediaRequestInFlight) return state.mediaRequestInFlight;

    // If mediaDevices/getUserMedia isn't even present, the browser will never
    // show the OS/permission prompt at all (most commonly: the page isn't in
    // a secure context - e.g. opened over plain http://<lan-ip>:3000 from a
    // device other than the one running the server, instead of
    // http://localhost:3000 or the https:// LAN URL from "npm run gen-cert").
    // Throw a clear, specific error here instead of letting a generic
    // TypeError get caught indistinguishably from "user denied the prompt".
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const err = new Error(
        "Microphone API unavailable - this page must be loaded over " +
        "http://localhost:3000 (on the server device) or via the https:// " +
        "LAN URL (see README / npm run gen-cert) for mic access to work."
      );
      err.code = "NO_MEDIA_DEVICES";
      logCall("ensureLocalStream failed: " + err.message);
      throw err;
    }

    state.mediaRequestInFlight = navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        state.localStream = stream;
        return stream;
      })
      .catch((err) => {
        logCall("getUserMedia rejected: " + (err && (err.name + ": " + err.message)));
        throw err;
      })
      .finally(() => {
        state.mediaRequestInFlight = null;
      });

    return state.mediaRequestInFlight;
  }

  function createPeerConnection(peerUsername) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        state.socket.emit("webrtc-signal", { to: peerUsername, signal: { type: "ice", candidate: e.candidate } });
      }
    };
    pc.ontrack = () => {
      // Audio-only: nothing to render visually: the <audio> element below
      // attaches the remote stream so it actually plays out loud.
    };
    pc.onconnectionstatechange = () => {
      if (["disconnected", "failed", "closed"].includes(pc.connectionState)) {
        setTransmitting(false);
      } else if (pc.connectionState === "connected") {
        setTransmitting(true);
        callStatus.textContent = `Live voice call with ${peerUsername}`;
        startBandwidthMetering(pc);
      }
    };
    return pc;
  }

  // A hidden <audio> element to actually play the remote voice stream.
  // (No <video> element anywhere — calls are audio-only.)
  let remoteAudioEl = document.getElementById("remoteAudio");
  if (!remoteAudioEl) {
    remoteAudioEl = document.createElement("audio");
    remoteAudioEl.id = "remoteAudio";
    remoteAudioEl.autoplay = true;
    document.body.appendChild(remoteAudioEl);
  }

  function attachRemoteTrack(pc) {
    pc.ontrack = (e) => {
      remoteAudioEl.srcObject = e.streams[0];
    };
  }

  async function startCall(targetUsername) {
    if (state.callPeer || state.pendingCallTo) {
      logCall("startCall ignored, already in/starting a call");
      return;
    }
    try {
      await ensureLocalStream();
    } catch (err) {
      callStatus.textContent = "Microphone permission needed to call. " + (err && err.message ? err.message : "");
      logCall("startCall aborted: " + (err && err.message));
      return;
    }
    state.pendingCallTo = targetUsername; // ringing, not yet accepted
    callStatus.textContent = `Calling ${targetUsername}…`;
    endCallBtn.classList.remove("hidden");
    logCall("emit call-user to " + targetUsername);
    state.socket.emit("call-user", { to: targetUsername });
  }

  // ---- Incoming call modal: singleton accept/reject listeners ----
  // ROOT CAUSE OF THE EARLIER FALSE-DECLINE BUG: this function used to add a
  // brand new pair of accept/reject closures to acceptCallBtn/rejectCallBtn
  // every time a call came in, and only removed them if the user clicked a
  // button for THAT call. An unanswered/cancelled call left its old
  // listeners attached, and the next real incoming call stacked a second
  // pair on top — a single tap of "Accept" could fire a stale closure too.
  //
  // Fix: bind the accept/reject listeners exactly once, ever. Each call only
  // updates which "from" the current listener invocation should act on via
  // state.incomingFrom.
  let incomingListenersBound = false;

  function bindIncomingCallListeners() {
    if (incomingListenersBound) return;
    incomingListenersBound = true;

    acceptCallBtn.addEventListener("click", async () => {
      const from = state.incomingFrom;
      if (!from) return; // no active incoming call - ignore stray click
      pageHasActivation = true; // this click is itself a real user gesture
      hideIncomingCallModal();
      try {
        await ensureLocalStream();
      } catch (err) {
        // IMPORTANT: this is NOT a decline. The user tapped Accept; getting
        // the mic failed (permission denied, no mic, or - most commonly on
        // this app - the page isn't in a secure context so the OS prompt
        // never even appeared). Tag the reject with a reason so the caller
        // sees an accurate message instead of "declined the call".
        callStatus.textContent = "Microphone permission needed to accept call.";
        logCall("accept failed (" + (err && err.message) + "), emit call-reject(mic-error) to " + from);
        state.socket.emit("call-reject", { to: from, reason: "mic-error" });
        return;
      }
      state.callPeer = from;
      endCallBtn.classList.remove("hidden");
      callStatus.textContent = `Connecting to ${from}…`;
      logCall("user accepted, emit call-accept to " + from);
      state.socket.emit("call-accept", { to: from });
    });

    rejectCallBtn.addEventListener("click", () => {
      const from = state.incomingFrom;
      if (!from) return; // no active incoming call - ignore stray click
      pageHasActivation = true;
      hideIncomingCallModal();
      logCall("user rejected, emit call-reject(declined) to " + from);
      state.socket.emit("call-reject", { to: from, reason: "declined" });
    });
  }

  function showIncomingCall(from) {
    bindIncomingCallListeners();
    state.incomingFrom = from;
    incomingCallText.textContent = `Incoming voice call from ${from}`;
    incomingCallModal.classList.remove("hidden");
    startRingVibration();
    // Also show an OS notification (visible even when tab is backgrounded).
    postToSW({ type: 'INCOMING_CALL', from });
  }

  function hideIncomingCallModal() {
    incomingCallModal.classList.add("hidden");
    state.incomingFrom = null;
    stopRingVibration();
    // Dismiss the OS notification if it's still showing.
    postToSW({ type: 'DISMISS_CALL_NOTIFICATION' });
  }

  // Caller cancelled before we answered (e.g. they hit End Call while still
  // ringing). Only dismiss if it matches who's currently showing.
  function dismissIncomingCall(from) {
    if (state.incomingFrom && state.incomingFrom === from) {
      hideIncomingCallModal(); // this also calls postToSW(DISMISS_CALL_NOTIFICATION)
      callStatus.textContent = `${from} cancelled the call.`;
    }
  }

  // ---------------- Incoming-call vibration ----------------
  // Repeats a short ringtone-like buzz pattern while the incoming-call modal
  // is showing, and stops the moment it's dismissed (accept/reject/cancel).
  //
  // ROOT CAUSE OF "MODAL SHOWS BUT NO VIBRATION": Chrome requires "sticky
  // user activation" before navigator.vibrate() will do anything — the user
  // must have tapped/clicked SOMEWHERE on the page at least once during
  // this load. If the tab was just sitting open (e.g. auto-logged-in on
  // page load) and nobody had tapped anything yet, the very first
  // navigator.vibrate() call when a call comes in is silently blocked by
  // the browser and returns false — no error, it just does nothing.
  // Fix: listen for the first tap/click anywhere on the page and remember
  // that activation has happened, and also re-fire vibrate() from inside
  // the Accept/Decline button handlers themselves (a button press is
  // always a real user gesture, so it's guaranteed to satisfy the
  // requirement even if nothing else on the page was tapped first).
  //
  // OTHER LIMITATIONS (inherent to the Vibration API, not fixable from a
  // plain web page):
  //  - Only works while THIS TAB is open and in the foreground.
  //  - Only works on a secure context: https:// or http://localhost — same
  //    rule as camera/mic. Testing from another phone over plain
  //    http://<lan-ip>:3000 will block vibration (and mic). Use the HTTPS
  //    setup in the README (npm run gen-cert) for any device that isn't
  //    the one running the server.
  //  - Will NOT fire from a locked screen or a backgrounded tab, because
  //    this is a regular web page, not a native app or a push-enabled PWA.
  let pageHasActivation = false;
  ["pointerdown", "touchstart", "click", "keydown"].forEach((evt) => {
    window.addEventListener(evt, () => { pageHasActivation = true; }, { once: true, capture: true });
  });

  let ringVibrateInterval = null;
  const RING_PATTERN = [400, 200, 400, 1000]; // buzz, pause, buzz, longer pause, then repeats

  function fireVibrate() {
    if (!("vibrate" in navigator)) return false;
    const ok = navigator.vibrate(RING_PATTERN);
    if (ok === false) {
      logCall("navigator.vibrate() returned false - blocked (needs a tap on the page first, or insecure context)");
    }
    return ok;
  }

  function startRingVibration() {
    stopRingVibration();
    if (!("vibrate" in navigator)) {
      logCall("vibration not available (no Vibration API on this browser/context)");
      return;
    }
    if (!pageHasActivation) {
      logCall("no page tap yet this session - first vibrate() call may be silently blocked by the browser until Accept/Decline is tapped");
    }
    fireVibrate();
    const cycleMs = RING_PATTERN.reduce((a, b) => a + b, 0);
    ringVibrateInterval = setInterval(fireVibrate, cycleMs);
  }

  function stopRingVibration() {
    if (ringVibrateInterval) {
      clearInterval(ringVibrateInterval);
      ringVibrateInterval = null;
    }
    if ("vibrate" in navigator) navigator.vibrate(0);
  }

  // Callee accepted -> caller now creates the offer
  async function onCallAccepted(from) {
    // This event only makes sense if we were actually ringing this person.
    if (state.pendingCallTo !== from) {
      logCall(`onCallAccepted from ${from} ignored, not pending a call to them`);
      return;
    }
    state.pendingCallTo = null;
    state.callPeer = from;
    callStatus.textContent = `${from} accepted. Connecting…`;
    state.pc = createPeerConnection(from);
    attachRemoteTrack(state.pc);
    state.localStream.getTracks().forEach((t) => state.pc.addTrack(t, state.localStream));
    const offer = await state.pc.createOffer();
    await state.pc.setLocalDescription(offer);
    logCall("emit webrtc-signal offer to " + from);
    state.socket.emit("webrtc-signal", { to: from, signal: { type: "offer", sdp: offer } });
  }

  async function handleSignal(from, signal) {
    if (signal.type === "offer") {
      if (!state.pc) {
        state.pc = createPeerConnection(from);
        attachRemoteTrack(state.pc);
      }
      if (state.localStream) {
        state.localStream.getTracks().forEach((t) => {
          const already = state.pc.getSenders().some((s) => s.track === t);
          if (!already) state.pc.addTrack(t, state.localStream);
        });
      }
      await state.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      const answer = await state.pc.createAnswer();
      await state.pc.setLocalDescription(answer);
      state.socket.emit("webrtc-signal", { to: from, signal: { type: "answer", sdp: answer } });
    } else if (signal.type === "answer") {
      if (state.pc) await state.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    } else if (signal.type === "ice") {
      if (state.pc) {
        try {
          await state.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
        } catch (e) { /* ignore late candidates */ }
      }
    }
  }

  endCallBtn.addEventListener("click", () => {
    if (state.pendingCallTo) {
      // Still ringing, not yet accepted -> tell the callee to dismiss their modal.
      logCall("user cancelled outgoing call to " + state.pendingCallTo);
      state.socket.emit("call-cancel", { to: state.pendingCallTo });
      state.pendingCallTo = null;
    } else if (state.callPeer) {
      logCall("user ended call with " + state.callPeer);
      state.socket.emit("call-end", { to: state.callPeer });
    }
    cleanupCall();
    callStatus.textContent = "Call ended.";
  });

  function cleanupCall() {
    stopBandwidthMetering();
    if (state.pc) {
      state.pc.close();
      state.pc = null;
    }
    // Fully release the mic the moment a call ends, is rejected, fails, or
    // times out - not just disconnect the tracks from the
    // RTCPeerConnection. Disconnecting alone leaves the OS-level mic
    // "in use" indicator on.
    stopLocalStream();
    remoteAudioEl.srcObject = null;
    endCallBtn.classList.add("hidden");
    state.callPeer = null;
    state.pendingCallTo = null;
    setTransmitting(false);
    bandwidthReadout.classList.add("hidden");
    if (lanIndicator) lanIndicator.classList.add("hidden");
  }

  // Stops every track on the current local stream (audio only - there is
  // never a video track in this app) so the device's mic indicator clears.
  function stopLocalStream() {
    if (state.localStream) {
      state.localStream.getTracks().forEach((t) => t.stop());
      state.localStream = null;
    }
  }

  // Release the mic if the page is closed/backgrounded mid-call so nothing
  // keeps recording after the app/tab goes away.
  window.addEventListener("beforeunload", stopLocalStream);
  window.addEventListener("pagehide", stopLocalStream);

  // Confirms (from the actual WebRTC connection, not a guess) that this
  // call's audio is flowing as a direct "host" candidate - i.e. straight
  // across the LAN/WiFi - rather than via any relay. Surfaces it next to
  // the bandwidth readout so it's obvious calls never leave the network.
  const lanIndicator = $("lanIndicator");
  function updateLanIndicator(localCandidate) {
    if (!lanIndicator || !localCandidate) return;
    const type = localCandidate.candidateType; // "host" | "srflx" | "relay" | "prflx"
    if (type === "host") {
      lanIndicator.textContent = "📶 Direct over local WiFi";
      lanIndicator.classList.remove("warn");
    } else {
      lanIndicator.textContent = `⚠️ Not a direct LAN path (${type})`;
      lanIndicator.classList.add("warn");
    }
    lanIndicator.classList.remove("hidden");
  }

  function setTransmitting(active) {
    state.transmitting = active;
    txIndicator.innerHTML = active ? '<span class="blink-dot" title="Transmitting live"></span>' : "";
    voiceAvatar.classList.toggle("live", active);
    if (state.socket && state.socket.connected) {
      state.socket.emit("transmit-status", {
        active,
        kind: "voice",
        bandwidthKbps: active ? lastBandwidthKbps : 0,
        bandwidthDownKbps: active ? lastBandwidthDownKbps : 0
      });
    }
  }

  // ---------------- Live bandwidth metering ----------------
  // Reads the actual outbound audio bitrate from WebRTC's getStats() every
  // couple of seconds while a call is connected, and reports it to the
  // server so it can show up next to this user in everyone's online panel
  // (e.g. "43 kb/s"). This is a real measured number, not a placeholder.
  let bandwidthInterval = null;
  let lastBandwidthKbps = 0;
  let lastBandwidthDownKbps = 0;
  let lastBytesSent = null;
  let lastStatsTime = null;
  let lastBytesReceived = null;
  let lastStatsTimeIn = null;

  function startBandwidthMetering(pc) {
    stopBandwidthMetering();
    lastBytesSent = null;
    lastStatsTime = null;
    lastBytesReceived = null;
    lastStatsTimeIn = null;
    bandwidthReadout.classList.remove("hidden");
    bandwidthReadout.textContent = "— kb/s";

    bandwidthInterval = setInterval(async () => {
      if (!state.pc || state.pc !== pc) return;
      try {
        const stats = await pc.getStats();
        let candidatePairInfo = null;
        stats.forEach((report) => {
          if (report.type === "outbound-rtp" && report.kind === "audio") {
            const now = report.timestamp;
            if (lastBytesSent !== null && lastStatsTime !== null) {
              const deltaBytes = report.bytesSent - lastBytesSent;
              const deltaMs = now - lastStatsTime;
              if (deltaMs > 0) {
                const kbps = (deltaBytes * 8) / deltaMs; // bytes/ms*8 = kbit/s
                lastBandwidthKbps = Math.max(0, kbps);
              }
            }
            lastBytesSent = report.bytesSent;
            lastStatsTime = now;
          }
          if (report.type === "inbound-rtp" && report.kind === "audio") {
            const now = report.timestamp;
            if (lastBytesReceived !== null && lastStatsTimeIn !== null) {
              const deltaBytes = report.bytesReceived - lastBytesReceived;
              const deltaMs = now - lastStatsTimeIn;
              if (deltaMs > 0) {
                const kbps = (deltaBytes * 8) / deltaMs;
                lastBandwidthDownKbps = Math.max(0, kbps);
              }
            }
            lastBytesReceived = report.bytesReceived;
            lastStatsTimeIn = now;
          }
          if (report.type === "candidate-pair" && report.state === "succeeded" && (report.nominated || report.selected)) {
            candidatePairInfo = report;
          }
        });

        if (candidatePairInfo) {
          const localCand = stats.get(candidatePairInfo.localCandidateId);
          updateLanIndicator(localCand);
        }

        bandwidthReadout.textContent = `${Math.round(lastBandwidthKbps)} up / ${Math.round(lastBandwidthDownKbps)} down kb/s (you)`;
        if (state.socket && state.socket.connected) {
          state.socket.emit("transmit-bandwidth", {
            bandwidthKbps: lastBandwidthKbps,
            bandwidthDownKbps: lastBandwidthDownKbps
          });
        }
      } catch (err) {
        /* getStats can throw briefly during teardown; ignore */
      }
    }, 2000);
  }

  function stopBandwidthMetering() {
    if (bandwidthInterval) {
      clearInterval(bandwidthInterval);
      bandwidthInterval = null;
    }
    lastBandwidthKbps = 0;
    lastBandwidthDownKbps = 0;
    lastBytesSent = null;
    lastStatsTime = null;
    lastBytesReceived = null;
    lastStatsTimeIn = null;
  }

  // ---------------- PWA Install Prompt ----------------
  // Chrome fires 'beforeinstallprompt' when the app meets PWA criteria and
  // can be installed. We hold onto the event and show our own button instead
  // of relying on the browser's default mini-infobar (which is easy to miss).
  let deferredInstallPrompt = null;
  const installBtn = $('installBtn');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // stop the mini-infobar
    deferredInstallPrompt = e;
    if (installBtn) installBtn.classList.remove('hidden');
  });

  // Hide the button once the app is actually installed
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (installBtn) installBtn.classList.add('hidden');
  });

  if (installBtn) {
    installBtn.addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      const { outcome } = await deferredInstallPrompt.userChoice;
      if (outcome === 'accepted') {
        deferredInstallPrompt = null;
        installBtn.classList.add('hidden');
      }
    });
  }

  // ---------------- Service Worker + Web Push Notifications ----------------
  // sw.js handles TWO paths:
  //   A) Tab open/backgrounded: app posts INCOMING_CALL via postMessage → SW shows notification
  //   B) Browser fully closed:  server sends a Web Push → SW 'push' event fires → notification
  //
  // For path B, each device must subscribe to the browser's push service with
  // our VAPID public key. The subscription (endpoint + encryption keys) is
  // saved server-side so the server can push to it later.

  let swRegistration = null;
  let pushSubscription = null; // the PushSubscription object for THIS device

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      swRegistration = await navigator.serviceWorker.register('/sw.js');
      console.log('[enderperl][sw] registered:', swRegistration.scope);
    } catch (err) {
      console.warn('[enderperl][sw] registration failed:', err);
      return;
    }

    // Listen for messages coming back FROM the service worker
    // (user tapped Accept/Decline on the OS notification).
    navigator.serviceWorker.addEventListener('message', async (event) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === 'SW_CALL_ACCEPT') {
        if (state.incomingFrom && state.incomingFrom === msg.from) {
          pageHasActivation = true;
          hideIncomingCallModal();
          try {
            await ensureLocalStream();
          } catch (err) {
            callStatus.textContent = 'Microphone permission needed to accept call.';
            state.socket && state.socket.emit('call-reject', { to: msg.from, reason: 'mic-error' });
            return;
          }
          state.callPeer = msg.from;
          endCallBtn.classList.remove('hidden');
          callStatus.textContent = `Connecting to ${msg.from}…`;
          state.socket && state.socket.emit('call-accept', { to: msg.from });
        }
      } else if (msg.type === 'SW_CALL_DECLINE') {
        if (state.incomingFrom && state.incomingFrom === msg.from) {
          pageHasActivation = true;
          hideIncomingCallModal();
          state.socket && state.socket.emit('call-reject', { to: msg.from, reason: 'declined' });
        }
      }
    });
  }

  async function requestNotificationPermission() {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'denied') return;
    if (Notification.permission !== 'granted') {
      try { await Notification.requestPermission(); } catch (e) {}
    }
  }

  // Subscribe this device to Web Push so the server can wake it even when
  // the browser is fully closed. Called after login (inside a user gesture).
  async function subscribeToPush() {
    if (!swRegistration || !('PushManager' in window)) return;
    if (Notification.permission !== 'granted') return;

    try {
      // Fetch the server's VAPID public key
      const res = await fetch('/api/push/vapid-public-key');
      const data = await res.json();
      if (!data.ok) return;

      const applicationServerKey = urlBase64ToUint8Array(data.publicKey);

      // Get or create the push subscription for this browser/device
      let sub = await swRegistration.pushManager.getSubscription();
      if (!sub) {
        sub = await swRegistration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey
        });
        console.log('[enderperl][push] new subscription created');
      } else {
        console.log('[enderperl][push] reusing existing subscription');
      }
      pushSubscription = sub;

      // Save it server-side under the current user's account
      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: state.token,
          subscription: sub.toJSON()
        })
      });
      console.log('[enderperl][push] subscription saved to server');
    } catch (err) {
      // PushManager.subscribe() throws if permission is denied or the
      // browser doesn't support it (e.g. Firefox on some Android builds).
      console.warn('[enderperl][push] subscribe failed:', err);
    }
  }

  // Helper: convert a base64url VAPID public key to the Uint8Array that
  // PushManager.subscribe() expects as applicationServerKey.
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
  }

  function postToSW(msg) {
    if (!swRegistration || !swRegistration.active) return;
    swRegistration.active.postMessage(msg);
  }

  // ---------------- Boot ----------------
  registerServiceWorker();
  tryAutoLogin();
})();
